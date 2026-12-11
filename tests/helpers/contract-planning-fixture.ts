import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { PlanningScanJournal } from "../../src/services/planning-scan-journal.js";
import { FileEventStore } from '../../src/domain/event-store.js';
import type { ContractArtifactStore, PolicyBody, Ref } from '../../src/domain/execution-contract.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { extractChecklistJson, formatChecklistBody, type PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { requestPlanningStart, verifyPlanningStart } from '../../src/services/planning-start-confirmation.js';
import { WikiError } from '../../src/wiki/wiki-vault-client.js';
import type { CapabilityInput, CapabilityProbe } from '../../src/domain/capability.js';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { buildPlanningTools } from '../../src/tools/planning-tools.js';

/**
 * Adapter-only T05 fixture. Its ContractArtifactStore and KB are in-memory test doubles;
 * this fixture checks production serialization/verification and no-reprompt control flow,
 * but does not prove filesystem durability or T03a namespace-race safety.
 */
export async function planningFixture() {
  const root = mkdtempSync(join(tmpdir(), 'contract-planning-'));
  const repoPath = join(root, 'repo');
  mkdirSync(repoPath);
  execFileSync('git', ['init', '-b', 'feature/contracts', repoPath], { stdio: 'ignore' });
execFileSync('git', ['-C', repoPath, '-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'init'], { stdio: 'ignore' });
  const repoDir = realpathSync(repoPath);
  const artifactObjects = new Map<string, unknown>();
  const pages = new Map<string, string>();
  const questions = {
    askCount: 0,
    async ask(request: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string; options?: Array<{ label: string }> }> }) {
      questions.askCount++;
      const question = request.questions[0];
      if (!request.agent || !request.signal || request.signal.aborted || !question) throw new Error('missing live planning question context');
      return { answers: [{ id: question.id, selected: ['确认清单并开工'] }] };
    },
  };
  const artifactStore: ContractArtifactStore = {
    async putJson(value) {
      const sha256 = canonicalDigest(value);
      const ref = { path: `objects/${sha256}.json`, sha256, mediaType: 'application/json', complete: true };
      artifactObjects.set(ref.path, structuredClone(value));
      return ref;
    },
    async readJson(ref) {
      if (!artifactObjects.has(ref.path)) throw new Error('artifact not found');
      return structuredClone(artifactObjects.get(ref.path));
    },
    async putOutput() { throw new Error('output artifacts are outside the planning fixture'); },
  };
  const capabilityInput: CapabilityInput = {
    workspaceDir: repoDir, hasNodeToolchain: false,
    openspec: { cli: { present: false }, layout: true }, installedSkills: [], registeredPresets: [],
    mcpServers: [], requiredPresets: [], hardMcpDependencies: [], ocr: { cliPresent: false },
  };
  const probe: CapabilityProbe = { probe: async () => capabilityInput };
  const service = new KanbanService(new FileEventStore(join(root, 'kanban')), undefined, new PlanningScanJournal(join(root, 'planning')));
  const wiki = {
    async write(path: string, body: string) { pages.set(path, body); return { path }; },
    async read(path: string) { const rawMd = pages.get(path); if (rawMd === undefined) throw new WikiError('kb-rejected', 404); return { path, rawMd }; },
  } as unknown as WikiVaultClient;
  const checklist: PlanningChecklist = {
    requirementName: 'contract planning fixture',
    spec: { problem: 'Preserve behavior', solution: 'Keep behavior stable', user_stories: ['Preserve behavior'], impl_decisions: [], testing: 'Documentation-only', out_of_scope: 'No source edits' },
    manifest: { repo: { localPath: repoDir, dirtyFiles: [] }, files: [] },
    clarifications: [{ q: 'Is this documentation-only?', a: 'Yes, this candidate is limited to documentation and configuration.' }],
    doubts: [], sources: [{ type: '其他', url: '', note: 'fixture input' }], prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, targetBranch: 'feature/contracts',
  };
  const policyBody: PolicyBody = {
    repo: { repoDir, commonGitDir: null, baselineSha: null, targetBranch: 'feature/contracts' },
    targets: [{ id: 'story-1', text: 'Preserve behavior', mandatory: true }],
    runnerConstraints: ['tddPlan.docsOnly=true'], dependencyGrants: [], environmentEffects: [],
    verificationRequirements: [{ targetId: 'story-1', layer: 'documentation', method: 'docs-only', gapId: null }],
    exactFiles: [], gaps: [], featurePushRequired: false,
  };
  const agent = { session: { id: 'planning-root', header: { origin: 'user', delegationDepth: 0 } }, ctx: { get: (name: string) => name === 'tools'
    ? { schemas: () => [] } : name === 'agentPresets' ? { list: async () => [] } : undefined } };
  let saved: { checklist: PlanningChecklist; ref: string; source: 'kb' | 'temp' } | undefined;

  const makeSave = () => {
    const tools = buildPlanningTools({
      service, wiki, getCaller: () => ({ actor: 'human' }), tempDir: () => join(root, 'temp'),
      prefixRoutes: DEFAULT_PREFIX_ROUTES, resolveWorkspaceDir: () => repoDir,
      ownerSessionId: 'session_main', requiredPresets: [], probe,
      runtimeCapabilities: async () => ({ mcpServers: [], registeredPresets: [], failedPresets: [] }),
      tddPlanPreflight: async () => ({
        ok: true, baseline: null, scope: null, source: { ok: true, path: null, anchor: null },
      }),
      userQuestions: { ask: request => questions.ask(request) }, contractArtifactStore: artifactStore,
      onChecklistSaved(value) { saved = value; },
    });
    return tools.find(tool => tool.name === 'planning_checklist_save')! as unknown as {
      execute(args: unknown, exec: { agent: unknown; signal: AbortSignal }): Promise<Record<string, unknown>>;
    };
  };
  const exec = { agent, signal: new AbortController().signal };
  const planning = {
    async approvePolicy(body: PolicyBody): Promise<{ policyRef: Ref; checklistRef: string; checklist: PlanningChecklist }> {
      const result = await makeSave().execute({ checklist, policyCandidate: body }, exec);
      if (typeof result.ref !== 'string' || !saved) throw new Error('planning draft missing');
      const started = await requestPlanningStart({ checklist: saved.checklist, checklistRef: result.ref, sessionId: 'planning-root',
        policyCandidate: body, store: artifactStore, userQuestions: questions, execution: exec,
        impact: { tddPlan: saved.checklist.tddPlan, tddPreflight: result.tddPreflight, runnerScanArtifact: null,
          capabilities: saved.checklist.capabilities, capabilityActions: [], targetBranch: saved.checklist.targetBranch } });
      if (!started.ok) throw new Error(started.reason);
      const approved = { ...started.checklist, startApprovalRef: started.startRef };
      await wiki.write(result.ref, formatChecklistBody(approved));
      return { policyRef: approved.executionContract!.policy.ref, checklistRef: result.ref, checklist: approved };
    },
    async saveChecklist(approved: { checklist: PlanningChecklist; checklistRef: string }): Promise<void> {
      if (!approved.checklist.startApprovalRef || !await verifyPlanningStart({ store: artifactStore, startRef: approved.checklist.startApprovalRef,
        checklist: approved.checklist, checklistRef: approved.checklistRef, sessionId: 'planning-root' })) throw new Error('invalid start approval');
      await wiki.write(approved.checklistRef, formatChecklistBody(approved.checklist));
    },
    /** New tool instance + production parser; memory doubles exercise protocol only, never real persistence guarantees. */
    async restartAndRestore(approved: { checklistRef: string }): Promise<{ policyRef: Ref }> {
      const page = await wiki.read(approved.checklistRef);
      const restored = extractChecklistJson(page.rawMd);
      if (!restored?.executionContract) throw new Error('saved planning contract could not be restored');
      if (!restored.startApprovalRef || !await verifyPlanningStart({ store: artifactStore, startRef: restored.startApprovalRef,
        checklist: restored, checklistRef: approved.checklistRef, sessionId: 'planning-root' })) throw new Error('invalid restored start approval');
      return { policyRef: restored.executionContract.policy.ref };
    },
  };
  return {
    planning, questions, policy: { body: policyBody }, checklist,
    dispose: async () => rmSync(root, { recursive: true, force: true }),
  };
}
