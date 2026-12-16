/**
 * P0 指标口径回归（Lane A3 / §3.6 + §5.5）。
 *
 * 目的：把「工具层失败」这个此前完全缺失的口径钉死在 transcript 事实上。
 *
 * 被守护的不变量：
 *   T1 工具调用总数 = transcript 里的 tool/call 数；工具错误数 = isError=true 的 tool/result 数。
 *   T2 kanban_complete 的两种失败必须分列：
 *      - completionToolFailures：isError=true（工具直接拒绝：schema 非法、护栏、路径不存在）。
 *      - completionPreflightFailures：isError=false 但返回体 ok=false（校验层拒绝）。
 *      两者相加才是「完成阶段总失败次数」；toolErrorRate 只用严格 isError 口径。
 *   T3 session 角色分流：任务会话（kbn-<taskId>）与 V 编排会话（kbn-v-<chainId>）分开报，
 *      V 会话必须进样本，否则 V 的体量与 JSON 占比整段掉出统计。
 *   T4 范围匹配按目录名精确相等：同前缀的别的链不得混入（链 id 前缀污染）。
 *   T5 dt/w3 的 live 基线参考值只读观察：不进 TIER_TARGETS，不参与 blocking。
 *
 * 全部用例都调用被守护模块自己导出的纯函数，不复制算法——
 * 复制算法等于测自己，门禁与测试随后必然各自漂移。
 */
import { describe, it, expect } from 'vitest';
import {
  selectPromptUsageLines,
  parseSessionLines,
  sessionMatchesScope,
  toolResultPreflightRejected,
  type SessionScope,
} from '../../scripts/prompt-benchmark-collect.mjs';
import { compute, renderReport, scopedWarnings, type Artifact } from '../../scripts/prompt-benchmark-report.mjs';
import { TIER_TARGETS, LIVE_SNAPSHOT_REFERENCE, tierCharsFor } from '../../scripts/prompt-budget-check.mjs';

const usageLine = '[prompt-usage] task=t_a role=dt round=1 promptChars=123 promptBytes=210 calls=4 input=5 cached=6 out=7 cacheReadSamples=2';
const scopeA = { chain: 'ch_a', taskIds: ['t_a'], from: 0, to: 0 };
it('preserves numeric dispatcher usage fields', () => {
  expect(selectPromptUsageLines(usageLine, scopeA).lines).toMatchObject([{
    promptChars: 123, promptBytes: 210, calls: 4, input: 5, cached: 6, out: 7, cacheReadSamples: 2,
  }]);
});
it('never uses other tasks when the requested chain has no mapping', () => {
  expect(selectPromptUsageLines(usageLine, { ...scopeA, taskIds: [] }).lines).toEqual([]);
});

function toolCall(callId: string, name: string): string {
  return JSON.stringify({ type: 'tool/call', seq: 1, data: { name, callId, arguments: {} } });
}

function toolResult(callId: string, opts: { isError?: boolean; text?: string } = {}): string {
  return JSON.stringify({
    type: 'tool/result',
    seq: 2,
    data: {
      message: {
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text: opts.text ?? '{"ok":true}' }],
        isError: opts.isError === true,
      },
    },
  });
}

function userMessage(seq: number, text: string): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    data: { content: [{ type: 'text', text }] },
  });
}

describe('P0 指标口径：transcript 工具层事实', () => {
  it('T1/T2 tool/call 计数与两种完成失败分列', () => {
    const lines = [
      userMessage(1, '# Task t_1_alpha: 干活'),
      toolCall('c1', 'kanban_complete'),
      toolResult('c1', { isError: true, text: 'Error: invalid arguments: "metadata.review" is not a declared property' }),
      toolCall('c2', 'kanban_complete'),
      toolResult('c2', { text: '{"ok":false,"errors":["metadata.reviewMode.evidenceRefs[0] must be present"]}' }),
      toolCall('c3', 'kanban_complete'),
      toolResult('c3', { text: '{"ok":true}' }),
      toolCall('c4', 'bash'),
      toolResult('c4', { isError: true, text: 'Error: read-only command rejected' }),
    ];
    const rec = parseSessionLines(lines, '/tmp/sessions/kbn-t_1_alpha/session.v4.jsonl.zstd');
    expect(rec).not.toBeNull();
    expect(rec!.toolCalls).toBe(4);
    expect(rec!.toolErrors).toBe(2);
    expect(rec!.completionCalls).toBe(3);
    // 只有 isError=true 的 kanban_complete 算工具层失败
    expect(rec!.completionToolFailures).toBe(1);
    // ok=false 但 isError=false 算预检拒绝
    expect(rec!.completionPreflightFailures).toBe(1);
    expect(rec!.role).toBe('task');
  });

  it('T2 预检判定不把 isError=true 计入预检', () => {
    expect(toolResultPreflightRejected({ isError: true, content: [{ type: 'text', text: '{"ok":false}' }] })).toBe(false);
    expect(toolResultPreflightRejected({ isError: false, content: [{ type: 'text', text: '{"ok":false}' }] })).toBe(true);
    expect(toolResultPreflightRejected({ isError: false, content: [{ type: 'text', text: 'not json' }] })).toBe(false);
  });
});

describe('P0 指标口径：session 角色与范围', () => {
  it('T3 编排会话目录被识别为 orchestration', () => {
    const rec = parseSessionLines(
      [userMessage(1, '# Task t_1_alpha: 干活'), toolCall('c1', 'bash')],
      '/tmp/sessions/kbn-v-ch_1_mxoiirwg/session.v4.jsonl.zstd',
    );
    expect(rec!.role).toBe('orchestration');
    expect(rec!.chainId).toBe('ch_1_mxoiirwg');
    expect(rec!.toolCalls).toBe(1);
  });

  it('T4 范围匹配按目录名精确相等，不吃链 id 前缀', () => {
    const scope: SessionScope = { chain: 'ch_1_mxoiirwg', taskIds: ['t_1_mxoiit51y'] };
    expect(sessionMatchesScope('kbn-v-ch_1_mxoiirwg', scope)).toBe(true);
    expect(sessionMatchesScope('kbn-ch_1_mxoiirwg', scope)).toBe(true);
    expect(sessionMatchesScope('kbn-t_1_mxoiit51y', scope)).toBe(true);
    // 同前缀的别的链/任务不得混入
    expect(sessionMatchesScope('kbn-t_9_mxoiit51y', scope)).toBe(false);
    expect(sessionMatchesScope('kbn-t_1_mxoiit51y_extra', scope)).toBe(false);
    expect(sessionMatchesScope('kbn-v-ch_1_mxoiirwg_other', scope)).toBe(false);
  });
});

function artifactFixture(): Artifact {
  const base = {
    schema: 'prompt-benchmark-collect/v1',
    generatedAt: '2026-12-16T00:00:00.000Z',
    filter: { from: '', to: '', chain: 'ch_1_mxoiirwg', baseline: false },
    promptUsage: [],
    events: [],
    warnings: [],
  };
  return {
    ...base,
    sessions: [
      {
        sessionId: 'task-dt',
        taskIds: ['t_4_mxoiit51y'],
        createdAt: 1,
        role: 'task',
        chainId: '',
        prompts: [{ seq: 1, role: 'user', chars: 100, bytes: 100, head: '', text: 'x'.repeat(100) }],
        usage: [{ seq: 2, input: 10, out: 5, cached: null, cacheWrite: null }],
        toolNames: ['kanban_complete'],
        toolCalls: 13,
        toolErrors: 2,
        completionCalls: 3,
        completionToolFailures: 2,
        completionPreflightFailures: 1,
      },
      {
        sessionId: 'v-orch',
        taskIds: [],
        createdAt: 2,
        role: 'orchestration',
        chainId: 'ch_1_mxoiirwg',
        prompts: [{ seq: 1, role: 'user', chars: 200, bytes: 200, head: '', text: 'y'.repeat(200) }],
        usage: [{ seq: 2, input: 20, out: 8, cached: null, cacheWrite: null }],
        toolNames: ['kanban_create'],
        toolCalls: 4,
        toolErrors: 0,
        completionCalls: 0,
        completionToolFailures: 0,
        completionPreflightFailures: 0,
      },
    ],
  } as Artifact;
}

describe('P0 指标口径：报告分栏', () => {
  it('T3 task 与 orchestration 分桶，失败总数=工具层+预检', () => {
    const m = compute(artifactFixture());
    expect(m.taskSessions).toBe(1);
    expect(m.orchestrationSessions).toBe(1);
    expect(m.byClass.task.toolCalls).toBe(13);
    expect(m.byClass.task.toolErrors).toBe(2);
    expect(m.byClass.task.toolErrorRate).toBeCloseTo(2 / 13, 10);
    expect(m.byClass.task.completionToolFailures).toBe(2);
    expect(m.byClass.task.completionPreflightFailures).toBe(1);
    expect(m.byClass.task.completionFailuresTotal).toBe(3);
    expect(m.byClass.task.completionToolFailureRate).toBeCloseTo(3 / 3, 10);
    expect(m.byClass.orchestration.toolCalls).toBe(4);
    expect(m.byClass.orchestration.completionCalls).toBe(0);
    // 合计口径：V 会话进样本
    expect(m.toolCalls).toBe(17);
    expect(m.toolErrors).toBe(2);
  });

  it('T3 报告给出五卡与含V两栏，并打印 V JSON 占比', () => {
    const md = renderReport(artifactFixture(), undefined, { run: 'run.json' });
    expect(md).toContain('Sample scope: five role cards vs five cards + V orchestration');
    expect(md).toContain('five role cards only');
    expect(md).toContain('five role cards + V');
    expect(md).toContain('V orchestration prompt volume');
  });

  it('T3 旧 artifact（无工具层字段）显示 n/a 而不是 0', () => {
    const legacy = artifactFixture();
    for (const s of legacy.sessions) {
      delete (s as Record<string, unknown>).toolCalls;
      delete (s as Record<string, unknown>).toolErrors;
      delete (s as Record<string, unknown>).completionToolFailures;
      delete (s as Record<string, unknown>).completionPreflightFailures;
    }
    const m = compute(legacy);
    expect(m.toolCalls).toBeNull();
    expect(m.toolErrorRate).toBeNull();
    expect(m.completionToolFailures).toBeNull();
  });
});

describe('P0 指标口径：告警与 live 观察值', () => {
  it('artifact 自带 promptUsage 行时，旧的「无数据」告警不得出现', () => {
    const out = scopedWarnings('run', ['dispatcher.log holds no [prompt-usage] lines: ...'], 5);
    expect(out.join('\n')).not.toContain('[prompt-usage]');
  });

  it('确实没有 promptUsage 行时，告警说清是范围口径', () => {
    const out = scopedWarnings('run', ['dispatcher.log holds no [prompt-usage] lines: ...'], 0);
    expect(out.join('\n')).toContain('范围口径');
  });

  it('T5 dt/w3 的 live 参考值不进 TIER_TARGETS，也不设硬上限', () => {
    expect(LIVE_SNAPSHOT_REFERENCE.dt).toBe(14321);
    expect(LIVE_SNAPSHOT_REFERENCE.w3).toBe(6266);
    for (const mode of ['fp', 'fpc', 'b'] as const) {
      expect(TIER_TARGETS[mode].dt).toBeNull();
      expect(TIER_TARGETS[mode].w3).toBeNull();
      expect(tierCharsFor(mode).dt).toBeNull();
      expect(tierCharsFor(mode).w3).toBeNull();
    }
  });
});
