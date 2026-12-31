/**
 * Built-artifact smoke test for the only supported execution chain.
 *
 * It imports `lib/` (what a real profile loads), boots the production
 * KanbanProvider against a real git repository with a real origin, and drives
 * one minimal V2 chain through its delivery stages. Only the model turn and the
 * shell process are stubbed: the runner is asked for a RED then a GREEN exit.
 *
 *   P  (openspec)       production plan adoption
 *   W2 (kb)             production publication service, plan archive
 *   D  (execute)        real v2 gate, real RED capture, real GREEN run
 *   DT (review-impl)    production review preflight + accepted review artifact
 *   W3 (kb)             production publication service + publication receipt
 *
 * The point is the wiring, not the model: every stage decision below is
 * scripted, but every gate, artifact, event and completion check is the
 * production one. A regression that only shows up when the stages are chained
 * (a stage that cannot be created, a gate that refuses a legitimate delivery, a
 * chain that never leaves `executing`) fails here.
 *
 * Run: node tests/e2e/v2-chain-smoke-multi.mjs (multi-repository, container workspace)
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { Config } from '../../lib/config.js';
import { FileEventStore } from '../../lib/domain/event-store.js';
import { KanbanService } from '../../lib/domain/kanban-service.js';
import { canonicalDigest } from '../../lib/domain/execution-contract.js';
import { createV2AdmissionContext, V2_ACCEPTANCE_TTL_MS, v2AcceptanceRequestId } from '../../lib/domain/execution-contract-version.js';
import { FileContractArtifactStore } from '../../lib/services/contract-artifacts.js';
import { ConfigProvider } from '../../lib/services/config-provider.js';
import { bootstrapDeliveryWorktrees, planWorktreeMoves } from '../../lib/services/worktree-bootstrap.js';
import { prepareDeliveryWorktree } from '../../lib/services/delivery-worktree.js';
import { KanbanProvider } from '../../lib/services/kanban-provider.js';
import { buildContractTools } from '../../lib/tools/contract-tools.js';
import { bindRuntimeIdentity } from '../../lib/services/runtime-identity-binding.js';
import { resolveRoleContractView } from '../../lib/dispatcher/contract-view.js';

import { buildCompletedRoleSessionGuard } from '../../lib/roles/toolsets.js';
import { mergeDAfterReview, runMergeGate } from '../../lib/dispatcher/merge-gate.js';
import { deliveryAnchorsForTask } from '../../lib/domain/runtime-execution.js';
import { closeoutAuditProof, verifyCloseoutAuditRecovery } from '../../lib/dispatcher/merge-proof.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function createRepo(root, directory = 'repo') {
  // Publication resolves the approved target branch through `origin`, so the
  // fixture repository needs a real remote that holds that branch.
  const origin = join(root, directory + '-origin.git');
  git(root, 'init', '--bare', '-b', 'main', origin);
  const repo = join(root, directory);
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("RED");\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2));
  if (scoped && directory === 'repo-a') {
    writeFileSync(join(repo, 'tests', 'a.test.ts'), "import { test, expect } from 'vitest'; test('refund', () => expect(1).toBe(1));\n");
    mkdirSync(join(repo, 'extra', 'tests'), { recursive: true });
    writeFileSync(join(repo, 'extra', 'tests', 'a.test.ts'), "import { test, expect } from 'vitest'; test('billing', () => expect(1).toBe(2));\n");
  }
  if (scoped && directory === 'repo-b') {
    writeFileSync(join(repo, 'go.mod'), 'module example.com/scoped-smoke\n\ngo 1.20\n');
    mkdirSync(join(repo, 'internal', 'refund'), { recursive: true });
    writeFileSync(join(repo, 'internal', 'refund', 'refund_test.go'), 'package refund\nimport "testing"\nfunc TestRefund(t *testing.T) {}\n');
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  return repo;
}

/** One approved planning policy bound to the fixture repository. */
function approvedPolicyFor(repo, baselineSha, chainWorkspaceDir, repoB, additionalBaseline, executionDir) {
  const policyBody = {
    repo: { repoDir: repo, commonGitDir: null, baselineSha, baseBranch: checkout ? 'deliver/a' : 'release/a', targetBranch: 'deliver/a', mergeTarget: 'release/a',
      ...(checkout ? { executionMode: 'checkout' } : { executionDir }) },
    additionalRepos: [{ repoDir: repoB, commonGitDir: null, baselineSha: additionalBaseline,
      baseBranch: isolated ? 'release/b' : 'deliver/b', targetBranch: 'deliver/b', mergeTarget: null,
      ...(isolated ? { executionDir: secondaryDir } : {}) }],
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: fullGate ? ['runner=vitest; source=package.json; command=["vitest","run"]'] : [],
    ...(fullGate ? { runnerConstraintKinds: ['user-requirement'] } : {}),
    dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null,
      ...(scoped ? { scope: { kind: 'files', repoIndex: 0, cwd: '.', files: ['tests/a.test.ts'] } } : {}) },
      ...(scoped ? [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null,
        scope: { kind: 'go-packages', repoIndex: 1, cwd: '.', packages: ['./internal/refund'] } }] : []),
      ...(fullGate ? [{ targetId: 'target-a', layer: 'repository', method: 'automated', gapId: null,
        scope: { kind: 'repository', repoIndex: 0, cwd: '.', constraintIndex: 0 } }] : [])],
    exactFiles: ['tests/a.test.ts'], gaps: [], featurePushRequired: false,
  };
  const policyRef = { id: 'policy-smoke', revision: 1, digest: canonicalDigest(policyBody) };
  const policy = { ref: policyRef, body: policyBody, previous: null, sourceRefs: ['approval-smoke'] };
  const approval = {
    id: 'approval-smoke', requestId: 'approval-request-smoke', candidateDigest: policyRef.digest,
    context: { kind: 'planning', sessionId: 'owner', repoDir: repo },
    decision: 'approved', source: 'userQuestions', answeredAt: 1,
  };
  const approvalDigest = canonicalDigest(approval);
  const approvalRef = `planning/${approval.id}.json`;
  const artifactIdentity = canonicalDigest({ approvalRef, policyRef });
  const binding = {
    sessionId: 'owner',
    repoDir: repo,
    workspaceDir: chainWorkspaceDir,
    checklistIdentity: { ref: 'checklists/smoke.json', digest: canonicalDigest({ repo, policyRef }) },
    requestText: 'smoke chain',
    policyRef,
    policyDigest: policyRef.digest,
    approvalDigest,
    artifactIdentity,
  };
  const requestId = v2AcceptanceRequestId(binding);
  const now = Date.now();
  const receipt = {
    version: 1, kind: 'v2-chain-acceptance', requestId, binding,
    decision: 'approved', source: 'userQuestions', answeredAt: now,
  };
  const receiptArtifact = { version: 1, kind: 'v2-chain-acceptance', receipt };
  const receiptDigest = canonicalDigest(receiptArtifact);
  const acceptance = {
    ...binding,
    requestId,
    receiptDigest,
    receiptRef: { path: `objects/${receiptDigest}.json`, sha256: receiptDigest, mediaType: 'application/json', complete: true },
    expiresAt: now + V2_ACCEPTANCE_TTL_MS,
  };
  const admission = createV2AdmissionContext({
    mode: 'acceptance',
    ownerSessionId: 'owner',
    acceptance,
    readiness: null,
    expectedRepoDir: repo,
    expectedPolicyDigest: policyRef.digest,
    expectedPolicyRefDigest: canonicalDigest(policyRef),
    expectedApprovalDigest: approvalDigest,
    expectedArtifactIdentity: artifactIdentity,
    expectedChecklistIdentityDigest: canonicalDigest(binding.checklistIdentity),
    expectedAcceptanceRequestId: requestId,
  });
  return {
    policy, policyRef, approval, admission, acceptance, binding, receiptArtifact,
    approvedPolicy: { policy, approval, approvalRef, artifactIdentity },
  };
}

function planBodyFor(policyRef) {
  const item = {
    id: 'item-a', obligationIds: ['obligation-a'], targetIds: ['target-a'],
    method: 'automated', layer: 'unit', runner: 'npm', argv: ['npm', 'test'], cwd: '.',
    sourceRefs: ['package.json'], selection: { kind: 'files', values: ['tests/a.test.ts'] },
    expectedAssertions: ['Preserves behavior'], evidenceRequirements: ['Complete report'], gapId: null,
  };
  const secondary = { ...item, id: 'item-b', obligationIds: ['obligation-b'], repoIndex: 1 };
  if (scoped) {
    Object.assign(item, { runner: 'vitest', verificationType: 'test', argv: ['vitest', 'run', 'tests/a.test.ts'] });
    Object.assign(secondary, { runner: 'go', verificationType: 'test', argv: ['go', 'test', '-json', './internal/refund'],
      sourceRefs: ['go.mod'], selection: { kind: 'files', values: ['go.mod', 'internal/refund/refund_test.go'] } });
  }
  const whole = fullGate ? [{ ...item, id: 'item-full', obligationIds: ['obligation-full'], layer: 'repository', argv: ['vitest', 'run'] }] : [];
  return { policyRef, items: [secondary, item, ...whole],
    constraintEvidence: fullGate ? [{ constraintIndex: 0, sourceRefs: ['package.json'], explanation: 'Required repository check' }] : [],
    artifactRefs: [], bootstrap: [], dependencies: [] };
}

function clearRisk(policyRef, planRef) {
  return {
    policyRef, planRef,
    items: riskKeys.map(key => ({
      key, status: 'clear', materialUnknown: false,
      basisRefs: [`fact-${key}`], reason: `${key} was checked against the approved scope`,
    })),
    lowRisk: {
      goalClear: true, localized: true, noSharedImpact: true, verificationSufficient: true,
      noImportantUnknown: true,
      reason: 'The approved goal and existing verification scope are sufficient.',
    },
  };
}

/** The publication writer the production service expects: write then read back. */
function memoryWriter() {
  const pages = new Map();
  return {
    baseUrl: 'https://kb.example.test',
    async write(pagePath, content) {
      pages.set(pagePath, content);
      return { path: pagePath };
    },
    async read(pagePath) {
      const rawMd = pages.get(pagePath);
      if (rawMd === undefined) throw new Error('missing page ' + pagePath);
      return { path: pagePath, rawMd };
    },
  };
}

let phaseSequence = 0;

/**
 * Create one phase card the only way production allows: an orchestration round
 * for that phase, a server-issued admission, then the card in the same batch.
 */
async function createPhaseCard(service, chainId, phase, title, body = '') {
  const target = { kind: 'orchestration', chainId, phase };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const receipts = [...service.snapshotSync().runtime.phaseCards.values()]
    .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase);
  const phaseRevision = Math.max(0, ...receipts.map(receipt => receipt.phaseRevision)) + 1;
  const sequence = ++phaseSequence;
  const createRequestId = `smoke:${chainId}:${phase}:${sequence}`;
  const callId = `smoke-call:${sequence}`;
  const admission = await service.issuePhaseCardAdmission({ chainId, phase, phaseRevision, createRequestId, callId });
  const task = await service.createPhaseTask({ admission, chainId, title, body, createRequestId, callId }, 'v');
  await service.settleRuntimeAttempt(identity, 'success');
  return task;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'v2-chain-smoke-')));
const storage = join(root, 'dsh');
const anchorStorage = join(root, 'anchor-storage');
let shellCalls = 0;
const mode = 'container';
const layout = process.env.DSH_SMOKE_LAYOUT ?? 'mixed';
assert.ok(['mixed', 'checkout', 'isolated', 'move'].includes(layout));
const noCode = process.env.DSH_SMOKE_NO_CODE === '1';
const scoped = process.env.DSH_SMOKE_SCOPE === '1';
const fullGate = scoped && process.env.DSH_SMOKE_FULL_GATE === '1';
const checkout = layout === 'checkout';
const isolated = layout === 'isolated' || layout === 'move';
const secondaryDir = join(root, '.worktree', 'dev_demo', 'repo-b');
try {
  const decoy = createRepo(root, 'aaa-unrelated');
  const untouched = git(decoy, 'rev-parse', 'HEAD');
  const repo = createRepo(root, 'repo-a');
  const repoB = createRepo(root, 'repo-b');
  git(repo, 'switch', '-c', 'release/a');
  git(repo, 'push', '-u', 'origin', 'release/a');
  if (checkout) git(repo, 'switch', '-c', 'deliver/a');
  const executionDir = checkout ? undefined : isolated ? join(root, '.worktree', 'repo-a-demo') : join(root, 'worktree-a');
  git(repoB, 'switch', '-c', isolated ? 'release/b' : 'deliver/b');
  if (layout === 'move') {
    for (const [dir, branch] of [[repo, 'deliver/a'], [repoB, 'deliver/b']]) {
      git(dir, 'worktree', 'add', '-b', branch, join(dir, '.worktree', 'old'), 'HEAD');
    }
  }
  git(repoB, 'remote', 'remove', 'origin');
  const manifest = { repo: { localPath: realpathSync(repo) } };
  const baseline = git(repo, 'rev-parse', 'HEAD').trim();
  const baselineB = git(repoB, 'rev-parse', 'HEAD').trim();
  const chainWorkspaceDir = root;

  const ctx = new Context();
  // The RED capture must fail and the D gate must pass; both go through the
  // production contract execution adapter and a real subprocess.
  ctx.provide('shell', {
    resolve: request => request,
    execute: async spec => {
      if (scoped) {
        shellCalls++;
        const result = spawnSync(spec.command, { cwd: spec.workdir, shell: true, encoding: 'utf8',
          env: { ...process.env, ...spec.env }, timeout: spec.timeoutMs, maxBuffer: 1024 * 1024 });
        return { kill: () => true, result: async () => ({
          exitCode: result.status, signal: result.signal, timedOut: result.error?.code === 'ETIMEDOUT',
          aborted: false, timeoutMs: spec.timeoutMs, infrastructureError: result.error?.message,
          stdout: { text: result.stdout ?? '', truncated: false }, stderr: { text: result.stderr ?? '', truncated: false },
        }) };
      }
      const red = shellCalls++ < 2;
      return {
        kill: () => true,
        result: async () => ({
          exitCode: red ? 1 : 0, signal: null, timedOut: false, aborted: false, timeoutMs: 60_000,
          stdout: { text: red ? 'AssertionError: expected the new assertion to fail' : 'Tests: 1 passed', truncated: false },
          stderr: { text: '', truncated: false },
        }),
      };
    },
  });
  const config = Config({ storageDir: join(storage, 'kanban'), contracts: { v2Admission: 'acceptance' } });
  const configProvider = new ConfigProvider(ctx, config, storage);
  const provider = new KanbanProvider(ctx, config, configProvider);
  const service = provider.service;
  mkdirSync(join(storage, 'contracts'), { recursive: true });
  const artifacts = new FileContractArtifactStore(join(storage, 'contracts'));
  provider.setContractArtifactStore(artifacts);

  // ---- chain creation through the trusted admission ----------------------
  const policy = approvedPolicyFor(manifest.repo.localPath, baseline, chainWorkspaceDir, repoB, baselineB, executionDir);
  const body = policy.approvedPolicy.policy.body;
  const moves = await planWorktreeMoves([body.repo, ...body.additionalRepos], chainWorkspaceDir);
  assert.equal(Object.keys(moves).length, layout === 'move' ? 2 : 0);
  await service.registerV2AcceptanceRequest(policy.acceptance.requestId, policy.binding);
  await service.recordV2AcceptanceDecision(policy.acceptance.requestId, policy.receiptArtifact.receipt);
  await artifacts.putJson(policy.receiptArtifact);
  const chain = await service.createChain({
    title: 'v2 chain smoke', ownerSessionId: 'owner', workspaceDir: chainWorkspaceDir,
    v2Admission: policy.admission, approvedPolicy: policy.approvedPolicy,
    beforeCreate: async () => {
      const { repo, additionalRepos } = policy.approvedPolicy.policy.body;
      await bootstrapDeliveryWorktrees([repo, ...additionalRepos], chainWorkspaceDir, undefined, moves);
    },
  }, 'human');
  assert.equal(chain.executionContractVersion, 2, 'chain must be created as execution-contract v2');

  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human', 'deliver/a', {
    version: 1, mode: 'tdd',
    existingRunner: {
      runner: 'npm', command: ['npm', 'test'], source: 'package.json#scripts.test',
      testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
    },
  }, { ref: checkout ? 'deliver/a' : 'release/a', sha: baseline });
  await service.addSpecCardAttachment(card.id, { name: 'approved repository #1', kind: 'file-prefetch', ref: repo }, 'v');
  await service.addSpecCardAttachment(card.id, { name: 'approved repository #2', kind: 'file-prefetch', ref: repoB }, 'v');
  await service.approveSpecCard(card.id, 'human');
  assert.equal(service.snapshotSync().chains.get(chain.id)?.status, 'executing', 'approval must start the chain');

  // ---- P: propose and adopt the plan -------------------------------------
  const planBody = planBodyFor(policy.policyRef);
  const p = await createPhaseCard(service, chain.id, 'p', 'P');
  await service.claimTask(p.id, 'system');
  const planRef = { id: 'plan-' + p.id, revision: 1, digest: canonicalDigest(planBody) };
  const artifactsPath = join(chainWorkspaceDir, 'openspec', 'changes', 'a');
  mkdirSync(artifactsPath, { recursive: true });
  writeFileSync(join(artifactsPath, 'tasks.md'), '- [ ] Preserve behavior <!-- dsh-task:1.1 -->\n');
  await service.completeTask(p.id, {
    summary: 'plan ready',
    completedAt: Date.now(),
    metadata: {
      artifacts_path: artifactsPath,
      pt_decision: { needed: false, reason: 'All six risks are clear and low-risk conditions hold.' },
      checklist_contract: {
        checklistContractVersion: 1, artifactsPath, tasksPath: join(artifactsPath, 'tasks.md'),
      },
      execution_plan: planBody,
      pt_risk: clearRisk(policy.policyRef, planRef),
    },
  }, 'p', { boundTaskId: p.id });
  const activeAfterP = service.snapshotSync().contracts?.active.get(chain.id);
  assert.ok(activeAfterP?.planRef, 'P delivery must adopt the plan');
  const activePlanRef = activeAfterP.planRef;

  // ---- W2: the plan archive that closes the planning phase ---------------
  const w2 = await createPhaseCard(service, chain.id, 'w2', 'W2');
  await service.claimTask(w2.id, 'system');
  const planPublication = await provider.contractPublicationService().publishForTask(
    w2.id, '# plan archive\n', memoryWriter(),
  );
  assert.equal(planPublication.publication.phase, 'w2', 'W2 publication must be recorded as a w2 record');
  await service.completeTask(w2.id, {
    summary: 'plan archived',
    metadata: {
      kb_url: planPublication.kbUrl,
      page_path: planPublication.pagePath,
      publication: {
        sourceRefs: planPublication.publication.sourceRefs,
        contentDigest: planPublication.publication.contentDigest,
        resultRef: planPublication.publication.result,
      },
    },
  }, 'w', { boundTaskId: w2.id });
  assert.equal(service.snapshotSync().tasks.get(w2.id)?.status, 'done', 'W2 must complete with its publication receipt');

  // ---- D: real gate over a real worktree ---------------------------------
  const d = await createPhaseCard(service, chain.id, 'd', 'D', `TARGET_REPO=${repo}\nTARGET_REPO=${repoB}`);
  const dTarget = { kind: 'task', chainId: chain.id, taskId: d.id };
  const dRound = await service.openRuntimeRound(dTarget);
  const dIdentity = await service.reserveRuntimeAttempt(dTarget, dRound.id);
  const anchor = await prepareDeliveryWorktree({
    chainId: chain.id, taskId: d.id, repoDir: repo, targetBranch: 'deliver/a', executionDirectory: executionDir,
    chainWorkspaceDir, storageDir: anchorStorage, baseSha: baseline, sourceTaskId: null,
  });
  await service.bindRuntimeDeliveryAnchor(dIdentity, anchor);
  const anchorB = await prepareDeliveryWorktree({
    chainId: chain.id, taskId: d.id, repoDir: repoB, targetBranch: 'deliver/b',
    ...(isolated ? { executionDirectory: secondaryDir } : {}),
    chainWorkspaceDir, storageDir: anchorStorage, baseSha: baselineB, sourceTaskId: null,
  });
  await service.bindRuntimeDeliveryAnchor(dIdentity, anchorB);
  const worktreeB = realpathSync(anchorB.worktreeDir);
  assert.equal(worktreeB, isolated ? secondaryDir : repoB);
  // ---- closure: the approved policy, the spec-card attachment and the
  // delivery anchor must all name the exact same repository, and the policy
  // must bind a concrete baseline SHA.
  const approvedPolicyBody = policy.approvedPolicy.policy.body;
  const attachment = (service.snapshotSync().specCards.get(card.id)?.attachments ?? [])
    .find(item => item.kind === 'file-prefetch');
  assert.ok(attachment, 'spec card must carry the approved repository attachment');
  const attachmentRepo = realpathSync(attachment.ref);
  assert.equal(realpathSync(approvedPolicyBody.repo.repoDir), attachmentRepo,
    'approved policy repo must match the spec-card attachment ref');
  assert.equal(realpathSync(anchor.repoDir), attachmentRepo,
    'delivery anchor repo must match the spec-card attachment ref');
  assert.ok(typeof approvedPolicyBody.repo.baselineSha === 'string' && approvedPolicyBody.repo.baselineSha.length > 0,
    'approved policy must bind a non-null baseline SHA');
  const attachments = (service.snapshotSync().specCards.get(card.id)?.attachments ?? []).filter(item => item.kind === 'file-prefetch');
  assert.equal(attachments.length, 2, 'approved spec card must carry both repositories');
  assert.equal(realpathSync(attachments[0].ref), realpathSync(approvedPolicyBody.repo.repoDir), 'primary attachment must match policy primary');
  assert.equal(realpathSync(attachments[1].ref), realpathSync(approvedPolicyBody.additionalRepos[0].repoDir), 'second attachment must match policy additional repo');
  const durableAnchors = deliveryAnchorsForTask(service.snapshotSync().runtime, d.id);
  assert.equal(durableAnchors.length, 2, 'both repositories must have durable delivery anchors');
  assert.deepEqual(durableAnchors.map(a => [a.repoDir, a.baseSha]), [[manifest.repo.localPath, baseline], [repoB, baselineB]]);
  assert.equal(approvedPolicyBody.additionalRepos[0].baselineSha, baselineB);
  assert.notEqual(repo, decoy);
  await service.activateRuntimeAttempt(dIdentity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const worktree = realpathSync(anchor.worktreeDir);

  const dAgent = {
    id: dIdentity.sessionId,
    session: { header: { id: dIdentity.sessionId, agentPreset: 'kanban-d', cwd: worktree }, append() {} },
  };
  bindRuntimeIdentity(dAgent, dIdentity);
  if (scoped) symlinkSync(realpathSync(fileURLToPath(new URL('../../node_modules', import.meta.url))), join(root, 'node_modules'), 'dir');
  const lifecycleGuard = buildCompletedRoleSessionGuard(service);
  const probeWorktree = join(root, 'worktree-b-probe');
  const probeArgs = ['worktree', 'add', '--detach', probeWorktree, baselineB];
  const probeRequest = { agent: dAgent, name: 'bash', arguments: { workdir: repoB, command: 'git ' + probeArgs.join(' ') } };
  assert.equal(service.snapshotSync().tasks.get(d.id).status, 'running');
  assert.equal(lifecycleGuard(probeRequest), undefined);
  git(repoB, ...probeArgs);
  assert.equal(git(probeWorktree, 'rev-parse', 'HEAD').trim(), baselineB);
  git(repoB, 'worktree', 'remove', probeWorktree);
  let requestSeq = 0;
  const redTool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
    executionFor: input => provider.contractExecutionForTool(input),
    createRequestId: () => 'smoke-red-d-' + (++requestSeq),
  }).find(tool => tool.name === 'kanban_capture_tdd_red');
  const red = scoped ? null : await redTool.execute({
    itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
    failureExplanation: 'The assertion fails before the implementation.',
  }, { agent: dAgent, signal: new AbortController().signal });
  if (red) assert.equal(red.ok, true, 'RED capture must be recorded: ' + JSON.stringify(red));

  const redB = scoped ? null : await redTool.execute({
    itemId: 'item-b', selectedFiles: ['tests/a.test.ts'],
    failureExplanation: 'The assertion fails before the implementation.',
  }, { agent: dAgent, signal: new AbortController().signal });
  if (redB) assert.equal(redB.ok, true, 'RED capture must be recorded: ' + JSON.stringify(redB));

  if (!noCode) writeFileSync(join(worktreeB, 'tests', 'a.test.ts'), 'expect(true).toBe(true);\n');
  git(worktreeB, 'add', 'tests/a.test.ts');
  git(worktreeB, 'commit', ...(noCode ? ['--allow-empty'] : []), '-m', 'deliver additional repository');
  let commitB = git(worktreeB, 'rev-parse', 'HEAD').trim();

  // The accepted delivery is a commit, so the implementation lands and is
  // committed before the GREEN run: the gate records the run at exactly the
  // delivered HEAD, which is what a review later re-verifies.
  if (!noCode) writeFileSync(join(worktree, 'tests', 'a.test.ts'), scoped
    ? "import { test, expect } from 'vitest'; test('refund delivery', () => expect(2).toBe(2));\n" : 'expect(true).toBe(true);\n');
  git(worktree, 'add', 'tests/a.test.ts');
  git(worktree, 'commit', ...(noCode ? ['--allow-empty'] : []), '-m', 'deliver the approved change');
  const commitHash = git(worktree, 'rev-parse', 'HEAD').trim();

  const activeContract = service.snapshotSync().contracts.active.get(chain.id);
  const secondaryFiles = scoped ? ['go.mod', 'internal/refund/refund_test.go'] : ['tests/a.test.ts'];
  const verify = scoped ? buildContractTools({
    kanban: service, getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
    verifyDItems: input => provider.verifyDItems(input),
  }).find(tool => tool.name === 'kanban_verify') : null;
  if (verify) {
    const runItem = itemId => verify.execute({ itemIds: [itemId] }, { agent: dAgent });
    const selected = join(worktree, 'tests', 'a.test.ts');
    writeFileSync(selected, "import { test, expect } from 'vitest'; test('refund', () => expect(1).toBe(2));\n");
    const failed = await runItem('item-a');
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.items[0].assessment, 'true-test-failure', JSON.stringify(failed));
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-a').count, 1);
    git(worktree, 'restore', 'tests/a.test.ts');
    writeFileSync(selected, "import { test, expect } from 'vitest'; test.skip('refund', () => expect(1).toBe(1));\n");
    const missing = await runItem('item-a');
    assert.equal(missing.ok, false, JSON.stringify(missing));
    assert.equal(missing.items[0].assessment, 'unknown', JSON.stringify(missing));
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-a').count, 1);
    git(worktree, 'restore', 'tests/a.test.ts');
    const extra = join(worktree, 'extra', 'tests', 'a.test.ts');
    writeFileSync(extra, "throw new Error('suite load error');\n");
    const loading = await runItem('item-a');
    assert.equal(loading.items[0].assessment, 'unknown', JSON.stringify(loading));
    git(worktree, 'restore', 'extra/tests/a.test.ts');
    writeFileSync(selected, "import { test } from 'vitest'; test('refund', async () => { void Promise.reject(new Error('unhandled')); await new Promise(resolve => setTimeout(resolve, 25)); });\n");
    const unhandled = await runItem('item-a');
    assert.equal(unhandled.items[0].assessment, 'unknown', JSON.stringify(unhandled));
    git(worktree, 'restore', 'tests/a.test.ts');
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-a').count, 1);
    const goTest = join(worktreeB, 'internal', 'refund', 'refund_test.go');
    writeFileSync(goTest, 'package refund\nimport "testing"\nfunc TestRefund(t *testing.T) { t.Skip("not executed") }\n');
    git(worktreeB, 'add', 'internal/refund/refund_test.go');
    git(worktreeB, 'commit', '-m', 'fixture: skip refund test');
    const emptyGo = await runItem('item-b');
    assert.equal(emptyGo.items[0].assessment, 'unknown', JSON.stringify(emptyGo));
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-b').count, 0);
    git(worktreeB, 'revert', '--no-edit', 'HEAD');
    commitB = git(worktreeB, 'rev-parse', 'HEAD').trim();
  }
  const execution = await provider.contractExecutionForTool({
    taskId: d.id, sessionId: d.sessionId, agentCwd: worktree, action: 'd-gate',
  });
  const green = verify ? await verify.execute({ itemIds: ['item-a'] }, { agent: dAgent }) : await execution.run({
    requestId: 'smoke-green-d', chainId: chain.id, taskId: d.id, itemId: 'item-a', origin: 'd-gate',
    expectedPolicyRef: activeContract.policyRef, expectedPlanRef: activePlanRef,
    selectedFiles: ['tests/a.test.ts'],
  });
  if (verify) assert.equal(green.completeEligible, false, JSON.stringify(green));
  const greenB = verify ? await verify.execute({ itemIds: ['item-b'] }, { agent: dAgent }) : await execution.run({
    requestId: 'smoke-green-b', chainId: chain.id, taskId: d.id, itemId: 'item-b', origin: 'd-gate',
    expectedPolicyRef: activeContract.policyRef, expectedPlanRef: activePlanRef,
    selectedFiles: secondaryFiles,
  });
  assert.equal(greenB.ok, true, 'Secondary GREEN must be recorded: ' + JSON.stringify(greenB));
  assert.equal(green.ok, true, 'GREEN run must be recorded: ' + JSON.stringify(green));
  const runA = verify ? service.snapshotSync().contracts.runs.get(green.items[0].runId) : green.value;
  const runB = verify ? service.snapshotSync().contracts.runs.get(greenB.items[0].runId) : greenB.value;
  if (verify) {
    assert.equal(greenB.completeEligible, !fullGate, JSON.stringify(greenB));
    assert.equal(runA.process.exitCode, 1, 'the real Vitest runner also ran an out-of-scope assertion');
    assert.equal(runB.process.exitCode, 0);
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-a').count, 1);
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-b').count, 0);
    const ledger = [...service.snapshotSync().contracts.failureLedger.values()];
    assert.deepEqual(ledger.map(entry => entry.obligationId), ['obligation-a']);
    assert.notEqual(ledger[0].runId, runA.id);
  }
  assert.notEqual(commitHash, commitB);
  assert.equal(runB.after.headSha, commitB);
  assert.equal(runB.after.worktreeDir, worktreeB);
  assert.equal(runA.after.headSha, commitHash);
  assert.equal(runA.after.worktreeDir, worktree);
  await execution.dispose();
  const callsBeforeComplete = shellCalls;
  const handoff = {
    summary: 'D delivered the story',
    metadata: {
      ...(noCode ? { changed_files: [], no_code_change: {
        commit_hash: commitHash, scenario_refs: ['target-a'], verification_refs: [runA.id, runB.id],
      } } : { changed_files: ['tests/a.test.ts'] }), commit_hash: commitHash,
      branch: git(worktree, 'branch', '--show-current').trim(), worktree_dir: worktree,
      additional_deliveries: [{
        repo: repoB, commit_hash: commitB, branch: 'deliver/b', worktree_dir: worktreeB,
        push: { status: 'not-required', evidenceRefs: [] },
      }],
      tdd: { items: [{ itemId: 'item-b', selectedFiles: secondaryFiles,
        analysisEvidenceRefs: [secondaryFiles.at(-1)], ...(redB ? { redRunRef: redB.value.id } : {}) }, { itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
        analysisEvidenceRefs: ['tests/a.test.ts'], ...(red ? { redRunRef: red.value.id } : {}) },
        ...(fullGate ? [{ itemId: 'item-full', selectedFiles: ['tests/a.test.ts'], analysisEvidenceRefs: ['package.json'] }] : [])] },
    },
  };
  if (fullGate) {
    const failed = await verify.execute({ itemIds: ['item-full'] }, { agent: dAgent });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.items[0].assessment, 'true-test-failure', JSON.stringify(failed));
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-full').count, 1);
    assert.equal(service.currentGreenFailureBudget(chain.id, 'obligation-a').count, 1);
    await assert.rejects(service.completeTask(d.id, handoff, 'd', { boundTaskId: d.id }), /green-verification-required/);
    assert.equal(shellCalls, callsBeforeComplete + 1);
    console.log('[v2-chain-smoke] user-required full repository gate blocked completion and debited only its own obligation');
  } else {
  await service.completeTask(d.id, handoff, 'd', { boundTaskId: d.id });
  assert.equal(service.snapshotSync().tasks.get(d.id)?.status, 'done', 'D must pass the production gate');
  assert.equal(shellCalls, callsBeforeComplete, 'completion must reuse the persisted GREEN runs');

  assert.ok(lifecycleGuard(probeRequest), 'the same write must be blocked after D completes');
  // ---- DT: production review preflight and accepted review artifact ------
  const dt = await createPhaseCard(service, chain.id, 'dt', 'DT');
  const dtTarget = { kind: 'task', chainId: chain.id, taskId: dt.id };
  const dtRound = await service.openRuntimeRound(dtTarget);
  const dtIdentity = await service.reserveRuntimeAttempt(dtTarget, dtRound.id);
  await service.activateRuntimeAttempt(dtIdentity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  await service.completeTask(dt.id, {
    summary: 'delivery accepted',
    metadata: {
      review_evidence: {
        target: { kind: 'delivery', taskId: d.id, policyRef: activeContract.policyRef, planRef: activePlanRef, codeDigest: commitHash },
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['run:' + runA.id, 'run:' + runB.id], gaps: [], issues: [],
      },
      reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:' + runA.id, 'run:' + runB.id] },
      additional_repo_reviews: [{
        repo: repoB, commit_hash: commitB, branch: 'deliver/b', worktree_dir: worktreeB, verified: true,
      }],
    },
  }, 'dt', { boundTaskId: dt.id });
  const afterDt = service.snapshotSync();
  assert.equal(afterDt.tasks.get(dt.id)?.status, 'done', 'DT must record an accepted review');
  assert.equal(afterDt.contracts.reviews.get(dt.id)?.reasonKind, 'accepted', 'DT review must be accepted');
  if (noCode) {
    const { readAuthoritativeGitDelivery } = await import('../../lib/services/contract-publication.js');
    const metadata = afterDt.handoffs.get(d.id).metadata;
    const forged = { ...metadata, no_code_change: { ...metadata.no_code_change, verification_refs: ['foreign-run'] } };
    await assert.rejects(readAuthoritativeGitDelivery({
      state: afterDt, chainId: chain.id, finalD: afterDt.tasks.get(d.id), metadata: forged, requiredPush: false,
    }), /accepted changed_files are missing or invalid/);
  }

  // ---- W3: production publication, then completion ----------------------
  const w3 = await createPhaseCard(service, chain.id, 'w3', 'W3');
  await service.claimTask(w3.id, 'system');
  const archive = scoped ? JSON.stringify(resolveRoleContractView(service.snapshotSync(), w3)) : '';
  if (scoped) assert.match(archive, /验收范围外的断言失败.*extra\/tests\/a.test.ts/);
  const writer = memoryWriter();
  const publication = await provider.contractPublicationService().publishForTask(
    w3.id, '# delivery archive\n', writer,
  );
  if (scoped) assert.match((await writer.read(publication.pagePath)).rawMd, /验收范围外的失败[\s\S]+extra\/tests\/a.test.ts/);
  assert.equal(publication.publication.phase, 'w3', 'W3 publication must be recorded as a w3 record');
  await service.completeTask(w3.id, {
    summary: 'archived',
    metadata: {
      kb_url: publication.kbUrl,
      page_path: publication.pagePath,
      publication: {
        sourceRefs: publication.publication.sourceRefs,
        contentDigest: publication.publication.contentDigest,
        resultRef: publication.publication.result,
      },
    },
  }, 'w', { boundTaskId: w3.id });

  const waiting = service.snapshotSync();
  assert.equal(waiting.chains.get(chain.id).status, 'awaiting-merge-confirm');
  assert.equal(waiting.handoffs.get(d.id).metadata.additional_deliveries[0].commit_hash, commitB);
  assert.equal(waiting.handoffs.get(dt.id).metadata.additional_repo_reviews[0].commit_hash, commitB);
  await service.confirmMerge(chain.id, 'fixture closeout', 'human');
  const proof = closeoutAuditProof(waiting, chain.id);
  assert.ok(proof, 'expected an accepted delivery proof');
  for (const item of [proof, ...(proof.additional ?? [])]) {
    await service.recordCloseoutStage(chain.id, item.taskId, 'audit-verified', item.binding, item.evidenceDigest);
  }
  const keepWorktree = process.env.DSH_SMOKE_KEEP_WORKTREE === '1';
  if (keepWorktree) writeFileSync(join(worktree, 'notes.txt'), 'preserve me');
  const calls = [];
  const execute = (kanban, state, task, input, run, idle, finalize) =>
    runMergeGate(kanban, state, task, input, (args, cwd) => {
      calls.push({ repo: input.repoDir, args });
      return run(args, cwd);
    }, idle, finalize);
  const close = (target = service) => mergeDAfterReview(target, chain.id, async () => true, execute);
  const diagnostics = () => service.snapshotSync().events.filter(e => e.kind === 'task/commented').map(e => e.payload.body).join('\n');
  writeFileSync(join(worktreeB, 'tests', 'a.test.ts'), 'dirty\n');
  assert.equal(await close(), 'failed', diagnostics());
  assert.equal(service.snapshotSync().chains.get(chain.id).status, 'awaiting-merge-confirm', diagnostics());
  assert.ok(diagnostics().includes(repoB), diagnostics());
  for (const comment of service.snapshotSync().events.filter(e => e.kind === 'task/commented'
    && e.payload.body.startsWith('[merge-failed]'))) {
    assert.ok(comment.payload.body.includes(repoB) && /retry/.test(comment.payload.body), comment.payload.body);
  }
  await assert.rejects(service.completeChainMerge(chain.id), /Incomplete closeout/);
  git(worktreeB, 'restore', 'tests/a.test.ts');
  const resumed = new KanbanService(new FileEventStore(join(storage, 'kanban')));
  const interrupted = await resumed.snapshot();
  assert.equal(await verifyCloseoutAuditRecovery(interrupted, w3.id, writer.read, ref => provider.readCloseoutReviewArtifact(ref)),
    true, 'after primary cleanup a clean pending delivery must allow re-auditing the chain');
  const nextProof = closeoutAuditProof(interrupted, chain.id);
  assert.equal(nextProof.evidenceDigest, proof.evidenceDigest);
  for (const item of [nextProof, ...nextProof.additional]) {
    if (item.binding.repoDir === repoB || keepWorktree) {
      await resumed.recordCloseoutStage(chain.id, item.taskId, 'audit-verified', item.binding, item.evidenceDigest);
    }
  }
  assert.equal(await close(resumed), 'merged', diagnostics());
  await service.snapshot();
  assert.equal(calls.filter(c => c.repo === repo && c.args[0] === 'push').length, 1);
  assert.deepEqual(calls.filter(c => c.repo === repoB && ['merge','push','fetch','ls-remote'].includes(c.args[0])), []);
  assert.equal(git(decoy, 'rev-parse', 'HEAD'), untouched);
  assert.equal(git(decoy, 'status', '--porcelain'), '');
  git(repo, 'merge-base', '--is-ancestor', commitHash, 'origin/release/a');
  const finalState = await resumed.snapshot();
  assert.equal(finalState.chains.get(chain.id).status, 'completed');
  assert.equal(finalState.events.filter(e => e.kind === 'chain/completed').length, 1);
  for (const dir of [repo, repoB]) {
    const stages = finalState.events.filter(e => e.kind === 'chain/closeout-stage' && e.payload.binding.repoDir === dir).map(e => e.payload.stage);
    for (const stage of ['audit-verified', 'intent', 'workspace-synced']) assert.equal(stages.filter(s => s === stage).length, 1, dir + ':' + stages);
  }
  assert.equal(finalState.tasks.get(w3.id)?.status, 'done', 'W3 must complete with its publication receipt');
  const finalChain = finalState.chains.get(chain.id);
  assert.equal(finalChain.status, 'completed', 'the resumed chain must finish both repositories');
  assert.ok(
    finalState.events.some(event => event.kind === 'task/completed' && event.taskId === w3.id),
    'W3 completion must be durable',
  );

  // The whole chain must replay from the log alone.
  const replayed = await new KanbanService(new FileEventStore(join(storage, 'kanban'))).snapshot();
  assert.equal(replayed.tasks.get(w3.id)?.status, 'done', 'replayed log must show the same delivery');
  assert.equal(replayed.chains.get(chain.id)?.status, finalChain.status, 'replayed log must show the same chain status');

  const recover = () => verifyCloseoutAuditRecovery(replayed, w3.id, writer.read, ref => provider.readCloseoutReviewArtifact(ref));
  assert.equal(await recover(), true, 'all repositories must recover from durable evidence');
  if (keepWorktree) {
    writeFileSync(join(worktree, 'tests', 'a.test.ts'), 'changed after delivery\n');
    assert.equal(await recover(), false, 'retained worktree must still match the accepted tree');
    git(worktree, 'restore', 'tests/a.test.ts');
    assert.equal(await recover(), true, 'untracked files alone may remain');
  }
  writeFileSync(join(worktreeB, 'tests', 'a.test.ts'), 'changed after delivery\n');
  assert.equal(await recover(), false, 'a dirty secondary must invalidate recovery');
  git(worktreeB, 'restore', 'tests/a.test.ts');
  assert.equal(await recover(), true);
  assert.equal(git(repoB, 'rev-parse', 'HEAD').trim(), isolated ? baselineB : commitB);
  if (checkout) assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), commitHash);
  console.log('[v2-chain-smoke] noCode=' + noCode + ' layout=' + layout + ' mode=' + mode + ' repos=2 D -> DT -> W3 -> retry -> replay passed; chain status: ' + finalChain.status);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
