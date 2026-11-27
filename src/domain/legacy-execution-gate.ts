import { type V2AcceptanceBinding } from './execution-contract-version.js';
import type { BoardState, Chain, KanbanEvent, Task } from './types.js';
import type { ContractIndex } from './execution-contract.js';
import type { RuntimeIndex } from './runtime-execution.js';

export type LegacyChainClass =
  | 'complete-terminal-read-only'
  | 'abnormal-unfinished'
  | 'old-v2-legal'
  | 'unknown';

export interface ChainClassBoardFacts {
  chainId: string;
  finalStatus: Chain['status'];
  executionContractVersion: 2 | null;
  checklistContractVersion: 1 | null;
  v2Acceptance: V2AcceptanceBinding | null;
  finalStatusSeq: number | null;
  finalStatusKind: string | null;
  tasks: readonly { taskId: string; finalStatus: Task['status']; heartbeats: readonly number[] }[];
  acceptanceActivityPresent: boolean;
}

export interface ChainClassContractFacts {
  adopted: boolean;
  activePolicyRef: unknown;
  activePlanRef: unknown;
  publicationRecords: readonly { taskId: string; resultKnown: boolean; uncertain: boolean }[];
  pendingPublicationUncertain: boolean;
  pendingRunsPresent: boolean;
  technicalRecoveryPresent: boolean;
}

export interface ChainClassRuntimeFacts {
  adopted: boolean;
  activeAttempts: readonly string[];
  reservedAttempts: readonly string[];
  launches: readonly string[];
  currentTargets: readonly string[];
  interruptions: readonly string[];
  retrySchedules: readonly string[];
  finalizationPending: boolean;
  completionIntentsPending: boolean;
  deliveryAnchorsActive: boolean;
}

export interface ChainClassHistoryFacts {
  creationProtocol: {
    executionContractVersion: 2 | null;
    checklistContractVersion: 1 | null;
    v2AcceptanceOnCreation: boolean;
    trustedAdmissionEvidence: boolean;
    legacyCreationProven: boolean;
    openModeAdmission?: boolean;
  };
  terminalEvent: { seq: number; kind: string | null } | null;
  laterExecutionFacts: readonly { seq: number; kind: string }[];
  postTerminalHeartbeat: boolean;
  postTerminalAttempt: boolean;
  postTerminalSession: boolean;
  postTerminalPublication: boolean;
  postTerminalAcceptance: boolean;
  taskHistory: readonly {
    taskId: string;
    finalStatus: Task['status'];
    terminalHistory: readonly { seq: number; kind: string }[];
    failureHistory: readonly { seq: number; kind: string; reason: string | null }[];
  }[];
  oldPolicyVersion: number | null;
}

export interface LegacyChainClassificationInput {
  board: ChainClassBoardFacts;
  contracts?: ChainClassContractFacts;
  runtime?: ChainClassRuntimeFacts;
  history?: ChainClassHistoryFacts;
  identity?: { chainId?: string; taskId?: string; taskChainId?: string };
  class?: LegacyChainClass;
  executionSurface?: string;
}

export interface LegacyChainClassification {
  readonly class: LegacyChainClass;
  readonly reason:
    | 'v2-creation-protocol'
    | 'legacy-complete-terminal'
    | 'legacy-abnormal-unfinished'
    | 'unknown-insufficient-facts';
  readonly evidence: {
    incomplete: readonly string[];
    contradictory: readonly string[];
    currentActivity: readonly string[];
  };
}

export type LegacyExecutionGateSite =
  | 'chain-create'
  | 'v-wake'
  | 'task-dispatch'
  | 'task-write'
  | 'task-heartbeat'
  | 'task-comment'
  | 'task-fail'
  | 'chain-stall-terminal'
  | 'kb-publication'
  | 'role-runtime-guard'
  | 'planning-tdd-tool'
  | 'finalization-obligation';

export interface LegacyClassificationSource {
  readonly chains: ReadonlyMap<string, Chain>;
  readonly tasks: ReadonlyMap<string, Task>;
  readonly classificationFacts: ReadonlyMap<string, LegacyChainClassificationInput>;
}

export interface LegacyExecutionGateSnapshot extends LegacyClassificationSource {}

const trustedClassificationSources = new WeakSet<object>();

const RECEIVER_ADAPTERS = new Set(['src/dispatcher/reconcile.ts']);
const trustedClassificationFactMaps = new WeakSet<Map<string, LegacyChainClassificationInput>>();

function classificationEvents(state: Pick<BoardState, 'chains' | 'tasks' | 'events'>, chainId: string): {
  creationProtocol: ChainClassHistoryFacts['creationProtocol'];
  terminalEvent: { seq: number; kind: string | null } | null;
  laterExecutionFacts: readonly { seq: number; kind: string }[];
  postTerminalHeartbeat: boolean;
  postTerminalAttempt: boolean;
  postTerminalSession: boolean;
  postTerminalPublication: boolean;
  postTerminalAcceptance: boolean;
  taskHistory: ChainClassHistoryFacts['taskHistory'];
} {
  const chainEvents: readonly KanbanEvent[] = (state.events ?? [])
    .filter(event => event.chainId === chainId)
    .sort((a, b) => a.seq - b.seq);
  const created = chainEvents.find(event => event.kind === 'chain/created');
  const payload = (created?.payload ?? {}) as unknown as Partial<Chain>;
  const executionContractVersion = payload.executionContractVersion === 2 ? 2 : null;
  const checklistContractVersion = payload.checklistContractVersion === 1 ? 1 : null;
  const v2AcceptanceOnCreation = payload.v2Acceptance !== undefined;
  const trustedAdmissionEvidence = executionContractVersion === 2 && checklistContractVersion === 1
    && chainEvents.some(event => event.kind === 'contract/policy-approved'
      || event.kind === 'contract/policy-delta-approved');
  const openModeAdmission = trustedAdmissionEvidence && !v2AcceptanceOnCreation;
  const legacyCreationProven = !!created && executionContractVersion === null
    && checklistContractVersion === null && !v2AcceptanceOnCreation;
  const terminal = [...chainEvents].reverse().find(event => event.kind === 'chain/completed'
    || event.kind === 'chain/blocked');
  const laterExecutionFacts = terminal
    ? chainEvents.filter(event => event.seq > terminal.seq && EXECUTION_FACT_KINDS.has(event.kind))
      .map(event => ({ seq: event.seq, kind: event.kind }))
    : [];
  const afterTerminal = (kind: string): boolean => !!terminal
    && chainEvents.some(event => event.seq > terminal.seq && event.kind === kind);
  const taskHistory = [...(state.tasks?.values() ?? [])]
    .filter(task => task.chainId === chainId)
    .map(task => ({
      taskId: task.id,
      finalStatus: task.status,
      terminalHistory: chainEvents
        .filter(event => event.taskId === task.id && (event.kind === 'task/completed'
          || event.kind === 'task/blocked' || event.kind === 'task/archived'))
        .map(event => ({ seq: event.seq, kind: event.kind })),
      failureHistory: chainEvents
        .filter(event => event.taskId === task.id && event.kind === 'task/failed')
        .map(event => ({ seq: event.seq, kind: event.kind, reason: null })),
    }));
  return {
    creationProtocol: {
      executionContractVersion, checklistContractVersion, v2AcceptanceOnCreation,
      trustedAdmissionEvidence, legacyCreationProven, openModeAdmission,
    },
    terminalEvent: terminal ? { seq: terminal.seq, kind: terminal.kind } : null,
    laterExecutionFacts,
    postTerminalHeartbeat: afterTerminal('task/heartbeat'),
    postTerminalAttempt: afterTerminal('runtime/attempt-started'),
    postTerminalSession: afterTerminal('task/session-created'),
    postTerminalPublication: chainEvents.some(event => event.seq > (terminal?.seq ?? 0)
      && event.kind.startsWith('contract/publication')),
    postTerminalAcceptance: chainEvents.some(event => event.seq > (terminal?.seq ?? 0)
      && event.kind.startsWith('acceptance/')),
    taskHistory,
    oldPolicyVersion: null,
  };
}

const EXECUTION_FACT_KINDS = new Set<string>([
  'chain/reopened', 'chain/executing', 'chain/merge-requested', 'runtime/adopted',
  'runtime/round-opened', 'runtime/retry-scheduled', 'runtime/interrupted',
  'task/created', 'task/claimed', 'task/failed', 'task/blocked', 'task/unblocked',
]);

function boardFacts(state: Pick<BoardState, 'chains' | 'tasks' | 'acceptances'>, chainId: string, chain: Chain): ChainClassBoardFacts {
  const tasks = [...(state.tasks?.values() ?? [])].filter(task => task.chainId === chainId);
  return {
    chainId,
    finalStatus: chain.status,
    executionContractVersion: chain.executionContractVersion ?? null,
    checklistContractVersion: chain.checklistContractVersion ?? null,
    v2Acceptance: chain.v2Acceptance ?? null,
    finalStatusSeq: null,
    finalStatusKind: null,
    tasks: tasks.map(task => ({ taskId: task.id, finalStatus: task.status, heartbeats: task.heartbeats })),
    acceptanceActivityPresent: !!state.acceptances?.candidates
      && [...state.acceptances.candidates.keys()].includes(chainId),
  };
}

function contractFacts(state: Pick<BoardState, 'tasks'>, contracts: ContractIndex | undefined, chainId: string): ChainClassContractFacts | undefined {
  if (!contracts) return undefined;
  return {
    adopted: contracts.active.has(chainId),
    activePolicyRef: contracts.active.get(chainId)?.policyRef ?? null,
    activePlanRef: contracts.active.get(chainId)?.planRef ?? null,
    publicationRecords: [...contracts.publications.values()]
      .filter(record => state.tasks.get(record.taskId)?.chainId === chainId)
      .map(record => ({ taskId: record.taskId, resultKnown: !!record.result, uncertain: false })),
    pendingPublicationUncertain: [...contracts.pendingPublications.values()]
      .some(record => record.step === 'uncertain'),
    pendingRunsPresent: [...contracts.pendingRuns.values()].some(record => record.request.taskId
      && state.tasks.get(record.request.taskId)?.chainId === chainId),
    technicalRecoveryPresent: [...contracts.technicalRecoveries.values()]
      .some(record => state.tasks.get(record.taskId)?.chainId === chainId),
  };
}

function runtimeFacts(runtime: RuntimeIndex, chainId: string): ChainClassRuntimeFacts {
  if (!runtime?.attempts || !runtime.launches || !runtime.currentByTarget || !runtime.interruptions
    || !runtime.retrySchedules || !runtime.finalization || !runtime.completionIntents
    || !runtime.adoptedChains || !runtime.deliveryAnchors) {
    return {
      adopted: false, activeAttempts: [], reservedAttempts: [], launches: [], currentTargets: [],
      interruptions: [], retrySchedules: [], finalizationPending: false,
      completionIntentsPending: false, deliveryAnchorsActive: false,
    };
  }
  const attempts = [...runtime.attempts.values()]
    .filter(attempt => attempt.identity.target.chainId === chainId);
  const launches = [...runtime.launches.values()]
    .filter(launch => launch.identity.target.chainId === chainId);
  return {
    adopted: runtime.adoptedChains.has(chainId),
    activeAttempts: attempts.filter(attempt => attempt.status === 'active').map(attempt => attempt.identity.attemptId),
    reservedAttempts: attempts.filter(attempt => attempt.status === 'reserved').map(attempt => attempt.identity.attemptId),
    launches: launches.map(launch => launch.identity.attemptId),
    currentTargets: [...runtime.currentByTarget.values()]
      .filter(target => target.target.chainId === chainId).map(target => target.roundId),
    interruptions: [...runtime.interruptions.values()]
      .filter(item => item.target.chainId === chainId).map(item => item.id),
    retrySchedules: [...runtime.retrySchedules.values()]
      .filter(item => item.target.chainId === chainId).map(item => item.previousAttemptId),
    finalizationPending: [...runtime.finalization.values()].some(item => item.target.chainId === chainId && item.result === 'pending'),
    completionIntentsPending: [...runtime.completionIntents.values()].some(item => item.identity.target.chainId === chainId),
    deliveryAnchorsActive: [...runtime.deliveryAnchors.values()].some(item => item.chainId === chainId),
  };
}

/** Receiver-only adapter: derives classification facts from the current trusted BoardState. */
export function registerReceiverClassificationFacts(
  facts: ReadonlyMap<string, LegacyChainClassificationInput>,
  adapterModule: string,
): void {
  if (adapterModule !== 'src/dispatcher/reconcile.ts' || !RECEIVER_ADAPTERS.has(adapterModule)) {
    throw new TypeError('classification source is receiver-only');
  }
  if (facts instanceof Map) trustedClassificationFactMaps.add(facts as Map<string, LegacyChainClassificationInput>);
}

export function createReceiverClassificationSource(
  state: Pick<BoardState, 'chains' | 'tasks' | 'events' | 'runtime' | 'acceptances' | 'contracts'>,
  adapterModule: string,
): LegacyClassificationSource {
  if (adapterModule !== 'src/dispatcher/reconcile.ts' || !RECEIVER_ADAPTERS.has(adapterModule)) {
    throw new TypeError('classification source is receiver-only');
  }
  const chains = state.chains;
  const tasks = state.tasks;
  const facts = new Map<string, LegacyChainClassificationInput>();
  for (const [chainId, chain] of chains) {
    const history = classificationEvents(state, chainId);
    const contracts = contractFacts(state, state.contracts, chainId);
    const runtime = runtimeFacts(state.runtime ?? ({} as RuntimeIndex), chainId);
    facts.set(chainId, {
      board: boardFacts(state, chainId, chain),
      history,
      ...(contracts ? { contracts } : {}),
      runtime,
      identity: { chainId },
    });
    registerReceiverClassificationFacts(facts, adapterModule);
  }
  const source = Object.freeze({ chains, tasks, classificationFacts: facts });
  trustedClassificationSources.add(source);
  return source;
}

function trustedClassificationSource(
  source: LegacyClassificationSource | undefined,
): source is LegacyClassificationSource {
  return !!source && trustedClassificationSources.has(source);
}

export interface LegacyExecutionGateInput {
  site: LegacyExecutionGateSite;
  kind: 'create-chain' | 'chain' | 'task' | 'spec-card' | 'finalization-obligation';
  chainId?: string;
  taskId?: string;
  task?: { id?: string; chainId?: string };
  v2Acceptance?: V2AcceptanceBinding;
  sessionId?: string;
  boundTaskId?: string;
}

export type LegacyExecutionGateReason =
  | 'legacy-execution-disabled'
  | 'v2-admission-required'
  | 'v2-context-unresolved'
  | 'legacy-surface-disabled';

export type LegacyExecutionGateDecision =
  | { readonly action: 'admit'; readonly reason: null }
  | {
    readonly action: 'refuse';
    readonly reason: LegacyExecutionGateReason;
    readonly site: LegacyExecutionGateSite;
    readonly chainId: string | null;
    readonly taskId: string | null;
  };

const ADMIT: LegacyExecutionGateDecision = { action: 'admit', reason: null };

export function classifyLegacyChain(input: LegacyChainClassificationInput): LegacyChainClassification {
  const incomplete: string[] = [];
  const contradictory: string[] = [];
  const currentActivity: string[] = [];
  const board = input.board;
  const history = input.history;
  const identity = input.identity;

  if (!board?.chainId || !board.finalStatus) incomplete.push('chain-identity');
  if (identity?.chainId && identity.chainId !== board.chainId) contradictory.push('chain-identity');
  if (identity?.taskId && identity.taskChainId && identity.taskChainId !== board.chainId) {
    contradictory.push('task-chain-identity');
  }
  if (board && identity?.taskId && !board.tasks.some(task => task.taskId === identity.taskId)) {
    contradictory.push('task-id');
  }
  if (history && board && history.taskHistory.some(record => !board.tasks.some(task => task.taskId === record.taskId))) {
    contradictory.push('task-history-identity');
  }

  const creation = history?.creationProtocol;
  const v2Creation = creation?.executionContractVersion === 2 && creation.checklistContractVersion === 1
    && creation.trustedAdmissionEvidence
    && ((creation.v2AcceptanceOnCreation && board?.v2Acceptance !== undefined)
      || creation.openModeAdmission === true);
  if (creation?.executionContractVersion === 2
    && (creation.checklistContractVersion !== 1 || !creation.trustedAdmissionEvidence)) {
    incomplete.push('v2-creation-protocol');
  }

  if (contradictory.length > 0 || !board || !history || !board.chainId || !board.finalStatus || !creation) {
    return { class: 'unknown', reason: 'unknown-insufficient-facts', evidence: { incomplete, contradictory, currentActivity } };
  }

  if (v2Creation) {
    return { class: 'old-v2-legal', reason: 'v2-creation-protocol', evidence: { incomplete, contradictory, currentActivity } };
  }
  if (incomplete.length > 0 && !creation.legacyCreationProven) {
    return { class: 'unknown', reason: 'unknown-insufficient-facts', evidence: { incomplete, contradictory, currentActivity } };
  }
  if (!creation.legacyCreationProven) {
    return { class: 'unknown', reason: 'unknown-insufficient-facts', evidence: { incomplete: [...incomplete, 'creation-protocol'], contradictory, currentActivity } };
  }

  if (input.runtime) {
    const runtime = input.runtime;
    if (runtime.activeAttempts.length) currentActivity.push('active-attempt');
    if (runtime.reservedAttempts.length) currentActivity.push('reserved-attempt');
    if (runtime.launches.length) currentActivity.push('launch');
    if (runtime.currentTargets.length) currentActivity.push('current-target');
    if (runtime.interruptions.length) currentActivity.push('interruption');
    if (runtime.retrySchedules.length) currentActivity.push('retry-schedule');
    if (runtime.finalizationPending) currentActivity.push('finalization-pending');
    if (runtime.completionIntentsPending) currentActivity.push('completion-intent-pending');
    if (runtime.deliveryAnchorsActive) currentActivity.push('delivery-anchor-active');
  }
  if (input.contracts) {
    const contracts = input.contracts;
    if (contracts.pendingPublicationUncertain || contracts.publicationRecords.some(record => record.uncertain || !record.resultKnown)) {
      currentActivity.push('uncertain-publication');
    }
    if (contracts.pendingRunsPresent) currentActivity.push('pending-run');
    if (contracts.technicalRecoveryPresent) currentActivity.push('technical-recovery');
  }
  if (history.laterExecutionFacts.length) currentActivity.push('later-execution-fact');
  if (history.postTerminalHeartbeat) currentActivity.push('post-terminal-heartbeat');
  if (history.postTerminalAttempt) currentActivity.push('post-terminal-attempt');
  if (history.postTerminalSession) currentActivity.push('post-terminal-session');
  if (history.postTerminalPublication) currentActivity.push('post-terminal-publication');
  if (history.postTerminalAcceptance || board.acceptanceActivityPresent) currentActivity.push('post-terminal-acceptance');

  const allTasksTerminal = board.tasks.length > 0
    && board.tasks.every(record => record.finalStatus === 'done' || record.finalStatus === 'archived')
    && board.tasks.every(record => record.heartbeats.length === 0);
  const completeTerminal = board.finalStatus === 'completed'
    && history.terminalEvent?.kind === 'chain/completed'
    && allTasksTerminal
    && currentActivity.length === 0;
  if (completeTerminal) {
    return { class: 'complete-terminal-read-only', reason: 'legacy-complete-terminal', evidence: { incomplete, contradictory, currentActivity } };
  }
  return { class: 'abnormal-unfinished', reason: 'legacy-abnormal-unfinished', evidence: { incomplete, contradictory, currentActivity } };
}

function refuse(
  input: LegacyExecutionGateInput,
  reason: LegacyExecutionGateReason,
  chainId: string | null,
): LegacyExecutionGateDecision {
  return {
    action: 'refuse',
    reason,
    site: input.site,
    chainId,
    taskId: input.taskId ?? input.task?.id ?? null,
  };
}

/** Pure admission predicate shared by executable legacy entry points. */
export function evaluateLegacyExecutionGate(
  input: LegacyExecutionGateInput,
  snapshot: LegacyExecutionGateSnapshot = {},
): LegacyExecutionGateDecision {
  if (input.site === 'chain-create' && input.kind === 'create-chain') {
    return refuse(input, 'v2-admission-required', null);
  }

  if (input.chainId !== undefined && input.site !== 'chain-create') {
    const chain = input.chainId ? snapshot.chains?.get(input.chainId) : undefined;
    if (!chain) return refuse(input, 'v2-context-unresolved', input.chainId ?? null);
  }
  let targetChainId: string | null = input.chainId ?? null;
  if (input.site !== 'chain-create') {
    let taskId = input.taskId;
    let resolvedChainId = input.chainId ?? null;
    let resolvedTask: Task | undefined;
    if (taskId || input.task) {
      resolvedTask = taskId ? snapshot.tasks?.get(taskId) : undefined;
      if (input.task && !taskId) {
        for (const [id, candidate] of snapshot.tasks ?? []) {
          if (candidate === input.task || candidate.id === input.task.id) { resolvedTask = candidate; taskId = id; break; }
        }
      }
      if (!resolvedTask || !taskId || (input.task?.id && input.task.id !== taskId)
        || (input.task?.chainId && input.task.chainId !== resolvedTask.chainId)) {
        return refuse(input, 'v2-context-unresolved', null);
      }
      if (input.chainId && resolvedTask.chainId !== input.chainId) {
        return refuse(input, 'v2-context-unresolved', null);
      }
    }
    const chainId = input.chainId ?? resolvedTask?.chainId ?? null;
    targetChainId = chainId;
    const chain = chainId ? snapshot.chains?.get(chainId) : undefined;
    if (!chainId || !chain) return refuse(input, 'v2-context-unresolved', null);
  }

  const facts = targetChainId ? snapshot.classificationFacts.get(targetChainId) : undefined;
  if (!facts || !(snapshot.classificationFacts instanceof Map)
    || !trustedClassificationFactMaps.has(snapshot.classificationFacts)) {
    return refuse(input, 'v2-context-unresolved', null);
  }
  const resolvedClass = classifyLegacyChain(facts).class;
  if (resolvedClass !== 'old-v2-legal') {
    return refuse(input, 'legacy-execution-disabled', input.chainId ?? null);
  }
  if (input.site === 'planning-tdd-tool') {
    return refuse(input, 'legacy-surface-disabled', input.chainId ?? null);
  }
  return ADMIT;
}
