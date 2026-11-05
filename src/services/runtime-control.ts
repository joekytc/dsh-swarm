import { isAbsolute } from 'node:path';
import { KanbanService } from '../domain/kanban-service.js';
import type { BoardState } from '../domain/types.js';
import { matchesOcrBlockBinding, recheckOcrBlock } from './ocr-block-recheck.js';
import type {
  ContinueRuntimeInput, ContinueRuntimeResult, RuntimeBlockedDispositionControl, RuntimeBlockedDispositionInput,
  RuntimeBlockedDispositionQuiescence, RuntimeBlockedDispositionResult, RuntimeControlReceipt, RuntimeIdentity,
} from '../domain/runtime-execution.js';
import {
  runtimeBlockedDispositionActionDigest, runtimeTargetKey, validateRuntimeIdentity, validateRuntimeTarget,
} from '../domain/runtime-execution.js';
import type { RuntimeQuiescenceHost } from './runtime-host-quiescence.js';
import { quiesceRuntimeAgent } from './runtime-host-quiescence.js';
import type { RuntimeUserInputProof } from './runtime-user-input.js';

const VERIFIED_RUNTIME_CONTROL = Symbol('verified-runtime-control');
type VerifiedRuntimeControl = RuntimeControlReceipt & {
  readonly [VERIFIED_RUNTIME_CONTROL]: true;
};
const VERIFIED_BLOCKED_DISPOSITION = Symbol('verified-blocked-disposition');
type VerifiedBlockedDisposition = RuntimeBlockedDispositionControl & {
  readonly [VERIFIED_BLOCKED_DISPOSITION]: true;
};

const verifiedControls = new WeakSet<object>();
const verifiedBlockedDispositions = new WeakSet<object>();
const services = new WeakMap<KanbanService, RuntimeControlService>();

function isVerifiedRuntimeControl(receipt: RuntimeControlReceipt): boolean {
  return typeof receipt === 'object' && receipt !== null && verifiedControls.has(receipt);
}

function isVerifiedBlockedDispositionControl(control: RuntimeBlockedDispositionControl, state?: BoardState): boolean {
  if (typeof control !== 'object' || control === null || !verifiedBlockedDispositions.has(control)) return false;
  return !state || (!!control.condition && matchesOcrBlockBinding(state, control.condition.binding));
}

/** Server-owned control entry points. Authority objects never cross a tool schema or HTTP body. */
export class RuntimeControlService {
  private readonly kanban: KanbanService;

  constructor(kanban: KanbanService) {
    this.kanban = kanban;
    kanban.setRuntimeControlVerifier(isVerifiedRuntimeControl);
    kanban.setRuntimeBlockedDispositionVerifier(isVerifiedBlockedDispositionControl);
  }

  async continueFromBoard(input: ContinueRuntimeInput): Promise<ContinueRuntimeResult> {
    if (typeof input.requestId !== 'string' || !input.requestId.trim()
      || typeof input.expectedInterruptionId !== 'string' || !input.expectedInterruptionId.trim()) {
      return { ok: false, code: 'ambiguous-target', detail: 'requestId and expectedInterruptionId are required' };
    }
    let target: ReturnType<typeof validateRuntimeTarget>;
    try {
      target = validateRuntimeTarget(input.target);
    } catch (error) {
      return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
    }
    if (input.continuationNote !== undefined && typeof input.continuationNote !== 'string') {
      return { ok: false, code: 'ambiguous-target', detail: 'continuationNote must be text' };
    }
    const chain = this.kanban.snapshotSync().chains.get(target.chainId);
    if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
    return this.continueWithAuthority(input, Object.freeze({
      controlId: 'board:' + input.requestId,
      origin: 'board' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: chain.ownerSessionId,
      messageId: input.requestId,
      target: input.target,
      expectedInterruptionId: input.expectedInterruptionId,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, input.expectedInterruptionId),
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl);
  }

  async continueFromMainUser(proof: RuntimeUserInputProof): Promise<ContinueRuntimeResult> {
    const target = proof?.target;
    if (!proof || proof.toolName !== 'kanban_continue' || !proof.sessionId || !proof.rpcId
      || !proof.messageId || !proof.callId || !proof.expectedInterruptionId) {
      return { ok: false, code: 'permission-denied', detail: 'current user RPC and tool-call evidence are required' };
    }
    try { validateRuntimeTarget(target); }
    catch (error) {
      return { ok: false, code: 'ambiguous-target', detail: String(error instanceof Error ? error.message : error) };
    }
    const chain = this.kanban.snapshotSync().chains.get(target.chainId);
    if (!chain) return { ok: false, code: 'unavailable', detail: 'runtime target chain is unavailable' };
    if (chain.ownerSessionId !== proof.sessionId) {
      return { ok: false, code: 'permission-denied', detail: 'the current top-level session does not own this chain' };
    }
    const input: ContinueRuntimeInput = {
      requestId: proof.rpcId,
      target,
      expectedInterruptionId: proof.expectedInterruptionId,
      ...(proof.continuationNote === undefined ? {} : { continuationNote: proof.continuationNote }),
    };
    return this.continueWithAuthority(input, Object.freeze({
      controlId: `main-user:${proof.rpcId}:${proof.callId}`,
      origin: 'main-user' as const,
      action: 'continue-runtime' as const,
      ownerSessionId: proof.sessionId,
      messageId: proof.messageId,
      rpcId: proof.rpcId,
      target,
      expectedInterruptionId: proof.expectedInterruptionId,
      qualityScope: this.kanban.runtimeQualityScopeForInterruption(target, proof.expectedInterruptionId),
      [VERIFIED_RUNTIME_CONTROL]: true as const,
    }) satisfies VerifiedRuntimeControl);
  }

  async applyBlockedDispositionFromBoard(
    input: RuntimeBlockedDispositionInput,
    peerIdInput: string,
    host: RuntimeQuiescenceHost,
  ): Promise<RuntimeBlockedDispositionResult> {
    const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
    const taskId = typeof input?.taskId === 'string' ? input.taskId.trim() : '';
    const expectedBlockEpochId = typeof input?.expectedBlockEpochId === 'string' ? input.expectedBlockEpochId.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    const peerId = typeof peerIdInput === 'string' ? peerIdInput.trim() : '';
    if (!requestId || !taskId || !expectedBlockEpochId || !reason || !peerId) {
      return { ok: false, code: 'ambiguous-target', detail: 'requestId, taskId, block epoch, peer and reason are required' };
    }
    if (input.disposition !== 'continue') {
      return { ok: false, code: 'condition-unverified', detail: `the ${input.disposition} disposition is not connected to its required condition proof` };
    }

    const state = this.kanban.snapshotSync();
    const task = state.tasks.get(taskId);
    const chain = task ? state.chains.get(task.chainId) : undefined;
    const adopted = task ? state.runtime.adoptedChains.get(task.chainId) : undefined;
    if (!task || !chain || adopted?.blockedDispositionVersion !== 1) {
      return { ok: false, code: 'unavailable', detail: 'task is not a target under the new V2 disposition protocol' };
    }
    const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
    const actionDigest = runtimeBlockedDispositionActionDigest({
      requestId, target, blockEpochId: expectedBlockEpochId, disposition: input.disposition, reason, peerId,
    });
    const priorEvent = state.events.find(event => event.kind === 'task/unblocked'
      && typeof event.payload['runtimeDisposition'] === 'object' && event.payload['runtimeDisposition'] !== null
      && (event.payload['runtimeDisposition'] as Record<string, unknown>)['requestId'] === requestId);
    if (priorEvent && typeof priorEvent.payload['runtimeDisposition'] === 'object' && priorEvent.payload['runtimeDisposition'] !== null) {
      const prior = priorEvent.payload['runtimeDisposition'] as Record<string, unknown>;
      if (prior['actionDigest'] !== actionDigest || prior['blockEpochId'] !== expectedBlockEpochId) {
        return { ok: false, code: 'permission-denied', detail: 'requestId is already bound to a different blocked disposition' };
      }
      return { ok: true, roundId: String(prior['roundId']), disposition: 'continue' };
    }
    if (task.status !== 'blocked') return { ok: false, code: 'stale-block', detail: 'task is no longer blocked' };
    const blockEvent = [...state.events].reverse().find(event => event.taskId === taskId && event.kind === 'task/blocked');
    const blockEpoch = blockEvent && typeof blockEvent.payload['blockEpoch'] === 'object' && blockEvent.payload['blockEpoch'] !== null
      ? blockEvent.payload['blockEpoch'] as Record<string, unknown> : undefined;
    if (!blockEvent || !blockEpoch || blockEpoch['id'] !== expectedBlockEpochId) {
      return { ok: false, code: 'stale-block', detail: 'the blocked task has a different current epoch' };
    }
    // Re-run only the specific preflight that caused this block. A successful
    // version probe is not evidence that a future OCR review will succeed.
    const recheck = await recheckOcrBlock({ readAllSync: () => this.kanban.snapshotSync().events }, taskId);
    if (!recheck.ok || !recheck.probe.binPath || !isAbsolute(recheck.probe.binPath) || !recheck.probe.version.trim()) {
      return { ok: false, code: 'condition-unverified', detail: 'the current blocker has no verified resolution proof' };
    }
    const condition = {
      kind: 'ocr-preflight-available' as const, binding: recheck.binding,
      version: recheck.probe.version, binPath: recheck.probe.binPath, checkedAt: Date.now(),
    };
    const previousIdentity = blockEpoch['identity'] === null ? null : validateRuntimeIdentity(blockEpoch['identity']);
    let quiescence: RuntimeBlockedDispositionQuiescence;
    if (previousIdentity) {
      try {
        const evidence = await quiesceRuntimeAgent(previousIdentity.sessionId, host, {
          reason: `V2 blocked task ${taskId} continue request ${requestId}`,
          identity: previousIdentity,
        });
        quiescence = { kind: 'host-agent', evidence };
      } catch (error) {
        return { ok: false, code: 'activity-unknown', detail: String(error instanceof Error ? error.message : error) };
      }
    } else {
      const targetKey = runtimeTargetKey(target);
      const attempts = [...state.runtime.attempts.values()].filter(attempt => runtimeTargetKey(attempt.identity.target) === targetKey);
      const launches = [...state.runtime.launches.values()].filter(launch => runtimeTargetKey(launch.identity.target) === targetKey);
      let hostAgent: unknown;
      try { hostAgent = host.agents.get(task.sessionId); }
      catch { return { ok: false, code: 'activity-unknown', detail: 'Host Agent inventory is unavailable' }; }
      if (attempts.length > 0 || launches.length > 0
        || state.events.some(event => event.taskId === taskId && event.kind === 'task/session-created') || hostAgent) {
        return { ok: false, code: 'activity-unknown', detail: 'absence of a current identity does not prove that this task never had Host activity' };
      }
      quiescence = { kind: 'never-launched', sessionId: task.sessionId, attemptCount: 0, launchCount: 0 };
    }

    const control = Object.freeze({
      requestId, taskId, expectedBlockEpochId, disposition: input.disposition, reason,
      target, blockEpochId: expectedBlockEpochId, previousIdentity,
      ownerSessionId: chain.ownerSessionId, peerId, condition,
      controlRef: `blocked-disposition:${requestId}`, actionDigest, quiescence,
      [VERIFIED_BLOCKED_DISPOSITION]: true as const,
    }) satisfies VerifiedBlockedDisposition;
    verifiedBlockedDispositions.add(control);
    return this.kanban.applyBlockedDisposition({
      requestId, taskId, expectedBlockEpochId, disposition: input.disposition, reason,
    }, control);
  }

  private continueWithAuthority(input: ContinueRuntimeInput, authority: VerifiedRuntimeControl): Promise<ContinueRuntimeResult> {
    verifiedControls.add(authority);
    return this.kanban.continueRuntime({
      requestId: input.requestId,
      target: input.target,
      expectedInterruptionId: input.expectedInterruptionId,
      ...(input.continuationNote === undefined ? {} : { continuationNote: input.continuationNote }),
    }, authority);
  }
}

/** One control adapter per KanbanService keeps the private authority registry stable across routes. */
export function runtimeControlFor(kanban: KanbanService): RuntimeControlService {
  const existing = services.get(kanban);
  if (existing) return existing;
  const service = new RuntimeControlService(kanban);
  services.set(kanban, service);
  return service;
}
