import { randomUUID } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { KanbanService } from '../domain/kanban-service.js';
import { resolveContract } from '../domain/contract-policy.js';
import { isRunnerOnlyAmendment, resolveRevisionCandidateProposal } from '../domain/revision-candidate.js';
import { redExecutionHistory, latestRecordedCodeDigest, reviewOutputRestricted, selectCurrentReviewEvidence } from '../domain/current-review-evidence.js';
import type {
  ArtifactRef,
  ContractExecution,
  OperationResult,
  PlanBody,
  RunRequest,
} from '../domain/execution-contract.js';
import type { BoardState, Task } from '../domain/types.js';
import type { GetToolCaller, ToolCaller, ToolExecContext } from './tool-caller.js';
import { runtimeIdentityForAgent } from '../services/runtime-identity-binding.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { hostSessionId, isTaskSessionIncarnation } from '../domain/session-rotation.js';

export interface ContractExecutionFactoryInput {
  taskId: string;
  sessionId: string;
  agentCwd: string | null;
  action: 'red-capture' | 'd-gate' | 'dt-recheck';
}

export interface ContractToolDeps {
  kanban: KanbanService;
  getCaller: GetToolCaller;
  executionFor?: (input: ContractExecutionFactoryInput) => ContractExecution | Promise<ContractExecution>;
  createRequestId?: () => string;
  onRevisionRequested?: (notice: { chainId: string; taskId: string; candidateId: string }) => boolean | Promise<boolean>;
  readRunOutput?: (input: {
    runId: string; stream: 'stdout' | 'stderr'; ref: ArtifactRef; caller: ToolCaller;
  }) => Promise<string>;
  verifyDItems?: (input: {
    task: Task;
    sessionId: string;
    runtimeIdentity: RuntimeIdentity;
    itemIds: readonly string[];
  }) => Promise<JsonValue>;
}

type ContractFailure = Extract<OperationResult<never>, { ok: false }>;

// A successful transport only confirms that a run was recorded. Always
// derive the handoff from the persisted assessment, never from agent prose.
function runFeedback(state: BoardState, request: RunRequest, runId: string) {
  const index = state.contracts;
  const run = index?.runs.get(runId);
  if (!index || !run || run.taskId !== request.taskId || run.chainId !== request.chainId
    || run.requestId !== request.requestId || run.itemId !== request.itemId || run.origin !== request.origin) return {};
  const latest = [...index.assessments.values()].filter(row => row.runId === runId).at(-1);
  if (!latest || latest.producer !== 'system-adapter' || latest.authorSessionId !== run.sessionId) return {};
  const category = latest.category;
  const runRef = 'run:' + runId;
  const nextAction = (() => {
    if (category === 'infrastructure') return 'Inspect the interruption and restore execution prerequisites before retrying. Preserve the recorded evidence.';
    if (category === 'stale') return 'Refresh the delivery and its inputs before collecting replacement evidence.';
    if (category === 'unknown' || category === 'zero-tests') return 'Inspect the archived output and selected scope. Do not repeat unchanged. If the approved method cannot report executed cases, hand off for method revision.';
    if (request.origin === 'red-capture') return category === 'expected-red'
      ? 'Use this run ID as redRunRef for this item and proceed with implementation.'
      : 'This is not RED evidence. Check the selected assertion and baseline before proceeding.';
    if (category === 'true-test-failure') return 'Record the finding against the reviewed delivery with this run reference.';
    return 'Cite this run in the review and independently assess the approved scope and assertions.';
  })();
  return { assessment: { runRef, category, nextAction,
    caseCount: latest.caseCount, observedFiles: latest.observedFiles ?? null,
    ...(request.origin === 'dt-recheck' ? { explanation: latest.explanation } : {}) } };
}

function recoveryCondition({ code, kind }: ContractFailure): string {
  switch (code) {
    case 'selected-files-unverified':
      return 'selectedFiles did not resolve inside the approved selection. Check kanban_get_execution_contract {} for exact files or bounded patterns. Retry only with matching concrete regular files in the item worktree';
    case 'verification-item-not-executable':
    case 'active-contract-changed':
      return 'The request no longer matches an active automated item. Read kanban_get_execution_contract {}. Retry only with the adopted itemId and selection';
    case 'review-delivery-unavailable':
      return 'Check kanban_chain for exactly one completed same-chain D parent. Retry only after the coordinator confirms the delivery binding';
    case 'delivery-anchor-mismatch':
    case 'review-delivery-changed':
    case 'worktree-unavailable':
    case 'worktree-binding-unverified':
    case 'target-repo-unavailable':
    case 'repository-identity-unavailable':
      return 'Check kanban_chain against the recorded repository, worktree, branch and commit; report drift to the owner without modifying the checkout. Retry only after the binding is verified';
    case 'existing-run-requires-new-request':
      return 'Read kanban_get_execution_contract {} for prior runs. Retry only after stale inputs are corrected and the host issues a fresh request';
    case 'run-output-unavailable':
      if (kind !== 'technical-fault') return 'Check the bound run and stream in kanban_get_execution_contract {}. Retry only the read after the ID and artifact are verified';
      break;
    case 'contract-index-unavailable':
    case 'active-contract-unavailable':
    case 'execution-capability-unavailable':
    case 'artifact-store-unavailable':
      return 'Report the missing prerequisite to the host owner. Retry only after restoration on the same authorized task';
  }
  if (kind === 'needs-approval') return 'Escalate to the owner. Retry only after explicit approval is recorded';
  if (code.startsWith('project-method-')) return 'Check methodSourceRef against the approved project method declaration in kanban_get_execution_contract {}. Retry only with an approved matching method';
  return 'Have the host owner reconcile the task binding and any pending execution with persisted evidence. Retry only after the cause is corrected and no unresolved or reusable run remains';
}

function withRecovery(failure: ContractFailure): ContractFailure {
  if (typeof failure.nextAction !== 'string') return failure;
  return { ...failure, nextAction: failure.nextAction + '. ' + recoveryCondition(failure)
    + '. Stop if unchanged, uncertain or no longer authorized.' };
}

function typedFailure<T>(
  kind: Extract<OperationResult<T>, { ok: false }>['kind'],
  code: string,
  paths: readonly string[],
  nextAction: string,
): OperationResult<T> {
  return withRecovery({ ok: false, kind, code, paths, evidenceRefs: [], nextAction });
}

function exactArgs(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('contract tool arguments must be an object');
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== names.length || Object.keys(record).some(key => !names.includes(key))) {
    throw new Error('unexpected contract tool argument');
  }
  return record;
}

function sessionIdentity(exec: ToolExecContext | undefined, boundTaskId: string): { sessionId: string; agentCwd: string | null } {
  if (!exec?.agent) throw new Error('permission denied: missing host execution identity');
  const header = (exec.agent as { session?: { header?: Record<string, unknown> } }).session?.header;
  if (!header) throw new Error('permission denied: missing host session header');
  const sessionId = header['id'];
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('permission denied: missing host session id');
  }
  if (!isTaskSessionIncarnation(boundTaskId, sessionId)) {
    throw new Error('permission denied: host session is not bound to this task');
  }
  const agentCwd = typeof header['cwd'] === 'string' && header['cwd'].trim()
    ? header['cwd'].trim()
    : null;
  return { sessionId: hostSessionId(sessionId) ?? sessionId, agentCwd };
}

export function kanbanVerifyTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_verify',
    description: 'D role explicitly verifies selected automated plan items through the controlled execution path. The caller supplies only itemIds. This never completes the card.',
    parameters: {
      itemIds: { type: 'array', required: true, items: { type: 'string' } },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: { itemIds?: unknown }, exec?: ToolExecContext) {
      const exact = exactArgs(args, ['itemIds']);
      if (!Array.isArray(exact['itemIds']) || exact['itemIds'].length === 0
        || exact['itemIds'].some(value => typeof value !== 'string' || !value.trim())) {
        throw new Error('itemIds must be a non-empty array of strings');
      }
      const itemIds = (exact['itemIds'] as string[]).map(value => value.trim());
      if (new Set(itemIds).size !== itemIds.length) throw new Error('itemIds must not contain duplicates');
      const caller = deps.getCaller(exec);
      if (caller.actor !== 'd' || !caller.boundTaskId) {
        throw new Error('permission denied: kanban_verify is reserved for the authenticated bound D task');
      }
      const state = deps.kanban.snapshotSync();
      const task = scopedTask(state, caller);
      if (task.assignee !== 'd' || task.mode !== 'execute' || task.status !== 'running') {
        throw new Error('permission denied: kanban_verify requires an active D execution task');
      }
      const identity = sessionIdentity(exec, task.id);
      const runtimeIdentity = exec?.agent && typeof exec.agent === 'object' ? runtimeIdentityForAgent(exec.agent) : null;
      if (!runtimeIdentity || runtimeIdentity.target.kind !== 'task'
        || runtimeIdentity.target.chainId !== task.chainId || runtimeIdentity.target.taskId !== task.id
        || runtimeIdentity.sessionId !== identity.sessionId) {
        throw new Error('permission denied: kanban_verify requires the current active runtime identity');
      }
      const resolved = state.contracts ? resolveContract(state.contracts, task.chainId) : null;
      if (!resolved?.ok || !resolved.value.plan) {
        return typedFailure('needs-evidence', 'active-contract-unavailable', ['policyRef', 'planRef'],
          'Restore the adopted policy and plan before requesting D verification') as unknown as JsonValue;
      }
      const items = resolved.value.plan.body.items;
      const requested = itemIds.map(itemId => items.find(item => item.id === itemId));
      if (requested.some(item => !item || item.method !== 'automated')) {
        return typedFailure('correctable', 'verification-item-not-executable', ['itemIds'],
          'Select only automated items from the current adopted plan') as unknown as JsonValue;
      }
      if (!deps.verifyDItems) {
        return typedFailure('needs-evidence', 'verification-capability-unavailable', ['execution'],
          'Restore the controlled D verification adapter before requesting verification') as unknown as JsonValue;
      }
      return deps.verifyDItems({ task, sessionId: identity.sessionId, runtimeIdentity, itemIds });
    },
  });
}

function scopedTask(state: BoardState, caller: ToolCaller): Task {
  if (caller.boundTaskId === undefined) throw new Error('permission denied: contract tool requires a bound task');
  const task = state.tasks.get(caller.boundTaskId);
  if (!task) throw new Error('unknown bound task: ' + caller.boundTaskId);
  const chain = state.chains.get(task.chainId);
  if (!chain || chain.executionContractVersion !== 2) {
    throw new Error('contract-v2 tool used outside an execution-contract-v2 task');
  }
  return task;
}

/**
 * The current code digest for a D task, read from the recorded runs.
 *
 * A revision request must be judged against the code that is actually
 * persisted, not against a digest the caller claims.
 */
/**
 * D may request a formal plan amendment only for changed goals, verification
 * scope, dependencies, permissions or environment effects. Runner selection
 * is handled by the source-bound project method path or a runtime interruption.
 *
 * The tool binds the caller, chain and task from the authenticated host
 * session — the arguments may only describe the candidate content. The
 * policy, plan and code digest the candidate is judged by are read from the
 * persisted contract, never from the model.
 */
function requestRevisionTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_request_tdd_revision',
    description: 'Request a formal D plan amendment only when an approved goal, acceptance scope, dependency, permission, environment effect or verification evidence type has changed. Runner-only method changes use the source-backed project method path or runtime interruption. Submit failureEvidence, impact, reason and candidate: {version: 1, planBody, policyBody?}. Use a complete PlanBody with unambiguous repository-relative source paths. The system binds the immutable candidate to the current contract and recorded code snapshot, then blocks the same D task. This tool opens Ask Me in this D session and waits for the human decision; after it returns, end this turn. If approved, the system applies the amendment and resumes this same D card after the turn ends. Only the user can approve.',
    parameters: {
      // §4.4 tool table: 失效证据、可行候选、影响及理由.
      failureEvidence: { type: 'string', required: true },
      candidate: {
        type: 'object', required: true, additionalProperties: false,
        properties: {
          version: { type: 'number', required: true, enum: [1] },
          planBody: { type: 'object', required: true, additionalProperties: true, description: 'Complete replacement PlanBody linked to the current policy, or to policyBody when changing policy.' },
          policyBody: { type: 'object', additionalProperties: true, description: 'Optional complete replacement PolicyBody; omit to retain the approved policy.' },
        },
      },
      impact: { type: 'string', required: true },
      reason: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: {
      failureEvidence?: unknown; candidate?: unknown; impact?: unknown; reason?: unknown;
    }, exec?: ToolExecContext) {
      const exact = exactArgs(args, ['failureEvidence', 'candidate', 'impact', 'reason']);
      for (const key of ['failureEvidence', 'impact', 'reason']) {
        if (typeof exact[key] !== 'string' || !(exact[key] as string).trim()) {
          throw new Error(`${key} must be a non-empty string`);
        }
      }
      const content = exact['candidate'];
      if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new Error('candidate must be an object');
      }
      const caller = deps.getCaller(exec);
      if (caller.actor !== 'd' || !caller.boundTaskId) {
        throw new Error('permission denied: a plan amendment request is reserved for the authenticated bound D task');
      }
      const state = deps.kanban.snapshotSync();
      const task = scopedTask(state, caller);
      sessionIdentity(exec, task.id);
      const active = state.contracts?.active.get(task.chainId);
      if (!active?.planRef) {
        throw new Error('contract-v2 plan amendment request requires an adopted plan');
      }
      const contracts = state.contracts;
      const policy = contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
      const plan = contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
      if (!policy || !plan) throw new Error('contract-v2 plan amendment request requires complete active policy and plan records');
      const checkedCandidate = resolveRevisionCandidateProposal(content, policy, plan);
      if (!checkedCandidate.ok) throw new Error(`[revision-candidate-invalid] ${checkedCandidate.reason}; correct the complete candidate before blocking D`);
      if (isRunnerOnlyAmendment(policy, plan.body, checkedCandidate.value.policy, checkedCandidate.value.plan.body)) {
        throw new Error('[runner-only-revision-not-required] runner-only changes do not require a plan revision; select a source-backed project runner or hand off a runtime interruption');
      }
      // The candidate is judged by the persisted contract and the current code
      // facts, so those are read here rather than taken from the arguments.
      // The failure evidence, the candidate, the impact and the reason are
      // archived together so the approver sees the whole request.
      const artifact = await deps.kanban.archiveRevisionCandidate({
        failureEvidence: exact['failureEvidence'],
        candidate: content,
        impact: exact['impact'],
        reason: exact['reason'],
      });
      const candidateDigest = checkedCandidate.value.candidateDigest;
      const codeDigest = latestRecordedCodeDigest(state, task.id);
      if (!codeDigest) throw new Error('contract-v2 plan amendment request requires a recorded D code snapshot');
      const candidate = {
        id: `rev-${task.id}-${candidateDigest.slice(0, 16)}`,
        ref: { id: `rev-${task.id}-${candidateDigest.slice(0, 16)}`, revision: 1, digest: candidateDigest },
        artifact,
        requestingTaskId: task.id,
        policyRef: active.policyRef,
        planRef: active.planRef,
        codeDigest,
      };
      const alreadyRequested = !!state.contracts?.revisionRequests.has(candidate.id);
      const stored = await deps.kanban.requestRevision({
        taskId: task.id,
        candidate,
        reason: [
          exact['failureEvidence'], exact['impact'], exact['reason'],
        ].join('\n'),
      }, caller.actor);
      let cardApprovalQueued = false;
      if (!alreadyRequested && deps.onRevisionRequested) {
        try {
          cardApprovalQueued = await deps.onRevisionRequested({
            chainId: task.chainId, taskId: task.id, candidateId: stored.id,
          });
        } catch {
          cardApprovalQueued = false;
        }
      }
      return {
        candidateId: stored.id,
        artifact: stored.artifact,
        status: 'blocked-awaiting-approval',
        ownerNoticeQueued: false,
        cardApprovalQueued,
        guidance: cardApprovalQueued
          ? 'The Ask Me decision in this D session has resolved. End this turn now. If the user approved, the system applies the amendment and resumes this same D card after the turn ends; if declined or timed out, D stays blocked.'
          : 'Keep D blocked. Reopen this D session or use /resume here to show Ask Me again. The command cannot approve.',
      } as unknown as JsonValue;
    },
  });
}

const developerEvidence = 'Use kanban_get_execution_contract {} for runs and assessments. D cannot read raw streams; use kanban_verify for missing verification, not kanban_complete.';

async function inspectContract(
  service: KanbanService,
  caller: ToolCaller,
  options: { runId?: string; stream?: 'stdout' | 'stderr'; readRunOutput?: ContractToolDeps['readRunOutput'] } = {},
) {
  const state = service.snapshotSync();
  const task = scopedTask(state, caller);
  const index = state.contracts;
  if (!index) {
    return typedFailure<never>(
      'needs-evidence',
      'contract-index-unavailable',
      ['contracts'],
      'Restore the persisted execution contract before requesting execution evidence',
    );
  }
  const resolved = resolveContract(index, task.chainId);
  if (!resolved.ok || !resolved.value.plan) {
    return typedFailure<never>(
      'needs-evidence',
      'active-contract-unavailable',
      ['policyRef', 'planRef'],
      'Restore the approved active policy and adopted plan before executing',
    );
  }
  const decorateRun = (run: (typeof index.runs extends Map<string, infer R> ? R : never)) => {
    const pending = index.pendingRuns.get(run.requestId)?.request;
    return {
      ...run,
      ...(pending?.request.methodSourceRef ? { methodSourceRef: pending.request.methodSourceRef } : {}),
      ...(pending?.runner ? { actualRunner: pending.runner } : {}),
    };
  };
  const runs = [...index.runs.values()].filter(run =>
    run.chainId === task.chainId && run.taskId === task.id).map(decorateRun);
  const assessments = [...index.assessments.values()].filter(assessment =>
    runs.some(run => run.id === assessment.runId));
  const parent = task.parents[0];
  const reviewed = caller.actor === 'dt' && task.assignee === 'dt' && task.mode === 'review-impl' && parent
    ? selectCurrentReviewEvidence(state, task.chainId, parent, resolved.value.policy.ref, resolved.value.plan.ref)
    : null;
  const reviewRuns = reviewed?.runs.map(decorateRun) ?? [];
  const readable = reviewRuns.filter(run => !reviewOutputRestricted(resolved.value.plan?.body.items.find(item => item.id === run.itemId)));
  const reviewAssessments = reviewed
    ? [...index.assessments.values()].filter(assessment =>
      reviewed.runs.some(run => run.id === assessment.runId))
    : [];
  if (options.runId === undefined && !options.readRunOutput) {
    return {
      ok: true as const, chainId: task.chainId, task: pickTask(task), policy: resolved.value.policy,
      plan: resolved.value.plan, runs: runs.length > 0 ? runs : reviewRuns,
      assessments: runs.length > 0 ? assessments : reviewAssessments,
      ...(caller.actor === 'd' ? { nextAction: developerEvidence } : {}),
      ...(caller.actor === 'dt' && task.assignee === 'dt' && task.mode === 'review-impl'
        ? {
          reviewRuns,
          reviewAssessments,
          redExecutionHistory: parent ? redExecutionHistory(index, task.chainId, parent,
            resolved.value.policy.ref, resolved.value.plan.ref) : [],
          ...(reviewRuns.length === 0
            ? {
              nextAction: 'No current d-gate run is bound to the reviewed delivery. Read the card evidence and use kanban_dt_recheck for an approved automated item; never read plugin-private paths directly.',
            }
            : {
              nextAction: 'Cite reviewAssessments. ' + (readable.length
                ? `Raw streams are available only for reviewed run IDs: ${readable.map(run => run.id).join(', ')}. `
                : 'Raw test logs are restricted. ')
                + 'Use kanban_dt_recheck for an approved independent check. Do not read plugin-private paths directly.',
            }),
        }
        : {}),
      artifactRoot: 'plugin-private:current-chain',
    };
  }
  if (typeof options.runId !== 'string' || !options.runId.trim()) {
    return typedFailure<never>('correctable', 'invalid-run-output-request', ['runId'], 'Specify the persisted run ID');
  }
  if (options.stream !== 'stdout' && options.stream !== 'stderr') {
    return typedFailure<never>('correctable', 'invalid-run-output-request', ['stream'], 'Specify stdout or stderr');
  }
  if (!options.readRunOutput) {
    return typedFailure<never>('needs-evidence', 'run-output-reader-unavailable', ['artifacts'],
      'Inject a reviewed run output reader before reading bound evidence');
  }
  // DT reviews the current delivery, while the production reader enforces stream access.
  const run = runs.find(value => value.id === options.runId)
    ?? reviewRuns.find(value => value.id === options.runId);
  if (!run) {
    return typedFailure<never>('needs-evidence', 'run-output-unavailable', ['runId'],
      'Choose a run bound to this task or the current DT delivery');
  }
  const ref = options.stream === 'stdout' ? run.stdout : run.stderr;
  try {
    const content = await options.readRunOutput({
      runId: options.runId, stream: options.stream, ref, caller,
    });
    return {
      ok: true as const, chainId: task.chainId, runId: options.runId,
      stream: options.stream, artifact: ref, content,
    };
  } catch (error) {
    if (caller.actor === 'd' || (caller.actor === 'dt' && !readable.includes(run))) {
      return { ok: false as const, kind: 'needs-evidence' as const, code: 'run-output-unavailable',
        paths: ['artifacts'], evidenceRefs: [], nextAction: caller.actor === 'd' ? developerEvidence
          : 'Use reviewAssessments from kanban_get_execution_contract {} or kanban_dt_recheck. Do not retry restricted streams.' };
    }
    return typedFailure<never>('needs-evidence', 'run-output-unavailable', ['artifacts'],
      `The hash-bound output is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function pickTask(task: Task) {
  return {
    id: task.id,
    chainId: task.chainId,
    assignee: task.assignee,
    mode: task.mode,
    status: task.status,
  };
}

function inspectOnlyReadTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_get_execution_contract',
    description: 'Read the approved policy, adopted plan, runs and assessments with {}. D uses the records only. DT may request {runId, stream} only for eligible current parent runs identified by the contract. Never open private artifact paths.',
    parameters: {
      ...(deps.readRunOutput ? {
        runId: { type: 'string', description: 'Persisted run ID; supply it together with stream to read one run output, or omit it to read the whole current contract.' },
        stream: { type: 'string', enum: ['stdout', 'stderr'], description: 'Required together with runId; omit both to read the whole current contract.' },
      } : {}),
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args: Record<string, never>, exec?: ToolExecContext) {
      const caller = deps.getCaller(exec);
      if (caller.boundTaskId) sessionIdentity(exec, caller.boundTaskId);
      const rule = deps.readRunOutput
        ? 'Rule: use {} or {runId, stream}. Next step: omit both keys or supply a run ID and stdout or stderr.'
        : 'Rule: only {} is supported. Next step: omit all keys.';
      const args: Record<string, unknown> = _args;
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('contract tool arguments must be an object. ' + rule);
      }
      const unknown = Object.keys(args).filter(key => !deps.readRunOutput || (key !== 'runId' && key !== 'stream'));
      if (unknown.length) throw new Error(`unexpected contract tool argument (unknown key(s): ${unknown.join(', ')}). ${rule}`);
      const hasRunId = Object.hasOwn(args, 'runId');
      const hasStream = Object.hasOwn(args, 'stream');
      if (hasRunId !== hasStream) {
        const missing = hasRunId ? 'stream' : 'runId';
        throw new Error(
          `incomplete contract run output request: ${missing} is missing. ${rule}`,
        );
      }
      if (!hasRunId) {
        return inspectContract(deps.kanban, caller) as unknown as JsonValue;
      }
      if (typeof args['runId'] !== 'string' || args['runId'].trim().length === 0
        || (args['stream'] !== 'stdout' && args['stream'] !== 'stderr')) {
        throw new Error(
          'contract run output request must supply a non-empty runId and stream=stdout|stderr. '
          + `${rule}`,
        );
      }
      return inspectContract(deps.kanban, caller, {
        runId: args['runId'], stream: args['stream'], readRunOutput: deps.readRunOutput,
      }) as unknown as JsonValue;
    },
  });
}

function captureRedTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_capture_tdd_red',
    description: 'Run one automated verification item through the host ShellExecutor and record an immutable red-capture RunRecord. Provide the plan item, exact concrete files and a failure explanation. Optional methodSourceRef may select an existing project test script (package.json#scripts.<name>) or a language-neutral argv method declaration (<relative>.json#methods.<name>) only when its source was approved as a project recommendation; the system reads and validates that declaration, derives argv, and rejects arbitrary shell commands.',
    parameters: {
      itemId: { type: 'string', required: true },
      selectedFiles: { type: 'array', required: true, items: { type: 'string' } },
      failureExplanation: { type: 'string', required: true },
      methodSourceRef: { type: 'string', description: 'Optional approved project method source: package.json#scripts.<test-script> or <relative>.json#methods.<name>. Use only for a project-recommendation; user-requirement methods stay fixed.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: {
      itemId?: unknown;
      selectedFiles?: unknown;
      failureExplanation?: unknown;
      methodSourceRef?: unknown;
    }, exec?: ToolExecContext) {
      const json = (value: unknown): JsonValue => value as JsonValue;
      const baseKeys = ['itemId', 'selectedFiles', 'failureExplanation'];
      const exact = exactArgs(args, Object.hasOwn(args, 'methodSourceRef') ? [...baseKeys, 'methodSourceRef'] : baseKeys);
      if (typeof exact['itemId'] !== 'string' || !exact['itemId'].trim()) {
        throw new Error('itemId must be a non-empty string');
      }
      if (!Array.isArray(exact['selectedFiles']) || exact['selectedFiles'].length === 0
        || exact['selectedFiles'].some(value => typeof value !== 'string' || !value.trim())) {
        throw new Error('selectedFiles must be a non-empty array of strings');
      }
      if (typeof exact['failureExplanation'] !== 'string' || !exact['failureExplanation'].trim()) {
        throw new Error('failureExplanation must be a non-empty string');
      }
      if (exact['methodSourceRef'] !== undefined
        && (typeof exact['methodSourceRef'] !== 'string' || !exact['methodSourceRef'].trim())) {
        throw new Error('methodSourceRef must be a non-empty project source reference');
      }
      const caller = deps.getCaller(exec);
      if (caller.actor !== 'd' || !caller.boundTaskId) {
        throw new Error('permission denied: red capture is reserved for the authenticated bound D task');
      }
      const task = scopedTask(deps.kanban.snapshotSync(), caller);
      const identity = sessionIdentity(exec, task.id);
      const index = deps.kanban.snapshotSync().contracts;
      const resolved = index ? resolveContract(index, task.chainId) : null;
      if (!resolved?.ok || !resolved.value.plan) {
        return json(typedFailure(
          'needs-evidence',
          'active-contract-unavailable',
          ['policyRef', 'planRef'],
          'Restore the approved policy and adopted plan before red capture',
        ));
      }
      const item = resolved.value.plan.body.items.find(value => value.id === exact['itemId']);
      if (!item || item.method !== 'automated') {
        return json(typedFailure(
          'correctable',
          'verification-item-not-executable',
          ['itemId'],
          'Select an automated item from the current adopted plan',
        ));
      }
      if (!deps.executionFor) {
        return json(typedFailure(
          'needs-evidence',
          'execution-capability-unavailable',
          ['shell'],
          'Restore the production contract execution adapter and host shell capability',
        ));
      }
      const request: RunRequest = {
        requestId: deps.createRequestId?.() ?? randomUUID(),
        chainId: task.chainId,
        taskId: task.id,
        itemId: item.id,
        origin: 'red-capture',
        expectedPolicyRef: resolved.value.policy.ref,
        expectedPlanRef: resolved.value.plan.ref,
        selectedFiles: exact['selectedFiles'] as string[],
        ...(typeof exact['methodSourceRef'] === 'string' ? { methodSourceRef: exact['methodSourceRef'] } : {}),
      };
      const execution = await deps.executionFor({
        taskId: task.id,
        sessionId: identity.sessionId,
        agentCwd: identity.agentCwd,
        action: 'red-capture',
      });
      const result = await execution.run(request, exec?.signal);
      return json(result.ok
        ? { ...result, ...runFeedback(deps.kanban.snapshotSync(), request, result.value.id), failureExplanation: exact['failureExplanation'] }
        : withRecovery(result));
    },
  });
}

/**
 * The DT's targeted re-verification.
 *
 * The approved rule is that the DT reviews the approved scenarios, the
 * implementation call path, the assertions and the execution ownership, and
 * re-verifies the doubts and risks it found — it does not repeat the whole
 * suite instead of reviewing. This tool runs exactly one approved automated
 * item on the current code and records it as a `dt-recheck` run, so the DT's
 * own targeted verification is a first-class, persisted fact.
 */
function dtRecheckTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_dt_recheck',
    description: 'Re-verify one already-approved automated verification item during the DT review. Provide the plan item, exact concrete files and the doubt you are checking. Omit methodSourceRef to run the approved argv. Use the returned assessment directly; raw test streams are restricted. Optional methodSourceRef may select an existing package test script or JSON methods.<name> argv declaration only when its source was approved as a project recommendation; the system validates the method and records actual argv. Arbitrary shell commands are rejected.',
    parameters: {
      itemId: { type: 'string', required: true },
      selectedFiles: { type: 'array', required: true, items: { type: 'string' } },
      doubt: { type: 'string', required: true },
      methodSourceRef: { type: 'string', description: 'Optional approved project method source (package.json#scripts.<test-script> or <relative>.json#methods.<name>); user-requirement methods remain fixed.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: {
      itemId?: unknown;
      selectedFiles?: unknown;
      doubt?: unknown;
      methodSourceRef?: unknown;
    }, exec?: ToolExecContext) {
      const json = (value: unknown): JsonValue => value as JsonValue;
      const baseKeys = ['itemId', 'selectedFiles', 'doubt'];
      const exact = exactArgs(args, Object.hasOwn(args, 'methodSourceRef') ? [...baseKeys, 'methodSourceRef'] : baseKeys);
      if (typeof exact['itemId'] !== 'string' || !exact['itemId'].trim()) {
        throw new Error('itemId must be a non-empty string');
      }
      if (!Array.isArray(exact['selectedFiles']) || exact['selectedFiles'].length === 0
        || exact['selectedFiles'].some(value => typeof value !== 'string' || !value.trim())) {
        throw new Error('selectedFiles must be a non-empty array of strings');
      }
      if (typeof exact['doubt'] !== 'string' || !exact['doubt'].trim()) {
        throw new Error('doubt must be a non-empty string');
      }
      if (exact['methodSourceRef'] !== undefined
        && (typeof exact['methodSourceRef'] !== 'string' || !exact['methodSourceRef'].trim())) {
        throw new Error('methodSourceRef must be a non-empty project source reference');
      }
      const caller = deps.getCaller(exec);
      if (caller.actor !== 'dt' || !caller.boundTaskId) {
        throw new Error('permission denied: the targeted re-verification is reserved for the authenticated bound DT task');
      }
      const task = scopedTask(deps.kanban.snapshotSync(), caller);
      const identity = sessionIdentity(exec, task.id);
      const index = deps.kanban.snapshotSync().contracts;
      const resolved = index ? resolveContract(index, task.chainId) : null;
      if (!resolved?.ok || !resolved.value.plan) {
        return json(typedFailure(
          'needs-evidence',
          'active-contract-unavailable',
          ['policyRef', 'planRef'],
          'Restore the approved policy and adopted plan before the targeted re-verification',
        ));
      }
      const item = resolved.value.plan.body.items.find(value => value.id === exact['itemId']);
      if (!item || item.method !== 'automated') {
        return json(typedFailure(
          'correctable',
          'verification-item-not-executable',
          ['itemId'],
          'Select an automated item from the current adopted plan',
        ));
      }
      if (!deps.executionFor) {
        return json(typedFailure(
          'needs-evidence',
          'execution-capability-unavailable',
          ['shell'],
          'Restore the production contract execution adapter and host shell capability',
        ));
      }
      const request: RunRequest = {
        requestId: deps.createRequestId?.() ?? randomUUID(),
        chainId: task.chainId,
        taskId: task.id,
        itemId: item.id,
        origin: 'dt-recheck',
        expectedPolicyRef: resolved.value.policy.ref,
        expectedPlanRef: resolved.value.plan.ref,
        selectedFiles: exact['selectedFiles'] as string[],
        ...(typeof exact['methodSourceRef'] === 'string' ? { methodSourceRef: exact['methodSourceRef'] } : {}),
      };
      const execution = await deps.executionFor({
        taskId: task.id,
        sessionId: identity.sessionId,
        agentCwd: identity.agentCwd,
        action: 'dt-recheck',
      });
      const result = await execution.run(request, exec?.signal);
      return json(result.ok
        ? { ...result, ...runFeedback(deps.kanban.snapshotSync(), request, result.value.id), doubt: exact['doubt'] }
        : withRecovery(result));
    },
  });
}

export function buildContractTools(deps: ContractToolDeps) {
  return [
    ...(deps.verifyDItems ? [kanbanVerifyTool(deps)] : []),
    inspectOnlyReadTool(deps),
    captureRedTool(deps),
    dtRecheckTool(deps),
    requestRevisionTool(deps),
  ];
}
