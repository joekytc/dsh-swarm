import { pendingRevision } from '../domain/block-recovery.js';
import { stableFailureCode } from '../domain/kanban-recovery.js';
import { observeToolResult } from '../tools/tool-failure-context.js';
/** setup 家族（agent-runner.ts 三拆之第二拆）：runTask 内 setup 闭包整体外迁为 createTaskSetup
 *  工厂——effort waterfall / approval+sandbox 种子 / preset mountOrRecompose / installRoleTools /
 *  installCleanFsTools / markRoleComposition / PT-DT 护栏 / P-W 护栏 / git 凭据注入，顺序即契约。
 *  闭包体与技术注释逐字随迁；V 会话（v-session.ts）的 setup 与 runner setup 差异是刻意行为，
 *  两版零交叉引用、零共享抽象，严禁互相吸收。
 *  角色组合标记身份符号（WeakMap+两函数+marker 类型）与 runner 版 SetupAgent 已迁至
 *  session-identity.ts（c11 共享类型家），本文件经 import 消费 markRoleComposition/SetupAgent。 */
import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { BoardState, Task } from '../domain/types.js';
import { deliveryAnchorForRepo } from '../domain/runtime-execution.js';
import { evaluateChecklistLifecycle } from '../services/checklist-lifecycle.js';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { applyRoleToolRestriction, buildCompletedRoleSessionGuard, buildDTWriteGuard, buildKbWriteGuard, buildPlanWriteGuard, buildReadOnlyWriteGuard, installRoleTools, isCompletedRoleReadTool, isRoleDialogueTool } from '../roles/toolsets.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { installCleanFsTools } from '../roles/clean-fs-tools.js';
import { mountOrRecompose, type PresetMountLike } from '../roles/preset-installer.js';
import { injectGitCredentials, resolveGitPatFromCtx } from './git-credentials.js';
import { assertCompletionToolVisible, markRoleComposition, setupAgentSessionId, type SetupAgent } from './session-identity.js';
import { resolveCaller, type ToolExecContext } from '../tools/tool-caller.js';
import { runtimeAttemptKey, runtimeTargetKey, type RuntimeActivationContext, type RuntimeIdentity } from '../domain/runtime-execution.js';
import { resolveDtReviewRepoRoots } from '../domain/dt-recheck.js';
import {
  bindRuntimeIdentity, bindRuntimeToolCall, clearRuntimeToolCall,
  runtimeIdentityForAgent, runtimeIdentityForToolCall,
} from '../services/runtime-identity-binding.js';
import { installRoleResumeCommand } from './role-resume-command.js';
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { runtimeToolCounterClass } from '../domain/runtime-budget.js';
import { toolArgsDigest } from '../tools/tool-call-guard.js';
import { renderRoleContractStatic } from './contract-context.js';
import type { RoleContractRole } from '../domain/role-contract.js';
import { applyAgentReasoningEffort, selectAgentModel } from './model-chain.js';

type ActivationReader = (messages: readonly unknown[]) => RuntimeActivationContext | null;
const activationByAgent = new WeakMap<object, { attemptKey: string; read: ActivationReader }>();

/** Live reuse keeps the scoped hook but must replace its per-attempt dispatch evidence. */
export function bindRuntimeActivation(agent: object, identity: RuntimeIdentity, read: ActivationReader): void {
  const bound = runtimeIdentityForAgent(agent);
  const attemptKey = runtimeAttemptKey(identity);
  if (!bound || runtimeAttemptKey(bound) !== attemptKey) {
    throw new Error('runtime dispatch context belongs to a different or quiesced attempt');
  }
  activationByAgent.set(agent, { attemptKey, read });
}

/** Static contract delivery status belongs to the exact agent incarnation. */
const staticFallbackByAgent = new WeakMap<object, { role: RoleContractRole | 'w'; text: string | undefined }>();

function staticContractRole(role: RoleContractRole | 'w'): RoleContractRole {
  // W2 and W3 render the same static rules; only the card facts differ.
  return role === 'w' ? 'w2' : role;
}

/** Registers stable rules in the agent scope; returns their text only on degradation. */
export async function installRoleContractSection(
  agent: object | undefined, role: RoleContractRole | 'w',
): Promise<string | undefined> {
  const contractRole = staticContractRole(role);
  const text = renderRoleContractStatic(contractRole);
  if (!text.trim()) return;
  const degrade = (detail: string) => {
    console.warn(`[prompt-layer-degraded] ${detail}; including static rules in task message role=${contractRole}`);
    return text;
  };
  try {
    // Agent.ctx is the Host's exact lifecycle-bound scope, including on live reuse.
    const agentCtx = (agent as Partial<Pick<Agent, 'ctx'>> | undefined)?.ctx;
    const systemPrompt = agentCtx?.get('systemPrompt');
    if (!systemPrompt) return degrade('systemPrompt service unavailable');
    const name = 'dsh-swarm:role-contract-static:' + contractRole;
    try {
      // The Host owns the effect in the calling agent scope. Keep literal {{...}} examples.
      systemPrompt.section({ name, order: systemPrompt.getSectionOrder('TEAM_POLICY'), text, interpolate: false });
    } catch (error) {
      // A same-scope duplicate is expected on recheck; verify its actual content below.
      if (!(error instanceof Error) || error.message !== `prompt section "${name}" is already registered in this scope`) {
        return degrade(`systemPrompt registration failed: ${String(error)}`);
      }
    }
    // Check the effective sections in this scope, not the global config. Omit
    // the Agent field: this preflight does not run the Host's turn-time agent upkeep.
    const assembly = await systemPrompt.assemble({ scope: agent });
    if (!assembly.sections.some(section => section.name === name && section.text === text && section.interpolate === false)) {
      return degrade('static section not effective in agent scope');
    }
  } catch (error) {
    return degrade(`systemPrompt lookup or scoped assembly failed: ${String(error)}`);
  }
}

/** Setup can be skipped for a live session; verify an untracked incarnation through its own context. */
export async function roleContractFallbackFor(agent: object, role: RoleContractRole | 'w'): Promise<string | undefined> {
  const status = staticFallbackByAgent.get(agent);
  if (status?.role === role) return status.text;
  const text = await installRoleContractSection(agent, role);
  staticFallbackByAgent.set(agent, { role, text });
  return text;
}

export async function completionContextDigest(
  digest: string, state: BoardState, task: Task, boundDir: string | undefined,
  args: Readonly<Record<string, unknown>> | undefined,
): Promise<string> {
  const chain = state.chains.get(task.chainId);
  const metadata = args?.['metadata'];
  if (!boundDir || task.assignee !== 'd' || task.mode !== 'execute' || task.status !== 'running'
    || chain?.executionContractVersion !== 2 || chain.checklistContractVersion !== 1
    || args?.['taskId'] !== task.id || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)
    || !('worktree_dir' in metadata) || metadata.worktree_dir !== boundDir) return digest;
  // Only a verified transition earns a distinct key. Edits within either
  // state retain its budget, and the receiver still runs every formal gate.
  try {
    const verdict = await evaluateChecklistLifecycle(task, {
      summary: String(args['summary'] ?? ''), metadata, completedAt: Date.now(),
    }, state, {
      resolveExecutionDir: () => boundDir,
      readText: async path => {
        if (await realpath(path) !== path || !(await stat(path)).isFile()) return null;
        return readFile(path, 'utf8');
      },
      readCommitDiff: () => null,
    });
    return verdict?.ok ? toolArgsDigest({ digest, checklistComplete: true }) : digest;
  } catch {
    // Missing or unreadable evidence cannot refresh the retry context.
    return digest;
  }
}

/** runTask 内 setup 闭包的工厂形态：闭包体逐字承自 agent-runner（技术注释一字不动），
 *  服务经 deps 注入（原 this.ctx/kanban/wiki/configProvider）、外捕变量经 scope 注入；
 *  guard 注册顺序 = 契约：PT/DT 或 P/W 护栏成功后才标记角色组合，git 凭据最后。 */
export function createTaskSetup(
  deps: { ctx: Context; kanban: KanbanService; wiki: WikiVaultClient; configProvider: ConfigProvider },
  scope: {
    task: Task; taskId: string; isDExecute: boolean; dRepo: string | null | undefined; sessionCwd: string;
    runtimeIdentity?: RuntimeIdentity;
    getRuntimeActivationContext?: (messages: readonly unknown[]) => RuntimeActivationContext | null;
    /** 本次创建/恢复所选定的模型候选（setup 阶段即须与宿主 selection 同步）。 */
    getModelSelection?: () => { provider: string; model: string; reasoningEffort?: string } | undefined;
  },
): (agentCtx: Context, agent?: SetupAgent) => Promise<void> {
  const { task, taskId, isDExecute, dRepo, sessionCwd } = scope;
  return async (agentCtx: Context, agent?: SetupAgent): Promise<void> => {
    // 思考等级通过 agent.model.select 在 step preparation 前写入：宿主在准备
    // step 时固定 provider/model/effort，agent/request 阶段改这些字段会被宿主拒绝。
    const scoped = agentCtx as unknown as {
      on(event: 'agent/pre-step', listener: (payload: {
        agent: Agent; turn: number; step: number; signal: AbortSignal; messages: readonly unknown[];
      }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>): unknown;
      on(event: 'tools/execute', listener: (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>): unknown;
      on(event: 'session/event', listener: (session: { id: string }, event: unknown) => Promise<void>): unknown;
    };
    if (agent) {
      const selection = scope.getModelSelection?.();
      if (selection?.provider && selection.model) {
        selectAgentModel(agent as object, selection);
      } else {
        const configuredEffort = deps.configProvider.getEffective().roles?.models?.[task.assignee]?.reasoningEffort ?? 'high';
        applyAgentReasoningEffort(agent as object, configuredEffort);
      }
    }
    // 角色 agent 等同委派子 agent：固定 approval=never（避免后台会话悬挂等审批）。
    // P/W/D = full access（跨目录读：P 读仓库/外部实证、W 读计划、D 执行）；
    // 但 P 挂 plan 写护栏、W 挂只读护栏（写边界由工具级强制，防"改动源码"，不靠 prompt 软约束）；
    // PT/DT/V → workspace-write（评审/编排最小权限，PT/DT 只读护栏由 ToolGuard 独立保证）。
    // approval/sandbox 种子事件经 AgentSetup 第二参的 agent 显式直写（0.2.0 起 ctx.agent 挂载已移除）。
    const session = agent?.session;
    if (scope.runtimeIdentity) {
      if (!agent) throw new Error('runtime setup requires the Host Agent for identity binding');
      bindRuntimeIdentity(agent as object, scope.runtimeIdentity);
      if (scope.getRuntimeActivationContext) bindRuntimeActivation(agent, scope.runtimeIdentity, scope.getRuntimeActivationContext);
    }
    session?.append?.('approval/policy', { policy: 'never', source: 'delegation' });
    const fullAccess = isDExecute || task.assignee === 'p' || task.assignee === 'w';
    session?.append?.('sandbox/mode', fullAccess ? { mode: 'danger-full-access', source: 'delegation' } : { mode: 'workspace-write', source: 'delegation' });
    if (scope.runtimeIdentity) {
      const setupAgent = agent as object;
      let activatedContext: { attemptKey: string; digest: string } | null = null;
      let pausedChat: { turn: number; interruptionId: string; attemptKey: string } | undefined;
      let blockedChat: { turn: number; taskId: string; attemptKey: string } | undefined;
      const runtimeCallIds = new Set<string>();
      const runtimeCallOutcomes = new Map<string, { signatureDigest: string; result: Promise<ToolExecutionResult> }>();
      // Live blocked-dialogue anti-flood bound. It intentionally does not
      // persist an attempt or claim the same semantics as an active attempt's
      // durable runtime tool budget; /resume still opens a fresh attempt.
      const dialogueToolCounts = new Map<string, number>();
      const resolveRuntimeIdentity = (candidate?: object): RuntimeIdentity => {
        const owner = candidate ?? setupAgent;
        const identity = runtimeIdentityForAgent(owner);
        if (!identity) throw new Error('runtime attempt identity binding is unavailable or quiesced');
        return identity;
      };
      const interruptToolProtocol = async (identity: RuntimeIdentity, callId: string, detail: string): Promise<void> => {
        await deps.kanban.interruptRuntime(identity, {
          id: randomUUID(), identity, target: identity.target,
          code: 'activity-unknown', category: 'session-protocol', source: 'tool', confidence: 'verified', detail,
          evidenceRefs: [`session:${identity.sessionId}:call:${callId}`],
        });
      };
      scoped.on('agent/pre-step', async (payload, next) => {
        const sessionId = payload.agent.session.header.id;
        if (sessionId !== scope.runtimeIdentity!.sessionId) throw new Error('runtime pre-step session identity mismatch');
        const identity = resolveRuntimeIdentity(payload.agent);
        if (sessionId !== identity.sessionId) throw new Error('runtime pre-step session identity mismatch');
        const state = deps.kanban.snapshotSync();
        const boundTask = state.tasks.get(taskId);
        if (boundTask?.chainId === task.chainId && (boundTask.status === 'done' || boundTask.status === 'archived')) {
          return next();
        }
        const attempt = state.runtime.attempts.get(runtimeAttemptKey(identity));
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
        const attemptKeyForChat = runtimeAttemptKey(identity);
        const userMessage = [...payload.messages].reverse().find(message => {
          if (!message || typeof message !== 'object') return false;
          const row = message as { source?: { kind?: unknown } };
          return row.source?.kind === 'user';
        });
        if (boundTask?.chainId === task.chainId && boundTask.status === 'blocked') {
          const blockedContinuation = blockedChat?.taskId === task.id
            && blockedChat.attemptKey === attemptKeyForChat && blockedChat.turn === payload.turn;
          const blockedFreshInput = !!userMessage && (!blockedChat || blockedChat.taskId !== task.id
            || blockedChat.attemptKey !== attemptKeyForChat || payload.turn > blockedChat.turn);
          if (blockedFreshInput || blockedContinuation) {
            // A blocked card can hold a dialogue-only turn for the user and the
            // D ask_user_question tool regardless of whether its previous
            // attempt is still reserved/active or already settled. It never
            // activates, reserves, or reopens any runtime attempt.
            blockedChat = { turn: payload.turn, taskId: task.id, attemptKey: attemptKeyForChat };
            return next();
          }
          (payload.agent as { cancel?: (cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }) => void }).cancel?.({
            kind: 'hook', reason: pendingRevision(state, boundTask)
              ? '请在本 D 卡查看 Ask Me 计划修订审批，/resume 仅重开弹窗。'
              : '本卡已阻塞，请查看看板或在本会话输入 /resume（可附描述）。',
          }, { keepInbox: false });
          throw new Error('[runtime:terminal-attempt] runtime task is blocked; only a fresh user dialogue turn is allowed');
        }
        if (attempt?.status === 'settled'
          || !current || current.roundId !== identity.roundId || current.attemptId !== identity.attemptId) {
          const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
          const interruptionId = current?.interruptionId ?? null;
          const taskStatus = boundTask?.status;
          const stop = interruptionId ? state.runtime.interruptions.get(interruptionId) : undefined;
          const matchingStop = stop?.identity && runtimeAttemptKey(stop.identity) === runtimeAttemptKey(identity)
            && boundTask?.chainId === task.chainId && taskStatus === 'interrupted';
          const freshInput = matchingStop && !!userMessage && (attempt?.turn == null || payload.turn > attempt.turn);
          // A user conversation can span multiple model steps, but never opens an execution attempt.
          if (matchingStop && interruptionId && (freshInput || (pausedChat?.turn === payload.turn
            && pausedChat.interruptionId === interruptionId && pausedChat.attemptKey === runtimeAttemptKey(identity)))) {
            pausedChat = { turn: payload.turn, interruptionId, attemptKey: runtimeAttemptKey(identity) };
            return next();
          }
          (payload.agent as { cancel?: (cause: { kind: 'hook'; reason: string }, options?: { keepInbox?: boolean }) => void }).cancel?.({
            kind: 'hook', reason: taskStatus === 'done' || taskStatus === 'archived'
              ? '本卡已完成，请查看完成回执或看板。'
              : taskStatus === 'interrupted' && interruptionId
                ? '本轮执行已结束；继续执行请在本会话输入 /resume。'
                : '本轮执行已结束，请查看看板上的任务状态。',
          }, { keepInbox: false });
          throw new Error('[runtime:terminal-attempt] runtime attempt is terminal; continue in this role card to open a new attempt');
        }
        pausedChat = undefined;
        blockedChat = undefined;
        const decision = await next();
        if (decision.kind !== 'enter') return decision;
        const attemptKey = runtimeAttemptKey(identity);
        const dispatch = activationByAgent.get(payload.agent);
        const currentIdentity = runtimeIdentityForAgent(payload.agent);
        const activation = dispatch?.attemptKey === attemptKey && currentIdentity
          && runtimeAttemptKey(currentIdentity) === attemptKey ? dispatch.read(payload.messages) : null;
        if (!activation) throw new Error('runtime pre-step context evidence is unavailable for the current attempt');
        await deps.kanban.activateRuntimeAttempt(
          identity, payload.turn, payload.step, payload.agent.session.seq, payload.signal, activation,
        );
        activatedContext = { attemptKey, digest: activation.taskFactsDigest };
        const activeState = deps.kanban.snapshotSync();
        const activeTask = activeState.tasks.get(taskId);
        if (activeTask?.assignee === 'd' && activeTask.mode === 'execute'
          && activeState.chains.get(activeTask.chainId)?.executionContractVersion === 2 && activeState.contracts) {
          const requests = [...activeState.contracts.revisionRequests.values()].filter(request =>
            request.chainId === activeTask.chainId && request.taskId === taskId
            && activeState.contracts!.recoveries.get(`revision:${request.candidate.id}`)?.step === 'ready');
          if (requests.length > 1) throw new Error('multiple approved revision activations are pending for this D task');
          if (requests.length === 1) {
            await deps.kanban.recordRevisionActivation({ candidateId: requests[0]!.candidate.id, outcome: 'activated' }, 'system');
          }
        }
        return decision;
      });
      scoped.on('tools/execute', async (execution, next) => {
        const executionAgent = execution.agent as object | undefined;
        const executionSessionId = execution.agent?.session.header.id;
        if (!executionAgent || executionSessionId !== scope.runtimeIdentity!.sessionId) {
          throw new Error('runtime tool execution identity mismatch');
        }
        const identity = resolveRuntimeIdentity(executionAgent);
        if (executionSessionId !== identity.sessionId) throw new Error('runtime tool execution identity mismatch');
        const completedState = deps.kanban.snapshotSync();
        const completedTask = completedState.tasks.get(taskId);
        const chatting = completedTask?.status === 'interrupted' && pausedChat
          && pausedChat.attemptKey === runtimeAttemptKey(identity)
          && pausedChat.interruptionId === completedState.runtime.currentByTarget.get(runtimeTargetKey(identity.target))?.interruptionId;
        const blockedDialogue = completedTask?.status === 'blocked' && blockedChat
          && blockedChat.taskId === completedTask.id
          && blockedChat.attemptKey === runtimeAttemptKey(identity);
        if (completedTask?.chainId === task.chainId
          && (chatting || blockedDialogue || completedTask.status === 'done' || completedTask.status === 'archived')) {
          if (!isCompletedRoleReadTool(execution.name) && !isRoleDialogueTool(execution.name) && !(blockedDialogue && execution.name === 'kanban_comment')) {
            if (blockedDialogue && pendingRevision(completedState, completedTask)) {
              throw new Error('请等待用户在本 D 卡的 Ask Me 审批计划修订。/resume 仅重开弹窗。');
            }
            throw new Error(chatting || blockedDialogue
              ? '任务已中断或阻塞，当前仅可查询和对话。请在本会话输入 /resume 恢复执行。'
              : '任务已完成，当前角色会话不能修改任务或执行写操作。');
          }
          if (blockedDialogue && (isRoleDialogueTool(execution.name) || execution.name === 'kanban_comment')) {
            const round = completedState.runtime.rounds.get(identity.roundId);
            const limit = round?.policySnapshot.maxCallsPerToolPerRound ?? 0;
            const countKey = `${identity.roundId}:${blockedChat!.turn}:${execution.name}`;
            const used = dialogueToolCounts.get(countKey) ?? 0;
            if (limit <= 0 || used >= limit) {
              throw new Error(`[runtime:tool-limit] runtime per-round tool budget exhausted: ${execution.name}`);
            }
            dialogueToolCounts.set(countKey, used + 1);
          }
          const denial = buildCompletedRoleSessionGuard(deps.kanban)({ name: execution.name, arguments: execution.arguments, agent: executionAgent });
          if (denial) throw new Error(denial);
          return next();
        }
        const callId = String(execution.callId);
        const callKey = `${runtimeAttemptKey(identity)}:${callId}`;
        const signatureDigest = toolArgsDigest(execution.arguments);
        const priorCallIdentity = runtimeIdentityForToolCall(executionAgent, callId);
        if (priorCallIdentity && runtimeAttemptKey(priorCallIdentity) !== runtimeAttemptKey(identity)) {
          const detail = 'runtime callId is still bound to a different attempt';
          await interruptToolProtocol(identity, callId, detail);
          throw new Error(detail);
        }
        const existing = runtimeCallOutcomes.get(callKey);
        if (existing) {
          if (existing.signatureDigest !== signatureDigest) {
            const detail = 'runtime duplicate callId has conflicting arguments';
            await interruptToolProtocol(identity, callId, detail);
            throw new Error(detail);
          }
          return existing.result;
        }
        const pending = (async () => {
          if (execution.signal.aborted) throw new Error('runtime tool execution cancelled before accounting');
          if (activatedContext?.attemptKey !== runtimeAttemptKey(identity)) throw new Error('runtime tool context digest is unavailable');
          const toolArguments = execution.arguments as Readonly<Record<string, unknown>> | undefined;
          const dryRun = execution.name === 'kanban_complete' && toolArguments?.['dryRun'] === true;
          const contextDigest = execution.name === 'kanban_complete' && !dryRun && isDExecute && dRepo && completedTask
            ? await completionContextDigest(activatedContext.digest, completedState, completedTask,
              deliveryAnchorForRepo(completedState.runtime, taskId, dRepo)?.worktreeDir, toolArguments)
            : activatedContext.digest;
          execution.signal.throwIfAborted();
          const admission = await deps.kanban.recordRuntimeToolUse(identity, {
            callId,
            tool: execution.name,
            signatureDigest,
            contextDigest,
            counterClass: runtimeToolCounterClass(execution.name, toolArguments),
            ...(dryRun ? { dryRun: true } : {}),
          });
          if (!admission.allowed) {
            if (admission.code === 'duplicate-call') await interruptToolProtocol(identity, callId, admission.detail);
            // A settled attempt can never admit another call, so every retry is
            // guaranteed to fail. Cancel the turn instead of returning a
            // retryable-looking tool error: the model otherwise re-reads the
            // same rejection as "try again" (2026-11-26 P card: 68 identical
            // retries across two turns, zero progress).
            if (admission.code === 'stale-attempt') {
              (executionAgent as { cancel?(cause: unknown): void }).cancel?.({
                kind: 'hook', reason: 'runtime attempt settled; no further tool calls can be admitted',
              });
            }
            throw new Error(`[runtime:${admission.code}] ${admission.detail}`);
          }
          bindRuntimeToolCall(executionAgent, callId, identity);
          runtimeCallIds.add(callId);
          try {
            const { result, code } = await observeToolResult(execution.name, callId, next);
            await deps.kanban.recordRuntimeToolResult(identity, callId, 'dispatch',
              result.isError ? 'failure' : 'success', code, [`session:${identity.sessionId}:call:${callId}:dispatch`]);
            return result;
          } catch (error) {
            await deps.kanban.recordRuntimeToolResult(identity, callId, 'dispatch', 'failure',
              stableFailureCode(error),
              [`session:${identity.sessionId}:call:${callId}:dispatch`]);
            throw error;
          }
        })();
        runtimeCallOutcomes.set(callKey, { signatureDigest, result: pending });
        while (runtimeCallOutcomes.size > 256) runtimeCallOutcomes.delete(runtimeCallOutcomes.keys().next().value as string);
        return pending;
      });
      scoped.on('session/event', async (session, event) => {
        if (session.id !== scope.runtimeIdentity!.sessionId || !event || typeof event !== 'object') return;
        const row = event as { type?: unknown; seq?: unknown; data?: { message?: { toolCallId?: unknown; isError?: unknown }; error?: { code?: unknown } } };
        if (row.type !== 'tool/result' || !row.data || typeof row.data.message?.toolCallId !== 'string') return;
        const callId = row.data.message.toolCallId;
        if (!runtimeCallIds.has(callId)) return;
        const identity = runtimeIdentityForToolCall(setupAgent, callId);
        if (!identity) {
          console.error('[dsh-swarm][runtime-tool-result] missing admitted identity callId=' + callId);
          return;
        }
        const failed = row.data.message.isError === true || row.data.error !== undefined;
        const stable = failed ? stableFailureCode(row.data.error) : null;
        try {
          await deps.kanban.recordRuntimeToolResult(identity, callId, 'final',
            failed ? 'failure' : 'success', stable,
            [typeof row.seq === 'number' ? `session:${session.id}:seq:${row.seq}` : `session:${session.id}:call:${callId}:final`]);
          runtimeCallIds.delete(callId);
          clearRuntimeToolCall(setupAgent, callId, identity);
        } catch (error) {
          // Keep the call-to-attempt binding so a replayed Host result can be recorded against its original owner.
          console.error('[dsh-swarm][runtime-tool-result] persistence failed callId=' + callId + ': ' + String(error));
        }
      });
    }
    // 执行角色（P/W/D）先挂载裁剪 preset（kanban-p/w/d），把 shell/approval 等服务注入 agent scope；
    // 不再整包继承官方 code preset：bash/fs/fs-search 由裁剪组合装配，run_code/jobs/skill/
    // plan-mode/compaction/delegation/web/todo 按角色裁剪（组合文件随包分发 + 运行时安装到
    // $DSH_HOME/.agent-presets/，见 preset-installer.ts）。否则官方 apply 会抛
    // "cannot get property shell without inject"。
    if (task.assignee === 'p' || task.assignee === 'w' || task.assignee === 'd' || task.assignee === 'pt' || task.assignee === 'dt') {
      const presets = (agentCtx as unknown as { get(n: string): unknown }).get('agentPresets') as
        | { mount(ctx: Context, id?: string): Promise<unknown> }
        | undefined;
      if (!presets) throw new Error('role preset registry unavailable: ' + task.assignee);
      {
        const presetId = 'kanban-' + task.assignee;
          // mountOrRecompose（2026-09-21）：blocked/unblock 多轮唤醒 resume 同一 session 时，
          // 二次 mount 会撞宿主 dsh-scope 一次性绑定（already bound to a parent）——收敛为
          // 已绑走 recompose 官方重链；其余挂载错误阻止角色启动。
        await mountOrRecompose(presets as unknown as PresetMountLike, agentCtx, presetId);
        console.error('[dsh-swarm][debug] preset mounted ' + presetId + ' role=' + task.assignee + ' task=' + taskId);
      }
    }
    await installRoleTools(agentCtx, task.assignee, {
      kanban: deps.kanban,
      wiki: deps.wiki,
      taskId: task.id,
      kbMode: deps.configProvider.mode,
      getPagePrefix: () => deps.configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/',
      runtimeIdentity: scope.runtimeIdentity,
    });
    const kanbanProvider = deps.ctx.get('kanban') as {
      installContractToolsForAgent?: (
        role: typeof task.assignee,
        agentCtx: Context,
        taskId: string,
        getCaller: (exec?: ToolExecContext) => { actor: typeof task.assignee; boundTaskId: string },
      ) => void;
      contractPublicationService?: () => unknown;
    } | undefined;
    kanbanProvider?.installContractToolsForAgent?.(
      task.assignee,
      agentCtx,
      task.id,
      exec => {
        const resolved = resolveCaller(exec!, task.id, agentCtx);
        return { actor: resolved.actor as typeof task.assignee, boundTaskId: task.id };
      },
    );
    // P0-1：preset 与自有工具就位后、首轮请求前裁剪继承工具面（自有层不受 restrict 影响）。
    const restriction = applyRoleToolRestriction(agentCtx, task.assignee, { warn: (message) => console.warn('[dsh-swarm] ' + message) });
    console.error('[dsh-swarm][debug] role tool restriction role=' + task.assignee + ' mode=' + restriction.mode + ' names=' + restriction.names.length);
    // V is the orchestration role and has no completion tool in its V2 surface; only
    // roles whose contract ends in kanban_complete must pass the visibility gate.
    if (task.assignee !== 'v') {
      assertCompletionToolVisible(agentCtx, agent, {
        role: task.assignee,
        taskId: task.id,
        sessionId: setupAgentSessionId(agent),
      });
    }
    // A task-scoped lifecycle guard survives dsh-swarm plugin HMR with the agent scope;
    // the global copy remains necessary for standalone sessions and subagent execution paths.
    const taskTools = (agentCtx as { tools?: { guard?: (guard: (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined) => unknown } }).tools;
    if (!taskTools || typeof taskTools.guard !== 'function') throw new Error('required role ToolGuard unavailable for task lifecycle: ' + task.assignee);
    const lifecycleGuard = buildCompletedRoleSessionGuard(deps.kanban, {
      kbMode: deps.configProvider.mode,
      pagePrefix: () => deps.configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/',
      trustedPublication: typeof kanbanProvider?.contractPublicationService === 'function',
    });
    if (typeof taskTools.guard(lifecycleGuard) !== 'function') throw new Error('required role ToolGuard registration failed for task lifecycle: ' + task.assignee);
    // danger-full-access 会话（P、D(execute)）write/edit/bash 菜单去毒
    // （agent scope shadow 注册干净版盖住宿主带毒版本 + execute 剥参转发，详见 src/roles/clean-fs-tools.ts）。
    // 挂载点选在 setup 内、preset.mount 之后：shadow 需经 get(name, agent) 取 preset standing
    // 祖先层里的宿主原定义（kanban-p/d 的 fs/bash 由 preset 提供），且必须在会话开始前完成注册。
    // 仅 P 与 D(execute)：两者是 danger-full-access 天花板，escalation 参数无更宽可升（必被拒）；
    // PT/DT 是 workspace-write（sandbox_permissions 扩权到天花板是合法功能，剥了破坏官方能力）；
    // W 虽 fullAccess 但只读护栏全拒 write，shadow 无意义（最小挂载面，V 无执行工具不涉及）。
    if (task.assignee === 'p' || isDExecute) {
      installCleanFsTools(agentCtx, agent);
    }
    // 组合标记——角色工具面成功组合后，把 { role, taskId } 记到进程内 WeakMap（键=Agent 实例）。
    // AgentSetup 第二参收到的 Agent 与发布后 agents.get(id) 返回的是同一实例，故此处键入的实例
    // 即 resumeOrReuse 里 agents.get 命中的实例（live 复用走标记匹配，能力无损）。
    // 只读评审角色（PT/DT）注册 ToolGuard：拦截 tracked source 写入 / git mutation / 含写标记 bash。
    // 以 dsh-tools 类型为准：tools.guard(execution => reason|undefined)，execution.name/arguments 为实际字段。
    if (task.assignee === 'pt' || task.assignee === 'dt') {
      const repoRoot = task.assignee === 'dt'
        ? resolveDtReviewRepoRoots(deps.kanban.snapshotSync(), task, dRepo ?? sessionCwd)
        : dRepo ?? sessionCwd; // PT 以会话工作区为只读边界；DT 保护父 D 的全部仓锚点
      const toolsSvc = (agentCtx as { tools?: { guard?: (g: (e: unknown) => string | undefined) => unknown; restrict?: (filter: { deny: string[] }) => unknown; get?: (name: string) => unknown } }).tools;
      if (!toolsSvc || typeof toolsSvc.guard !== 'function' || typeof toolsSvc.restrict !== 'function' || typeof toolsSvc.get !== 'function') {
        throw new Error('required reviewer ToolGuard/ToolRestriction unavailable: ' + task.assignee);
      }
      const inheritedWrites = task.assignee === 'dt' && deps.configProvider.mode === 'local'
        ? [] // Local DT review pages use filesystem writes inside the KB root, checked by buildKbWriteGuard.
        : ['write', 'edit'].filter((name) => toolsSvc.get!(name) !== undefined);
      if (inheritedWrites.length > 0 && typeof toolsSvc.restrict({ deny: inheritedWrites }) !== 'function') {
        throw new Error('required reviewer ToolRestriction registration failed: ' + task.assignee);
      }
      // DT 额外叠加 wiki review namespace 收窄（projects/<repoSlug>/<chain>/review/）；
      // local KB 模式：DT 改用 KB 写护栏（唯一可写区域=本地库根，评审页经 fs 写库根），
      // remote 模式仍用 DT 收窄护栏（库根外全只读 + review namespace）。
      const kbMode = deps.configProvider.mode;
      const guardFn = task.assignee === 'dt'
        ? (kbMode === 'local'
          ? buildKbWriteGuard(ensureLocalKbRoot(), { writeScope: 'repo-code', protectedRoots: typeof repoRoot === 'string' ? [repoRoot] : repoRoot })
          : buildDTWriteGuard(repoRoot, task.chainId, () => deps.configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/'))
        : buildReadOnlyWriteGuard(repoRoot);
      if (typeof toolsSvc.guard((e: unknown) => guardFn(e as { name?: string; arguments?: unknown })) !== 'function') {
        throw new Error('required reviewer ToolGuard registration failed: ' + task.assignee);
      }
    }
    // P/W 挂写护栏（wsRoot = 链 workspaceDir = sessionCwd，同 PT/DT 解析方式）。
    // P = plan 写护栏（openspec/changes/** 内可写，禁改源码）；W = 只读护栏（交付=读计划→wiki API，
    // fs 零写——全名拦截，repo 外/workspace 内任意路径 fs 写一律拒，不再依赖 repoRoot 边界）。
    // 挂载方式同 PT/DT：tools.guard 是注册方法（dsh-tools 类型），execution 以 { name, arguments } 传入。
    if (task.assignee === 'p' || task.assignee === 'w') {
      const toolsSvc = (agentCtx as { tools?: { guard?: (g: (e: unknown) => string | undefined) => unknown } }).tools;
      if (!toolsSvc || typeof toolsSvc.guard !== 'function') throw new Error('required role ToolGuard unavailable: ' + task.assignee);
      // local KB 模式：W 改用 KB 写护栏（唯一可写区域=本地库根，交付页经 write 写库根），
      // remote 模式 W 仍只读护栏（fs 零写）；P 恒为 plan 写护栏（与 KB 模式无关）。
      const kbMode = deps.configProvider.mode;
      const guardFn = task.assignee === 'p'
        ? buildPlanWriteGuard(sessionCwd)
        : (kbMode === 'local' && task.assignee === 'w'
          && (typeof (deps.kanban as { snapshotSync?: unknown }).snapshotSync !== 'function'
            || deps.kanban.snapshotSync().chains.get(task.chainId)?.executionContractVersion !== 2))
          ? buildKbWriteGuard(ensureLocalKbRoot())
          : buildReadOnlyWriteGuard(sessionCwd);
      if (typeof toolsSvc.guard((e: unknown) => guardFn(e as { name?: string; arguments?: unknown })) !== 'function') {
        throw new Error('required role ToolGuard registration failed: ' + task.assignee);
      }
    }
    if (agent) markRoleComposition(agent, { role: task.assignee, taskId: task.id });
    if (agent) {
      installRoleResumeCommand({ agentCtx, agent, taskId: task.id, kanban: deps.kanban, ctx: deps.ctx });
    }
    // Register after the preset mount, which can supply prompt sections for this scope.
    if (agent) await roleContractFallbackFor(agent, task.assignee);
    // D(execute) 注入 git 凭据（repo-local http extraheader，GitLab glpat-* 用 oauth2 basic）。
    // 由插件进程（不受 D 会话沙箱限制）写入 <repo>/.git/config；PAT 经 DSH 凭据服务/env 解析；
    // 注入失败仅告警（用户自带凭据/SSH 的仓库不受影响），未配置 PAT 不注入。
    if (isDExecute && dRepo) {
      const pat = await resolveGitPatFromCtx(deps.ctx, process.env);
      if (pat) {
        const cred = injectGitCredentials(dRepo, pat);
        if (cred.ok) console.error('[dsh-swarm][debug] git credential injected task=' + taskId + ' targets=' + cred.detail);
        else console.error('[dsh-swarm][debug] git credential inject skipped task=' + taskId + ' repo=' + dRepo + ': ' + cred.detail);
      }
    }
  };
}
