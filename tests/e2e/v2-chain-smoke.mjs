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
 * Run: DSH_SMOKE_MODE=single|container node tests/e2e/v2-chain-smoke.mjs (default single)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { Config } from '../../lib/config.js';
import { FileEventStore } from '../../lib/domain/event-store.js';
import { KanbanService } from '../../lib/domain/kanban-service.js';
import { canonicalDigest } from '../../lib/domain/execution-contract.js';
import { createV2AdmissionContext, V2_ACCEPTANCE_TTL_MS, v2AcceptanceRequestId } from '../../lib/domain/execution-contract-version.js';
import { FileContractArtifactStore } from '../../lib/services/contract-artifacts.js';
import { ConfigProvider } from '../../lib/services/config-provider.js';
import { bootstrapDeliveryWorktrees } from '../../lib/services/worktree-bootstrap.js';
import { closeoutAuditProof } from '../../lib/dispatcher/merge-proof.js';
import { mergeDAfterReview } from '../../lib/dispatcher/merge-gate.js';
import { prepareDeliveryWorktree } from '../../lib/services/delivery-worktree.js';
import { KanbanProvider } from '../../lib/services/kanban-provider.js';
import { buildContractTools } from '../../lib/tools/contract-tools.js';

const riskKeys = [
  'security-data', 'shared-contract', 'state-concurrency',
  'runtime-impact', 'unit-coupling', 'verification',
];

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function createRepo(root) {
  // Publication resolves the approved target branch through `origin`, so the
  // fixture repository needs a real remote that holds that branch.
  const origin = join(root, 'origin.git');
  git(root, 'init', '--bare', '-b', 'main', origin);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'a.test.ts'), 'throw new Error("RED");\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    scripts: { test: 'node -e "process.exit(0)"' },
  }, null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'baseline');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-u', 'origin', 'main');
  return repo;
}

/** One approved planning policy bound to the fixture repository. */
function approvedPolicyFor(repo, baselineSha, chainWorkspaceDir) {
  const policyBody = {
    repo: { repoDir: repo, commonGitDir: null, baselineSha, baseBranch: 'main', targetBranch, mergeTarget: null,
      ...(isolated ? { executionDir: join(chainWorkspaceDir, '.worktree', 'repo', 'deliver-smoke') } : { executionMode: 'checkout' }) },
    targets: [{ id: 'target-a', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: [], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'target-a', layer: 'unit', method: 'automated', gapId: null }],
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
  return { policyRef, items: [item], constraintEvidence: [], artifactRefs: [], bootstrap: [], dependencies: [] };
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
// single: the chain workspace is the repository itself (historical default).
// container: the chain workspace is a plain, non-git directory (a container
// mount root) that merely contains the repository.
const isolated = process.env.DSH_SMOKE_LAYOUT === 'isolated';
const targetBranch = isolated ? 'deliver/smoke' : 'main';
const mode = process.env.DSH_SMOKE_MODE === 'container' ? 'container' : 'single';
try {
  const repo = createRepo(root);
  const baseline = git(repo, 'rev-parse', 'HEAD').trim();
  const chainWorkspaceDir = mode === 'container' ? root : repo;

  const ctx = new Context();
  // The RED capture must fail and the D gate must pass; both go through the
  // production contract execution adapter and a real subprocess.
  ctx.provide('shell', {
    resolve: request => request,
    execute: async spec => {
      const red = shellCalls++ === 0;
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
  const policy = approvedPolicyFor(repo, baseline, chainWorkspaceDir);
  await service.registerV2AcceptanceRequest(policy.acceptance.requestId, policy.binding);
  await service.recordV2AcceptanceDecision(policy.acceptance.requestId, policy.receiptArtifact.receipt);
  await artifacts.putJson(policy.receiptArtifact);
  const chain = await service.createChain({
    title: 'v2 chain smoke', ownerSessionId: 'owner', workspaceDir: chainWorkspaceDir,
    v2Admission: policy.admission, approvedPolicy: policy.approvedPolicy,
    beforeCreate: async () => { await bootstrapDeliveryWorktrees([policy.approvedPolicy.policy.body.repo], chainWorkspaceDir); },
  }, 'human');
  assert.equal(chain.executionContractVersion, 2, 'chain must be created as execution-contract v2');

  const card = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human', targetBranch, {
    version: 1, mode: 'tdd',
    existingRunner: {
      runner: 'npm', command: ['npm', 'test'], source: 'package.json#scripts.test',
      testPattern: ['tests/**/*.test.ts'], evidence: ['package.json#scripts.test'],
    },
  }, { ref: 'main', sha: baseline });
  await service.addSpecCardAttachment(card.id, { name: 'approved repository', kind: 'file-prefetch', ref: repo }, 'v');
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
  const d = await createPhaseCard(service, chain.id, 'd', 'D', `TARGET_REPO=${repo}`);
  const dTarget = { kind: 'task', chainId: chain.id, taskId: d.id };
  const dRound = await service.openRuntimeRound(dTarget);
  const dIdentity = await service.reserveRuntimeAttempt(dTarget, dRound.id);
  const anchor = await prepareDeliveryWorktree({
    chainId: chain.id, taskId: d.id, repoDir: repo, targetBranch,
    executionDirectory: policy.approvedPolicy.policy.body.repo.executionDir,
    chainWorkspaceDir, storageDir: anchorStorage, baseSha: baseline, sourceTaskId: null,
  });
  await service.bindRuntimeDeliveryAnchor(dIdentity, anchor);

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
  await service.activateRuntimeAttempt(dIdentity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  const worktree = realpathSync(anchor.worktreeDir);

  const dAgent = {
    id: dIdentity.sessionId,
    session: { header: { id: dIdentity.sessionId, agentPreset: 'kanban-d', cwd: worktree }, append() {} },
  };
  const redTool = buildContractTools({
    kanban: service,
    getCaller: () => ({ actor: 'd', boundTaskId: d.id }),
    executionFor: input => provider.contractExecutionForTool(input),
    createRequestId: () => 'smoke-red-d',
  }).find(tool => tool.name === 'kanban_capture_tdd_red');
  const red = await redTool.execute({
    itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
    failureExplanation: 'The assertion fails before the implementation.',
  }, { agent: dAgent, signal: new AbortController().signal });
  assert.equal(red.ok, true, 'RED capture must be recorded: ' + JSON.stringify(red));

  // The accepted delivery is a commit, so the implementation lands and is
  // committed before the GREEN run: the gate records the run at exactly the
  // delivered HEAD, which is what a review later re-verifies.
  writeFileSync(join(worktree, 'tests', 'a.test.ts'), 'expect(true).toBe(true);\n');
  git(worktree, 'add', 'tests/a.test.ts');
  git(worktree, 'commit', '-m', 'deliver the approved change');
  const commitHash = git(worktree, 'rev-parse', 'HEAD').trim();

  const activeContract = service.snapshotSync().contracts.active.get(chain.id);
  const execution = await provider.contractExecutionForTool({
    taskId: d.id, sessionId: d.sessionId, agentCwd: worktree, action: 'd-gate',
  });
  const green = await execution.run({
    requestId: 'smoke-green-d', chainId: chain.id, taskId: d.id, itemId: 'item-a', origin: 'd-gate',
    expectedPolicyRef: activeContract.policyRef, expectedPlanRef: activePlanRef,
    selectedFiles: ['tests/a.test.ts'],
  });
  await execution.dispose();
  assert.equal(green.ok, true, 'GREEN run must be recorded: ' + JSON.stringify(green));
  await service.completeTask(d.id, {
    summary: 'D delivered the story',
    metadata: {
      changed_files: ['tests/a.test.ts'], commit_hash: commitHash,
      branch: git(worktree, 'branch', '--show-current').trim(), worktree_dir: worktree,
      tdd: { items: [{ itemId: 'item-a', selectedFiles: ['tests/a.test.ts'],
        analysisEvidenceRefs: ['tests/a.test.ts'], redRunRef: red.value.id }] },
    },
  }, 'd', { boundTaskId: d.id });
  assert.equal(service.snapshotSync().tasks.get(d.id)?.status, 'done', 'D must pass the production gate');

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
        verdict: 'pass', acceptance: 'accepted', evidenceRefs: ['run:' + green.value.id], gaps: [], issues: [],
      },
      reviewMode: { actual: 'managed', engineStatus: 'completed', evidenceRefs: ['run:' + green.value.id] },
    },
  }, 'dt', { boundTaskId: dt.id });
  const afterDt = service.snapshotSync();
  assert.equal(afterDt.tasks.get(dt.id)?.status, 'done', 'DT must record an accepted review');
  assert.equal(afterDt.contracts.reviews.get(dt.id)?.reasonKind, 'accepted', 'DT review must be accepted');

  // ---- W3: production publication, then completion ----------------------
  const w3 = await createPhaseCard(service, chain.id, 'w3', 'W3');
  await service.claimTask(w3.id, 'system');
  const publication = await provider.contractPublicationService().publishForTask(
    w3.id, '# delivery archive\n', memoryWriter(),
  );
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
  const proof = closeoutAuditProof(waiting, chain.id);
  assert.ok(proof);
  await service.confirmMerge(chain.id, 'fixture closeout', 'human');
  await service.recordCloseoutStage(chain.id, proof.taskId, 'audit-verified', proof.binding, proof.evidenceDigest);
  assert.equal(await mergeDAfterReview(service, chain.id, async () => true), 'merged');
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), isolated ? baseline : commitHash);
  assert.equal(git(repo, 'rev-parse', 'origin/main').trim(), baseline);
  assert.equal(git(repo, 'rev-parse', targetBranch).trim(), commitHash);
  const finalState = service.snapshotSync();
  assert.equal(finalState.tasks.get(w3.id)?.status, 'done', 'W3 must complete with its publication receipt');
  const finalChain = finalState.chains.get(chain.id);
  assert.ok(
    finalChain?.status === 'completed',
    'a fully delivered chain must leave executing, got ' + finalChain?.status,
  );
  assert.ok(
    finalState.events.some(event => event.kind === 'task/completed' && event.taskId === w3.id),
    'W3 completion must be durable',
  );

  // The whole chain must replay from the log alone.
  const replayed = await new KanbanService(new FileEventStore(join(storage, 'kanban'))).snapshot();
  assert.equal(replayed.tasks.get(w3.id)?.status, 'done', 'replayed log must show the same delivery');
  assert.equal(replayed.chains.get(chain.id)?.status, finalChain.status, 'replayed log must show the same chain status');

  console.log('[v2-chain-smoke] layout=' + (isolated ? 'isolated' : 'checkout') + ' mode=' + mode + ' D -> DT -> W3 passed; chain status: ' + finalChain.status);
} finally {
  rmSync(root, { recursive: true, force: true });
}
