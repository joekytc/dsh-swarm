import type { Context } from '@deepseek-ai/cordis';
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools';
import { randomUUID } from 'node:crypto';
import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState } from '../domain/types.js';
import { canonicalDigest } from '../domain/execution-contract.js';
import {
  runtimeTargetKey,
  type RuntimeActivationContext,
  type RuntimeIdentity,
  type RuntimePhase,
  type RuntimeTargetOrchestration,
} from '../domain/runtime-execution.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { installRoleTools } from '../roles/toolsets.js';
import { mountOrRecompose } from '../roles/preset-installer.js';
import { buildModelCandidates, spawnWithCandidates, type AgentModelOptions } from './model-candidates.js';
import { filterCandidatesByCatalog, type LlmRuntimeLike } from '../services/llm-catalog.js';
import { registerModelChain } from './model-chain.js';
import { markSessionComposition, getSessionComposition } from './session-identity.js';
import { attachSessionToWorkspace, resolveOrCreateWorkspace } from './workspace-attach.js';
import type { ChainOrchestration } from './phase-model.js';

export interface AgentLike {
  /** 宿主 UserMessage 要求 identified（id 必填）：缺 id 的消息会被 v4 会话校验拒读。 */
  followup(msg: Omit<UserMessage, 'id'> & { id: string }): void;
  whenIdle(): Promise<void>;
  /** 宿主形态容忍：dsh 0.1.2-rc.1 下 Session.events 已移除（DSH-0.1.2-A4-03）→
   *  经 seq/snapshotEvents 读取；events 声明仅为兼容旧宿主/测试。 */
  session?: {
    header?: { id?: string };
    seq?: number;
    snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): Array<Record<string, unknown>>;
    events?: Array<Record<string, unknown>>;
  } | undefined;
}

/** AgentSetup 第二参：宿主显式传入的未发布 Agent 实例（结构同 agent-runner.ts 的 SetupAgent）。
 *  DSH 0.2.0 起 AgentSetup 为双参签名 (agentCtx, agent)，ctx.agent 便捷挂载已移除。 */
interface SetupAgent {
  session?: { header?: { id?: string }; append?(type: string, data: unknown): void } | undefined;
}

/** V 会话注入加固：V 会话身份标记——setup 完整成功（kanban-v preset mount + 角色工具面）后
 *  写入，live 复用前校验。与 agent-runner.ts roleCompositions 同款机制（进程内 WeakMap 按 incarnation
 *  键控：GUI 重开同名会话/宿主自建 incarnation 查不到标记 → 拒绝盲复用；实例回收标记随 GC 消失）。 */
const V_SESSION_PRESET_ID = 'kanban-v';
const BLOCK_REVIEW_PREFIX = '[blocked-review]';
const reviewReadTools = new Set(['kanban_show', 'kanban_chain', 'kanban_list', 'spec_card_view']);

type BlockedReviewDispatch = {
  messageId: string;
  blockEpochs: ReadonlyMap<string, number>;
  turn?: number;
};
const blockedReviewByAgent = new WeakMap<object, BlockedReviewDispatch>();

export function blockReviewState(state: BoardState, taskId: string) {
  const blockSeq = state.events.findLast(event => event.taskId === taskId && event.kind === 'task/blocked')?.seq ?? -1;
  const reviewed = state.events.some(event => event.taskId === taskId && event.kind === 'task/commented'
    && event.seq > blockSeq && String(event.payload['body'] ?? '').startsWith(BLOCK_REVIEW_PREFIX));
  return { blockSeq, reviewed };
}

export async function runVBlockedReview(
  agent: AgentLike,
  message: Parameters<AgentLike['followup']>[0],
  blockEpochs: ReadonlyMap<string, number>,
): Promise<void> {
  blockedReviewByAgent.set(agent, { messageId: message.id, blockEpochs });
  try {
    agent.followup(message);
    await agent.whenIdle();
  } finally {
    blockedReviewByAgent.delete(agent);
  }
}

/** 宿主形态防御：dsh 0.1.2-rc.1 移除 Session.events（DSH-0.1.2-A4-03）→ 优先 snapshotEvents()；
 *  旧宿主/测试回退 events；两者皆无 = 缺事件=零产出语义（stall 计数），不崩。 */
export function sessionEventsOf(agent: AgentLike): Array<Record<string, unknown>> {
  return agent.session?.snapshotEvents?.() ?? agent.session?.events ?? [];
}

/** 归组：链的 workspaceDir（发起 /plan: 的主 agent 工作空间）；缺失返回 null（调用方询问/报错，不落 kanban 存储）。 */
export async function chainWorkspace(kanban: KanbanService, chainId: string): Promise<string | null> {
  const state = await kanban.snapshot();
  return state.chains.get(chainId)?.workspaceDir ?? null;
}

export async function getVAgent(
  deps: {
    ctx: Context;
    kanban: KanbanService;
    agents: { create(o: unknown): Promise<{ agent: AgentLike }>; resume(o: unknown): Promise<{ agent: AgentLike }> };
    configProvider: ConfigProvider;
    defaultModel: AgentModelOptions | undefined;
    wiki: WikiVaultClient;
    /** Persist the host-issued V session identity before the first followup. */
    onSessionId?: (sessionId: string | null) => void;
  },
  orch: ChainOrchestration,
): Promise<AgentLike> {
  // resume 与 create 都传 setup——恢复的 V 会话同样装配角色工具面（agent scope 注册随会话重建），
  // 与 agent-runner.ts 的 installRoleTools 用法一致。
  // V 后台编排会话与 P/W/D 一致，显式设置 approval=never + sandbox=workspace-write，
  // 避免在无 preset 装配时因默认审批策略在后台无应答者而挂起（卡死调度器首轮 tick）。
  // 当前候选的思考等级（候选经 LLM 目录裁剪；undefined = 模型不接受 effort，请求里不得出现该字段）。
  let activeEffort: string | undefined = 'high';
  let pendingSessionId: string | null = null;
  const expectedSessionId = (): string => orch.sessionId ?? pendingSessionId ?? `kbn-v-${orch.chainId}`;
  const recordSessionId = (sessionId: string): void => {
    orch.sessionId = sessionId;
    pendingSessionId = null;
    deps.onSessionId?.(sessionId);
  };
  const clearSessionId = (): void => {
    orch.sessionId = null;
    pendingSessionId = null;
    deps.onSessionId?.(null);
  };
  const hostSessionId = (agent: AgentLike | undefined): string | null => {
    const id = agent?.session?.header?.id;
    return typeof id === 'string' && id.trim() ? id : null;
  };
  const hostCanVerifySession = (): boolean => {
    try {
      const persistence = deps.ctx.get('sessionPersistence') as { stat?: unknown } | undefined;
      return typeof persistence?.stat === 'function';
    } catch {
      return false;
    }
  };
  const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
  const isStaleSessionError = (error: unknown): boolean => {
    const text = errorText(error);
    return /session|header/i.test(text)
      && /(missing|not found|unavailable|cannot prepare|already (?:live|owned|exists)|no usable)/i.test(text);
  };
  const assertHostSession = (agent: AgentLike | undefined, expected: string): AgentLike => {
    const actual = hostSessionId(agent);
    // Test doubles and old in-process adapters may not expose the persistence
    // service. Production Desktop does; when it does, a missing header is a
    // host fault and must never be treated as a usable V session.
    if (!actual && !hostCanVerifySession()) return agent!;
    if (!actual) throw new Error(`orchestration host returned no usable session header for ${expected}`);
    if (actual !== expected) {
      throw new Error(`orchestration host returned session ${actual}, expected ${expected}`);
    }
    return agent!;
  };
  const setup = async (agentCtx: Context, agent?: SetupAgent): Promise<void> => {
    // 思考等级强制（waterfall）：与 agent-runner 同缺陷——宿主 selection 无 create-options 覆盖层，
    // agentOptions.reasoningEffort 不被消费，V 编排会话思考等级会落回宿主默认。走 DSH agent/request
    // waterfall 逐请求强制（宿主 installModelSelection 同机制），作用域仅本 V 会话；
    // 取值随候选切换，模型不接受 effort 时整字段省略。
    const scoped = agentCtx as unknown as {
      on(event: 'agent/request', listener: (payload: unknown, next: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>): unknown;
      on(event: 'agent/pre-step', listener: (payload: {
        agent: Agent; turn: number; step: number; signal: AbortSignal; messages: readonly UserMessage[];
      }, next: () => Promise<PreStepDecision>) => Promise<PreStepDecision>): unknown;
      on(event: 'tools/pre-execute', listener: (execution: ToolExecution,
        next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>): unknown;
    };
    scoped.on('agent/request', async (_payload, next) => {
      // 异常不吞：await next() 失败原样向上抛
      const resolved = await next();
      if (activeEffort !== undefined) return { ...resolved, reasoningEffort: activeEffort };
      const { reasoningEffort: _stale, ...rest } = resolved;
      return rest;
    });
    // The orchestrator may open a round, but only the installed Host's
    // admitted pre-step supplies the real session/turn/step/seq/signal facts
    // that can activate its attempt and authorize a V2 phase-card request.
    scoped.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (decision.kind !== 'enter') return decision;
      const sessionId = payload.agent.session.header.id;
      const expected = expectedSessionId();
      if (sessionId !== expected) {
        throw new Error('orchestration pre-step session identity mismatch');
      }
      if (!Number.isSafeInteger(payload.turn) || payload.turn < 1
        || !Number.isSafeInteger(payload.step) || payload.step < 1
        || !Number.isSafeInteger(payload.agent.session.seq) || payload.agent.session.seq < 0) {
        throw new Error('orchestration pre-step host position is invalid');
      }
      const state = await deps.kanban.snapshot();
      const chain = state.chains.get(orch.chainId);
      if (!chain) throw new Error('orchestration pre-step chain is unavailable');
      if (chain.executionContractVersion !== 2) return decision;
      if (!state.runtime.adoptedChains.has(chain.id)) {
        throw new Error('orchestration pre-step activation requires an adopted V2 chain');
      }
      const review = blockedReviewByAgent.get(payload.agent);
      if (review) {
        // Bind only the orchestrator's own review message and its later steps.
        // Comment-only review has no phase-card round or admission to activate.
        if (payload.messages.some(message => message.id === review.messageId)) review.turn = payload.turn;
        if (review.turn === payload.turn) return decision;
        return { kind: 'reject' };
      }
      const target: RuntimeTargetOrchestration = {
        kind: 'orchestration', chainId: orch.chainId, phase: orch.phase as RuntimePhase,
      };
      const key = runtimeTargetKey(target);
      const current = state.runtime.currentByTarget.get(key);
      if (!current || current.interruptionId) {
        throw new Error('orchestration pre-step has no current, uninterrupted runtime round');
      }
      let identity: RuntimeIdentity;
      if (current.attemptId) {
        const existing = [...state.runtime.attempts.values()].find(attempt =>
          attempt.identity.attemptId === current.attemptId
          && attempt.identity.roundId === current.roundId
          && runtimeTargetKey(attempt.identity.target) === key);
        if (!existing || (existing.status !== 'reserved' && existing.status !== 'active')) {
          throw new Error('orchestration pre-step points at a stale runtime attempt');
        }
        if (existing.identity.sessionId === sessionId) {
          identity = existing.identity;
        } else {
          const hostAgents = deps.agents as { get?: (id: string) => AgentLike | undefined };
          if (typeof hostAgents.get !== 'function' || hostAgents.get(existing.identity.sessionId)) {
            throw new Error('orchestration runtime attempt belongs to a different host session');
          }
          await deps.kanban.settleRuntimeAttempt(existing.identity, 'failure', [
            `host-session:${existing.identity.sessionId}:absent`,
          ], {
            code: 'host-session-replaced',
            category: 'environment-unavailable',
            detail: `The previous orchestration host session ${existing.identity.sessionId} is no longer live; bind the new session ${sessionId} to a fresh attempt`,
          });
          identity = await deps.kanban.reserveRuntimeAttempt(target, current.roundId, sessionId);
        }
      } else {
        identity = await deps.kanban.reserveRuntimeAttempt(target, current.roundId, sessionId);
      }
      if (identity.sessionId !== sessionId) {
        throw new Error('orchestration runtime attempt belongs to a different host session');
      }
      const active = state.contracts?.active.get(chain.id);
      const contractRefs = active ? [
        `policy:${active.policyRef.id}@${active.policyRef.revision}:${active.policyRef.digest}`,
        ...(active.planRef ? [`plan:${active.planRef.id}@${active.planRef.revision}:${active.planRef.digest}`] : []),
      ] : [];
      const messageFacts = decision.messages.map(message => ({
        id: message.id,
        role: message.role,
        content: message.content,
        ...(message.source === undefined ? {} : { source: message.source }),
      }));
      const taskFacts = [...state.tasks.values()]
        .filter(task => task.chainId === chain.id)
        .map(task => ({
          id: task.id, assignee: task.assignee, mode: task.mode, status: task.status,
          parents: [...task.parents], reviewStatus: task.reviewStatus,
        }));
      const activation: RuntimeActivationContext = {
        roleContextDigest: canonicalDigest(messageFacts),
        taskFactsDigest: canonicalDigest({
          chainId: chain.id, phase: orch.phase, chainStatus: chain.status,
          taskFacts, policyRef: active?.policyRef ?? null, planRef: active?.planRef ?? null,
          lastEventSeq: state.events.at(-1)?.seq ?? -1,
        }),
        contractRefs,
      };
      await deps.kanban.activateRuntimeAttempt(
        identity, payload.turn, payload.step, payload.agent.session.seq, payload.signal, activation,
      );
      return decision;
    });
    scoped.on('tools/pre-execute', async (execution, next) => {
      const review = execution.agent && blockedReviewByAgent.get(execution.agent);
      if (!review || reviewReadTools.has(execution.name)) return next();
      const args = execution.arguments as { taskId?: unknown; body?: unknown } | null;
      if (execution.name !== 'kanban_comment' || review.turn === undefined
        || typeof args?.taskId !== 'string' || !review.blockEpochs.has(args.taskId)
        || typeof args.body !== 'string' || !args.body.startsWith(BLOCK_REVIEW_PREFIX)) {
        return { kind: 'deny', reason: 'V blocked review only allows [blocked-review] comments on the listed blocked tasks.' };
      }
      const state = await deps.kanban.snapshot();
      const { blockSeq, reviewed } = blockReviewState(state, args.taskId);
      if (state.tasks.get(args.taskId)?.status !== 'blocked' || blockSeq !== review.blockEpochs.get(args.taskId)) {
        return { kind: 'deny', reason: 'This task block has changed. Wait for the next blocked review.' };
      }
      if (reviewed) return { kind: 'deny', reason: 'This task block is already reviewed. Wait for the task to resume.' };
      return next();
    });
    // approval/sandbox 种子事件经 AgentSetup 第二参的 agent 显式直写（0.2.0 起 ctx.agent 挂载已移除）。
    const session = agent?.session;
    session?.append?.('approval/policy', { policy: 'never', source: 'delegation' });
    session?.append?.('sandbox/mode', { mode: 'workspace-write', source: 'delegation' });
    // 对齐（2026-08-17）：V=butler·orchestrator 零执行能力——先挂 kanban-v 裁剪 preset
    // （组合仅 persona + agent-instructions，无 bash/fs/run_code/web/skill/delegation 等执行/探索工具），
    // 再注入 kanban/spec 工具面；从基座层面落实「V 只路由、不执行」。
    const presets = (agentCtx as { get?(n: string): unknown }).get?.('agentPresets') as
      | { mount(ctx: Context, id?: string): Promise<unknown> }
      | undefined;
    const vSessionId = expectedSessionId();
    if (!presets || typeof presets.mount !== 'function') {
      throw new Error(V_SESSION_PRESET_ID + ' preset registry unavailable for ' + vSessionId);
    }
    // preset mount 失败即抛（fail-fast），不再 console.error 静默放行——V 会话
    // 无 persona 基座不得裸奔。抛错 → create/resume 失败 → getVAgent 抛 → 主推进路径并入
    // 异常收场（stall 计数，超限 [create-failed] + blockChain）；候选循环对非 model
    // 错误立即失败（isModelUnavailableError=false → throw），不会被候选切换吞掉。
    // mountOrRecompose（2026-09-21）：V 会话跨进程重启 resume / 重入 setup 时二次 mount
    // 会撞宿主 dsh-scope 一次性绑定——already-bound 收敛为 recompose 官方重链，其余照抛。
    try {
      await mountOrRecompose(presets as unknown as { mount(ctx: unknown, id: string): Promise<unknown>; recompose?(ctx: unknown, id: string): Promise<unknown> }, agentCtx, V_SESSION_PRESET_ID);
    } catch (err) {
      throw new Error(V_SESSION_PRESET_ID + ' preset mount failed for ' + vSessionId + ': ' + String(err));
    }
    await installRoleTools(agentCtx, 'v', { kanban: deps.kanban, wiki: deps.wiki, chainId: orch.chainId });
    // setup 完整成功（mount + 工具面）后写身份标记——live 复用校验依据（同 agent-runner 组合标记机制）。
    // 键 = AgentSetup 第二参的 Agent 实例（与发布后 agents.get(id) 返回同一实例）。
    if (agent) markSessionComposition(agent as object, V_SESSION_PRESET_ID);
  };
  // 模型候选链：V 会话 create/resume 按 primary→fallbacks 静默切换；
  // V 无任务卡可 block——全候选不可用抛最后错误（wakeV 调用方按既有错误路径处理）。
  // 派发前按 LLM 目录裁剪：不存在的组合剔除；模型未声明思考等级 → 剥掉 effort（V 会话会强制写入）。
  const built = buildModelCandidates(deps.configProvider.getEffective(), 'v', deps.defaultModel);
  let candidates = built;
  if (built.length > 0) {
    let llm: LlmRuntimeLike | undefined;
    try { llm = deps.ctx.get('llm') as LlmRuntimeLike | undefined; } catch { llm = undefined; }
    const precheck = await filterCandidatesByCatalog(llm, built);
    if (precheck.rejected.length > 0) {
      console.error('[dsh-swarm][debug] V model precheck rejected chain=' + orch.chainId + ': '
        + precheck.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`).join('；'));
    }
    candidates = precheck.ok;
    if (candidates.length === 0) {
      throw new Error('model-unavailable: 配置的模型候选与 LLM 目录不匹配 —— '
        + precheck.rejected.map((r) => `${r.candidate.provider}/${r.candidate.model}: ${r.reason}`).join('；'));
    }
  }
  const createFresh = async (sessionId: string, opts: { agentOptions?: AgentModelOptions }): Promise<AgentLike> => {
    const ws = await chainWorkspace(deps.kanban, orch.chainId);
    if (!ws) throw new Error('workspace-unknown: chain ' + orch.chainId + ' 无 workspaceDir，需重新 ' + deps.configProvider.getEffective().prefixRoutes.plan);
    pendingSessionId = sessionId;
    const h = await deps.agents.create({ sessionId, meta: { cwd: ws }, ...opts, setup });
    const agent = assertHostSession(h.agent, sessionId);
    recordSessionId(sessionId);
    await attachSessionToWorkspace(deps.ctx, sessionId, ws, 'chain ' + orch.chainId + ' V');
    return agent;
  };
  const spawnWith = async (opts: { agentOptions?: AgentModelOptions }): Promise<AgentLike> => {
    if (orch.sessionId) {
      // V 会话首轮创建后保持 live，resume 会抛 "cannot prepare session while it is live"。
      // 优先复用 agents registry 中仍 live 的会话（followup 续用），仅当会话已下线时才 resume。
      // live 复用前校验身份标记（参照 agent-runner resumeOrReuse 同款）——标记匹配
      // 才复用；缺失/不匹配（GUI 重开同名会话/宿主自建 incarnation/历史会话）拒绝盲复用，改走
      // resume 重跑 setup 重新 mount（身份自愈）；resume 撞 live 冲突则抛错走防线——绝不静默
      // 把错误身份的会话交给调用方。
      const live = (deps.agents as { get?(id: string): AgentLike | undefined }).get?.(orch.sessionId);
      if (live) {
        const marker = typeof live === 'object' && live !== null ? getSessionComposition(live) : undefined;
        if (marker === V_SESSION_PRESET_ID) return live;
        console.error('[dsh-swarm][debug] V live session identity unverifiable (session ' + orch.sessionId + ', marker=' + String(marker) + ') — refusing blind reuse, falling back to resume (re-setup re-mounts ' + V_SESSION_PRESET_ID + ')');
        try {
          const h = await deps.agents.resume({ resumeSessionId: orch.sessionId, ...opts, setup });
          return assertHostSession(h.agent, orch.sessionId);
        } catch (error) {
          if (!isStaleSessionError(error)) throw error;
          clearSessionId();
          return createFresh(`kbn-v-${orch.chainId}-${randomUUID()}`, opts);
        }
      }
      try {
        const h = await deps.agents.resume({ resumeSessionId: orch.sessionId, ...opts, setup });
        return assertHostSession(h.agent, orch.sessionId);
      } catch (error) {
        if (!isStaleSessionError(error)) throw error;
        clearSessionId();
        return createFresh(`kbn-v-${orch.chainId}-${randomUUID()}`, opts);
      }
    }
    // 归组：V 编排会话创建在主 agent 工作空间；缺失时询问用户注册工作区，仍不可得 → 抛错（dispatcher 捕获日志，V 待命）。
    let ws = await chainWorkspace(deps.kanban, orch.chainId);
    if (!ws) {
      ws = await resolveOrCreateWorkspace(deps.ctx, null, 'chain ' + orch.chainId + ' V');
    }
    if (!ws) throw new Error('workspace-unknown: chain ' + orch.chainId + ` 无 workspaceDir，需重新 ${deps.configProvider.getEffective().prefixRoutes.plan}`);
    const stableSessionId = `kbn-v-${orch.chainId}`;
    try {
      return await createFresh(stableSessionId, opts);
    } catch (error) {
      if (!isStaleSessionError(error)) throw error;
      clearSessionId();
      console.error('[dsh-swarm][debug] V stale host session ' + stableSessionId + ' — creating one fresh session incarnation');
      return createFresh(`kbn-v-${orch.chainId}-${randomUUID()}`, opts);
    }
  };
  if (candidates.length === 0) return spawnWith({});
  return spawnWithCandidates({
    candidates,
    spawn: (c) => {
      activeEffort = c.reasoningEffort;
      return spawnWith({ agentOptions: c });
    },
    unavailableLogPrefix: 'V ',
    onSpawned: (s, i) => registerModelChain(s as unknown as object, { candidates, index: i }),
  });
}
