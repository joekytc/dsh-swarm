// tests/services/evidence-check-hook.test.ts
// 覆盖 kanban-provider 装配路径：父卡 delegation 留痕 + issues 三级核验 → 合并汇总。
// 只用手造 BoardState（tasks/handoffs 两个 Map 的最小形态）+ 假 configProvider，不触真实 IO/事件存储。
import { describe, expect, it } from 'vitest';
import { buildEvidenceCheckHook } from '../../src/services/kanban-provider.js';
import type { BoardState, Handoff, Task } from '../../src/domain/types.js';
import type { ConfigProvider } from '../../src/services/config-provider.js';

interface ReplayCfg { enabled: boolean; timeoutMs: number; allowPrefixes: string[] }
const replay = (enabled = false): ReplayCfg => ({ enabled, timeoutMs: 1000, allowPrefixes: ['npm test'] });

function fakeConfig(config: { evidenceReplay: ReplayCfg; gates?: { forbidden: string[] } }): ConfigProvider {
  return { getEffective: () => ({ evidenceReplay: config.evidenceReplay, gates: config.gates }) } as unknown as ConfigProvider;
}

function fakeState(input: {
  parents: Array<{ id: string; assignee: string; mode: string }>;
  handoffs: Map<string, Handoff>;
}): BoardState {
  const { parents, handoffs } = input;
  const tasks = new Map(parents.map((p) => [p.id, p]));
  return { tasks, handoffs } as unknown as BoardState;
}

const noopHandoff = (metadata: Record<string, unknown>): Handoff => ({ summary: 'done', metadata, completedAt: 1 });
const dtTask = (parents: string[]): Task => ({ id: 'dt1', parents } as unknown as Task);

describe('buildEvidenceCheckHook（装配路径：delegation 留痕 + issues 三级核验）', () => {
  it('父卡 delegation 声明多包未派子代理 → 返回非 null 且含 delegation 留痕（differs）', async () => {
    const handoffs = new Map<string, Handoff>([
      ['d1', noopHandoff({ delegation: { packages: 2, subagents: 0 } })],
    ]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => state,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({ review_evidence: { issues: [] } }));
    expect(summary).not.toBeNull();
    expect(summary!.results).toHaveLength(1);
    expect(summary!.results[0]!.title).toContain('子代理留痕');
    expect(summary!.results[0]!.state).toBe('differs');
  });

  it('父卡无 delegation → issues 亦空时返回 null（旧语义不回归）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({})]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => state,
    });

    expect(await hook(dtTask(['d1']), noopHandoff({ review_evidence: { issues: [] } }))).toBeNull();
  });

  it('issues 非空且证据文件不可读 + 重放关闭 → 走 could-not-replay 留痕（不执行）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({})]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(false) }),
      snapshot: async () => state,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({
      review_evidence: {
        issues: [{
          severity: 'high', title: 'replay target', resolved: false,
          evidence: { file: '/nonexistent-evidence-file-xyz.txt', command: 'npm test', exit: 0 },
        }],
      },
    }));
    expect(summary).not.toBeNull();
    expect(summary!.results.length).toBeGreaterThanOrEqual(1);
    expect(summary!.results.some((r) => r.state === 'could-not-replay')).toBe(true);
  });

  it('snapshot 抛错 → 非阻塞返回 null（无新 throw）', async () => {
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay() }),
      snapshot: async () => { throw new Error('snapshot boom'); },
    });

    await expect(hook(dtTask(['d1']), noopHandoff({}))).resolves.toBeNull();
  });

  it('注入 exec 走 L3 重放（E9 共用执行器）：onExpiry 之外的调用透传命令/执行目录', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({ worktree_dir: '/wt/feature' })]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const calls: Array<{ command: string; workdir: string }> = [];
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => state,
      exec: () => async (req) => {
        calls.push({ command: req.command, workdir: req.workdir });
        return { exitCode: 0, signal: null, timedOut: false, output: 'PASS', durationMs: 1 };
      },
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({
      review_evidence: {
        issues: [{
          severity: 'high', title: 'replay target', resolved: false,
          evidence: { file: '/nonexistent-evidence-file-xyz.txt', command: 'npm test', exit: 0 },
        }],
      },
    }));
    expect(calls).toEqual([{ command: 'npm test', workdir: '/wt/feature' }]);
    expect(summary!.results.some((r) => r.state === 'matches')).toBe(true);
  });

  it('exec 取不到（null）→ could-not-replay（不阻断）', async () => {
    const handoffs = new Map<string, Handoff>([['d1', noopHandoff({ worktree_dir: '/wt/feature' })]]);
    const state = fakeState({ parents: [{ id: 'd1', assignee: 'd', mode: 'execute' }], handoffs });
    const hook = buildEvidenceCheckHook({
      configProvider: fakeConfig({ evidenceReplay: replay(true) }),
      snapshot: async () => state,
      exec: () => null,
    });

    const summary = await hook(dtTask(['d1']), noopHandoff({
      review_evidence: {
        issues: [{
          severity: 'high', title: 'replay target', resolved: false,
          evidence: { file: '/nonexistent-evidence-file-xyz.txt', command: 'npm test', exit: 0 },
        }],
      },
    }));
    expect(summary!.results.some((r) => r.state === 'could-not-replay')).toBe(true);
  });
});
