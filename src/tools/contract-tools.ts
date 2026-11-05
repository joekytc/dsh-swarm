import { randomUUID } from 'node:crypto';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { KanbanService } from '../domain/kanban-service.js';
import { resolveContract } from '../domain/contract-policy.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import { resolveRevisionCandidateProposal } from '../domain/revision-candidate.js';
import type {
  ContractExecution,
  OperationResult,
  RunRequest,
} from '../domain/execution-contract.js';
import type { BoardState, Task } from '../domain/types.js';
import type { GetToolCaller, ToolCaller, ToolExecContext } from './tool-caller.js';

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
}

function typedFailure<T>(
  kind: Extract<OperationResult<T>, { ok: false }>['kind'],
  code: string,
  paths: readonly string[],
  nextAction: string,
): OperationResult<T> {
  return { ok: false, kind, code, paths, evidenceRefs: [], nextAction };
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
  if (sessionId !== `kbn-${boundTaskId}`) {
    throw new Error('permission denied: host session is not bound to this task');
  }
  const agentCwd = typeof header['cwd'] === 'string' && header['cwd'].trim()
    ? header['cwd'].trim()
    : null;
  return { sessionId, agentCwd };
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
function currentCodeDigestOf(state: BoardState, taskId: string): string {
  const digests = new Set<string>();
  for (const run of state.contracts?.runs.values() ?? []) {
    if (run.taskId !== taskId) continue;
    digests.add(run.after.inputDigest);
  }
  if (digests.size !== 1) {
    throw new Error('contract-v2 method revision request requires exactly one current code digest');
  }
  return [...digests][0]!;
}

/**
 * D asks for a method revision when the approved method cannot run.
 *
 * The tool binds the caller, chain and task from the authenticated host
 * session — the arguments may only describe the candidate content. The
 * policy, plan and code digest the candidate is judged by are read from the
 * persisted contract, never from the model.
 */
function requestRevisionTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_request_tdd_revision',
    description: 'Request a TDD method revision when the approved method cannot run. candidate must be version 1 with a complete PlanBody and may include a complete replacement PolicyBody; omit policyBody to keep the current policy. The system validates the candidate against the active policy, binds the archived proposal to current refs and code, and blocks D. Only the main session can later show and approve this exact candidate; this tool never approves or resumes it.',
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
        throw new Error('permission denied: a method revision request is reserved for the authenticated bound D task');
      }
      const state = deps.kanban.snapshotSync();
      const task = scopedTask(state, caller);
      sessionIdentity(exec, task.id);
      const active = state.contracts?.active.get(task.chainId);
      if (!active?.planRef) {
        throw new Error('contract-v2 method revision request requires an adopted plan');
      }
      const contracts = state.contracts;
      const policy = contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
      const plan = contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
      if (!policy || !plan) throw new Error('contract-v2 method revision request requires complete active policy and plan records');
      const checkedCandidate = resolveRevisionCandidateProposal(content, policy, plan);
      if (!checkedCandidate.ok) throw new Error(`[revision-candidate-invalid] ${checkedCandidate.reason}; correct the complete candidate before blocking D`);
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
      const candidate = {
        id: `rev-${task.id}-${candidateDigest.slice(0, 16)}`,
        ref: { id: `rev-${task.id}-${candidateDigest.slice(0, 16)}`, revision: 1, digest: candidateDigest },
        artifact,
        requestingTaskId: task.id,
        policyRef: active.policyRef,
        planRef: active.planRef,
        codeDigest: currentCodeDigestOf(state, task.id),
      };
      const stored = await deps.kanban.requestRevision({
        taskId: task.id,
        candidate,
        reason: [
          exact['failureEvidence'], exact['impact'], exact['reason'],
        ].join('\n'),
      }, caller.actor);
      return {
        candidateId: stored.id,
        artifact: stored.artifact,
        status: 'blocked-awaiting-approval',
      } as unknown as JsonValue;
    },
  });
}

function inspectContract(
  service: KanbanService,
  caller: ToolCaller,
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
  const runs = [...index.runs.values()].filter(run =>
    run.chainId === task.chainId && run.taskId === task.id);
  const assessments = [...index.assessments.values()].filter(assessment =>
    runs.some(run => run.id === assessment.runId));
  return {
    ok: true as const,
    chainId: task.chainId,
    task: pickTask(task),
    policy: resolved.value.policy,
    plan: resolved.value.plan,
    runs,
    assessments,
    artifactRoot: 'plugin-private:current-chain',
  };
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
    description: 'Read the persisted execution contract for the current bound task: approved policy, adopted plan, RunRecords and assessments. The tool derives the chain and task from the authenticated host session. It returns artifact references, never arbitrary host file paths.',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args: Record<string, never>, exec?: ToolExecContext) {
      const args = exactArgs(_args, []);
      if (Object.keys(args).length !== 0) throw new Error('unexpected contract tool argument');
      const caller = deps.getCaller(exec);
      if (caller.boundTaskId) sessionIdentity(exec, caller.boundTaskId);
      return inspectContract(deps.kanban, caller) as unknown as JsonValue;
    },
  });
}

function captureRedTool(deps: ContractToolDeps) {
  return defineTool({
    name: 'kanban_capture_tdd_red',
    description: 'Run one already-approved automated verification item through the host ShellExecutor and record an immutable red-capture RunRecord. Provide only the plan item, exact concrete files and a failure explanation. The system fixes the caller, session, task, origin, argv, worktree and source evidence from persisted state; arbitrary commands are rejected.',
    parameters: {
      itemId: { type: 'string', required: true },
      selectedFiles: { type: 'array', required: true, items: { type: 'string' } },
      failureExplanation: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: {
      itemId?: unknown;
      selectedFiles?: unknown;
      failureExplanation?: unknown;
    }, exec?: ToolExecContext) {
      const json = (value: unknown): JsonValue => value as JsonValue;
      const exact = exactArgs(args, ['itemId', 'selectedFiles', 'failureExplanation']);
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
      };
      const execution = await deps.executionFor({
        taskId: task.id,
        sessionId: identity.sessionId,
        agentCwd: identity.agentCwd,
        action: 'red-capture',
      });
      const result = await execution.run(request, exec?.signal);
      return json(result.ok
        ? { ...result, failureExplanation: exact['failureExplanation'] }
        : result);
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
    description: 'Re-verify one already-approved automated verification item during the DT review. Provide the plan item, the exact concrete files and the doubt you are checking. The system fixes the caller, session, task, origin, argv, worktree and source evidence from persisted state; arbitrary commands are rejected.',
    parameters: {
      itemId: { type: 'string', required: true },
      selectedFiles: { type: 'array', required: true, items: { type: 'string' } },
      doubt: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args: {
      itemId?: unknown;
      selectedFiles?: unknown;
      doubt?: unknown;
    }, exec?: ToolExecContext) {
      const json = (value: unknown): JsonValue => value as JsonValue;
      const exact = exactArgs(args, ['itemId', 'selectedFiles', 'doubt']);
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
      };
      const execution = await deps.executionFor({
        taskId: task.id,
        sessionId: identity.sessionId,
        agentCwd: identity.agentCwd,
        action: 'dt-recheck',
      });
      const result = await execution.run(request, exec?.signal);
      return json(result.ok
        ? { ...result, doubt: exact['doubt'] }
        : result);
    },
  });
}

export function buildContractTools(deps: ContractToolDeps) {
  return [inspectOnlyReadTool(deps), captureRedTool(deps), dtRecheckTool(deps), requestRevisionTool(deps)];
}
