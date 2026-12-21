import { describe, it, expect, vi } from 'vitest';
import { installModelChainHooks, isSwitchableModelFailure, registerModelChain, type ModelChainState } from '../../src/dispatcher/model-chain.js';
import type { KanbanConfig } from '../../src/config.js';

type Listener = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>;

function fakeScope() {
  const listeners = new Map<string, Listener>();
  return {
    on(event: string, listener: Listener) {
      listeners.set(event, listener);
      return () => { listeners.delete(event); };
    },
    listeners,
  };
}

const configWithW = {
  roles: {
    models: {
      w: {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        fallbacks: [{ provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' }],
      },
    },
  },
} as unknown as KanbanConfig;

function manualAgent(preset: string | null) {
  const state = { selection: undefined as { provider: string; model: string; reasoningEffort?: string } | undefined };
  const select = vi.fn((next: { provider: string; model: string; reasoningEffort?: string }) => {
    state.selection = { ...next };
  });
  const agent = {
    get selection() { return state.selection; },
    set selection(next: { provider: string; model: string; reasoningEffort?: string } | undefined) { state.selection = next; },
    model: {
      current: vi.fn(() => state.selection),
      select,
    },
    session: {
      seq: 1,
      snapshotEvents: () => (preset === null ? [] : [{ type: 'agent-preset/selected', seq: 1, data: { agentPreset: preset } }]),
    },
  };
  return agent;
}

function runHooks(cfg: () => KanbanConfig) {
  const scope = fakeScope();
  const dispose = installModelChainHooks(scope, { getConfig: cfg });
  return { scope, dispose };
}

describe('isSwitchableModelFailure', () => {
  it('配额类（ACCOUNT_QUOTA / 余额不足 / 402 / 429）可切换', () => {
    expect(isSwitchableModelFailure({ code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance', status: 402 })).toBe(true);
    expect(isSwitchableModelFailure({ code: 'QUOTA', message: 'quota exceeded' })).toBe(true);
    expect(isSwitchableModelFailure({ message: 'Insufficient Balance (request_id: x)' })).toBe(true);
    expect(isSwitchableModelFailure({ status: 429 })).toBe(true);
    expect(isSwitchableModelFailure({ status: 402 })).toBe(true);
  });
  it('模型/凭据不可用类可切换', () => {
    expect(isSwitchableModelFailure({ code: 'UNKNOWN_MODEL', message: 'pi-ai provider "jz" has no configured model "x"' })).toBe(true);
    expect(isSwitchableModelFailure({ message: 'no adapter registered for provider jz' })).toBe(true);
    expect(isSwitchableModelFailure({ code: 'MISSING_CREDENTIAL', message: 'not logged in' })).toBe(true);
    expect(isSwitchableModelFailure({ message: '请先登录' })).toBe(true);
  });
  it('无关错误不可切换', () => {
    expect(isSwitchableModelFailure({ code: 'INTERNAL', message: 'internal error' })).toBe(false);
    expect(isSwitchableModelFailure({ status: 500, message: 'boom' })).toBe(false);
    expect(isSwitchableModelFailure({ message: 'context length exceeded' })).toBe(false);
    expect(isSwitchableModelFailure({})).toBe(false);
  });
});

describe('agent.model.select 前置选择当前候选', () => {
  it('注册候选链时通过 agent.model.select 写入当前候选；候选无 effort 时不注入该参数', () => {
    const agent = manualAgent(null);
    registerModelChain(agent as unknown as object, {
      candidates: [
        { provider: 'jz', model: 'a', reasoningEffort: 'high' },
        { provider: 'jz', model: 'b' },
      ],
      index: 1,
    });
    expect(agent.selection).toEqual({ provider: 'jz', model: 'b' });
  });
  it('不再注册 agent/request 覆盖，避免与宿主 step preparation 固定选择冲突', () => {
    const { scope } = runHooks(() => configWithW);
    expect(scope.listeners.has('agent/request')).toBe(false);
  });
  it('已有相同选择时不重复写入', () => {
    const agent = manualAgent(null);
    agent.selection = { provider: 'jz', model: 'a', reasoningEffort: 'high' };
    expect(registerModelChain(agent as unknown as object, {
      candidates: [{ provider: 'jz', model: 'a', reasoningEffort: 'high' }],
      index: 0,
    })).toBeUndefined();
    expect(agent.model.select).not.toHaveBeenCalled();
  });
  it('恢复已落盘的降级选择：沿用对应候选索引，不重置回主模型', () => {
    const agent = manualAgent(null);
    agent.selection = { provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' };
    const state: ModelChainState = {
      candidates: [
        { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        { provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' },
      ],
      index: 0,
    };
    registerModelChain(agent as unknown as object, state);
    expect(state.index).toBe(1);
    expect(agent.model.select).not.toHaveBeenCalled();
  });
  it('配置切换主模型：旧会话遗留选择不在候选内时改写为配置主模型', () => {
    const agent = manualAgent(null);
    agent.selection = { provider: 'magpie/workbuddy', model: 'hy4flash-free', reasoningEffort: 'high' };
    const state: ModelChainState = {
      candidates: [{ provider: 'magpie-responses/codex', model: 'gpt-6-luna', reasoningEffort: 'high' }],
      index: 0,
    };
    registerModelChain(agent as unknown as object, state);
    expect(state.index).toBe(0);
    expect(agent.selection).toEqual({ provider: 'magpie-responses/codex', model: 'gpt-6-luna', reasoningEffort: 'high' });
  });
});

describe('agent/request-error 主→降级静默切换', () => {
  it('配额类失败：写入下一候选选择并结束当前 step，卡片留 [model-fallback] 审计', async () => {
    const agent = manualAgent(null);
    const comment = vi.fn(async () => {});
    const state: ModelChainState = {
      candidates: [
        { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        { provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' },
      ],
      index: 0,
      taskId: 't1',
      comment,
    };
    registerModelChain(agent as unknown as object, state);
    const { scope } = runHooks(() => configWithW);
    const next = vi.fn(async () => undefined);
    const action = await scope.listeners.get('agent/request-error')!(
      { agent, failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance', status: 402 } },
      next,
    );
    expect(action).toBeUndefined();
    expect(next).toHaveBeenCalled();
    expect(state.index).toBe(1);
    expect(agent.selection).toEqual({ provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' });
    expect(comment).toHaveBeenCalledWith(expect.stringContaining('jz/gpt-5.6-luna'));
  });
  it('链尾失败：交还默认处理（不无限 retry）', async () => {
    const agent = manualAgent(null);
    const state: ModelChainState = {
      candidates: [{ provider: 'jz', model: 'only', reasoningEffort: 'high' }],
      index: 0,
    };
    registerModelChain(agent as unknown as object, state);
    const { scope } = runHooks(() => configWithW);
    const next = vi.fn(async () => undefined);
    const action = await scope.listeners.get('agent/request-error')!(
      { agent, failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance' } },
      next,
    );
    expect(action).toBeUndefined();
    expect(next).toHaveBeenCalled();
  });
  it('无关失败：不切换，交还默认处理', async () => {
    const agent = manualAgent(null);
    const state: ModelChainState = {
      candidates: [
        { provider: 'a', model: 'x' },
        { provider: 'a', model: 'y' },
      ],
      index: 0,
    };
    registerModelChain(agent as unknown as object, state);
    const { scope } = runHooks(() => configWithW);
    const next = vi.fn(async () => undefined);
    const action = await scope.listeners.get('agent/request-error')!(
      { agent, failure: { code: 'INTERNAL', message: 'internal error' } },
      next,
    );
    expect(action).toBeUndefined();
    expect(state.index).toBe(0);
    expect(next).toHaveBeenCalled();
  });
  it('手动 kanban-w 会话（未注册）：402 也按 W 链降级切换', async () => {
    const agent = manualAgent('kanban-w');
    const { scope } = runHooks(() => configWithW);
    const next = vi.fn(async () => undefined);
    const action = await scope.listeners.get('agent/request-error')!(
      { agent, failure: { code: 'ACCOUNT_QUOTA', message: 'Insufficient Balance', status: 402 } },
      next,
    );
    expect(action).toBeUndefined();
    expect(next).toHaveBeenCalled();
    expect(agent.selection).toEqual({ provider: 'jz', model: 'gpt-5.6-luna', reasoningEffort: 'high' });
  });
});
