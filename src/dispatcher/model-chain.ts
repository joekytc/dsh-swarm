// src/dispatcher/model-chain.ts
import type { KanbanConfig } from '../config.js';
import type { Role } from '../domain/types.js';
import { buildModelCandidates, type AgentModelOptions } from './model-candidates.js';
import { agentPresetSelected } from './session-events.js';

export interface ModelChainState {
  candidates: AgentModelOptions[];
  index: number;
  taskId?: string;
  comment?: (body: string) => Promise<void>;
}

export interface SelectableAgentModel {
  current?: () => Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined;
  select?: (selection: Readonly<{ provider: string; model: string; reasoningEffort?: string }>) => void;
}

function selectableModel(agent: object | undefined): SelectableAgentModel | undefined {
  const model = (agent as { model?: SelectableAgentModel } | undefined)?.model;
  return model && typeof model.select === 'function' ? model : undefined;
}

function currentSelection(agent: object | undefined): Readonly<{ provider: string; model: string; reasoningEffort?: string }> | undefined {
  const model = selectableModel(agent);
  if (!model?.current) return undefined;
  try {
    return model.current();
  } catch {
    return undefined;
  }
}

/**
 * Select a route before step preparation.
 *
 * DSH fixes the route when a step is prepared and rejects an `agent/request`
 * hook that proposes another provider/model/effort. Model changes therefore
 * have to be recorded through `agent.model.select()` so the next prepared
 * step sees the new selection.
 */
export function selectAgentModel(
  agent: object | undefined,
  selection: { provider: string; model: string; reasoningEffort?: string },
): boolean {
  const model = selectableModel(agent);
  if (!model?.select) return false;
  const current = currentSelection(agent);
  if (current && current.provider === selection.provider && current.model === selection.model
    && (current.reasoningEffort ?? undefined) === (selection.reasoningEffort ?? undefined)) return true;
  model.select({
    provider: selection.provider,
    model: selection.model,
    ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
  });
  return true;
}

/** Keep the current route and record the configured effort before step preparation. */
export function applyAgentReasoningEffort(agent: object | undefined, effort: string | undefined): boolean {
  const model = selectableModel(agent);
  if (!model?.select) return false;
  const current = currentSelection(agent);
  if (!current?.provider || !current.model) return false;
  return selectAgentModel(agent, {
    provider: current.provider,
    model: current.model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  });
}

const chainStates = new WeakMap<object, ModelChainState | null>();

export function registerModelChain(agent: object, state: ModelChainState): void {
  chainStates.set(agent, state);
  const session = (agent as { session?: unknown }).session;
  if (session && typeof session === 'object') chainStates.set(session, state);
  const persisted = currentSelection(agent);
  if (persisted) {
    const matched = state.candidates.findIndex(candidate =>
      candidate.provider === persisted.provider && candidate.model === persisted.model);
    if (matched >= 0) state.index = matched;
  }
  const selected = state.candidates[state.index];
  if (selected) selectAgentModel(agent, selected);
}

export function isSwitchableModelFailure(failure: { code?: string; message?: string; status?: number }): boolean {
  const code = String(failure.code ?? '').toLowerCase();
  const msg = String(failure.message ?? '').toLowerCase();
  if (code.includes('quota')) return true;
  if (failure.status === 402 || failure.status === 429) return true;
  if (/insufficient balance|quota|rate.?limit|\b429\b/.test(msg)) return true;
  if (code === 'unknown_model' || code === 'unsupported_reasoning_effort') return true;
  if (code.includes('credential') || code.includes('login')) return true;
  if (msg.includes('adapter')) return true;
  if (msg.includes('missing_credential') || msg.includes('credentials') || msg.includes('login') || msg.includes('登录')) return true;
  if (msg.includes('provider') && (msg.includes('unavailable') || msg.includes('not') || msg.includes('fail'))) return true;
  return msg.includes('model') && (msg.includes('unavailable') || msg.includes('not found') || msg.includes('no adapter'));
}

const ROLE_IDS: ReadonlySet<string> = new Set(['v', 'p', 'w', 'd', 'pt', 'dt']);

function sessionEventsOf(session: unknown): unknown[] {
  const s = session as { snapshotEvents?: (from?: number) => unknown[]; events?: unknown[] } | null;
  if (typeof s?.snapshotEvents === 'function') return s.snapshotEvents();
  return s?.events ?? [];
}

function detectManualChain(agent: object, config: KanbanConfig): ModelChainState | null {
  const session = (agent as { session?: unknown }).session;
  const preset = agentPresetSelected(sessionEventsOf(session))
    ?? ((session as { header?: { agentPreset?: unknown } } | null)?.header?.agentPreset ?? null);
  const role = typeof preset === 'string' && preset.startsWith('kanban-') ? preset.slice('kanban-'.length) : '';
  let state: ModelChainState | null = null;
  if (ROLE_IDS.has(role)) {
    const m = config.roles?.models?.[role as Role];
    if (m?.provider && m?.model) {
      const candidates = buildModelCandidates(config, role as Role);
      if (candidates.length > 0) state = { candidates, index: 0 };
    }
  }
  chainStates.set(agent, state);
  return state;
}

function resolveState(agent: object, config: KanbanConfig): ModelChainState | null {
  const session = (agent as { session?: unknown }).session;
  for (const key of [agent, session]) {
    if (key && typeof key === 'object' && chainStates.has(key)) return chainStates.get(key) ?? null;
  }
  return detectManualChain(agent, config);
}

export interface ModelChainHookDeps {
  getConfig: () => KanbanConfig;
  log?: (line: string) => void;
}

type WaterfallScope = {
  on(event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>): () => void;
};

export function installModelChainHooks(scope: unknown, deps: ModelChainHookDeps): () => void {
  const scoped = scope as WaterfallScope;
  const disposeError = scoped.on('agent/request-error', async (payload, next) => {
    const p = payload as { agent?: unknown; failure?: { code?: string; message?: string; status?: number } };
    const agent = p.agent;
    if (!agent || typeof agent !== 'object') return next();
    const state = resolveState(agent, deps.getConfig());
    if (!state) return next();
    if (!isSwitchableModelFailure(p.failure ?? {})) return next();
    const nextIndex = state.index + 1;
    if (nextIndex >= state.candidates.length) return next();
    const prev = state.candidates[state.index];
    state.index = nextIndex;
    const cur = state.candidates[nextIndex];
    if (agent && typeof agent === 'object') selectAgentModel(agent, cur);
    const detail = String(p.failure?.code ?? '') + ' ' + String(p.failure?.message ?? '');
    const line = '[model-fallback] ' + prev.provider + '/' + prev.model + ' → ' + cur.provider + '/' + cur.model
      + '（reasoningEffort=' + (cur.reasoningEffort ?? 'high') + '）: ' + detail;
    console.error('[dsh-swarm][debug] ' + line);
    deps.log?.(line);
    if (state.taskId && state.comment) {
      try {
        await state.comment('[model-fallback] 主模型不可用，静默切换 ' + cur.provider + '/' + cur.model
          + '（reasoningEffort=' + (cur.reasoningEffort ?? 'high') + '）');
      } catch { /* 证据记录失败不影响切换 */ }
    }
    // The host fixed this step's route during preparation, so the new
    // selection applies to the next prepared step. End this step and let the
    // runtime retry with the selected fallback instead of retrying the old
    // route or proposing a route that violates the host's fixed selection.
    return next();
  });
  return () => {
    disposeError();
  };
}
