import { describe, it, expect, vi } from 'vitest';
import { buildOcrReviewTool, type OcrToolClock } from '../../src/tools/ocr-review-tools.js';
import { runOcr, type OcrRunResult } from '../../src/services/ocr-cli.js';

type RunOpts = Parameters<typeof runOcr>[1];

const fakeRun = (impl: (args: string[], opts: RunOpts) => Promise<OcrRunResult>) =>
  vi.fn(impl) as unknown as typeof runOcr;

function baseDeps(over: Partial<Parameters<typeof buildOcrReviewTool>[0]> = {}) {
  const runOcrFn = fakeRun(async (args) => {
    if (args[0] === 'delegate' && args[1] === 'preview') return { stdout: previewJson, stderr: '' };
    if (args[0] === 'review') return { stdout: '{"status":"completed","comments":[]}', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  return {
    runOcrFn,
    probeFn: vi.fn(async () => ({ installed: true, version: 'ocr 1.0.0', binPath: '/usr/local/bin/ocr' })),
    managedReadyFn: vi.fn(() => true),
    cwd: () => '/ws/repo',
    ...over,
  };
}

function toolOf(deps: ReturnType<typeof baseDeps>) {
  return buildOcrReviewTool(deps) as unknown as {
    name: string;
    // defineTool 把 parameters 编译为 JSON Schema：{ type:'object', properties:{...}, required:[...] }
    parameters: { properties: Record<string, { description?: string }> };
    execute(args: Record<string, unknown>, exec?: unknown): Promise<string>;
  };
}

/** 手动时钟：测试不真实等待 30s/3min/15min。 */
function manualClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { due: number; every: number; fn: () => void }>();
  return {
    now: () => now,
    setInterval(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { due: now + ms, every: ms, fn });
      return id;
    },
    clearInterval(handle: unknown) {
      timers.delete(handle as number);
    },
    advance(ms: number) {
      now += ms;
      for (const t of [...timers.values()]) {
        if (t.due <= now) {
          t.due = now + t.every;
          t.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}

// 与 ocr CLI delegate preview 真实 JSON schema 同构（reviewable_files/excluded_files/exclude_reason）
const previewJson = JSON.stringify({
  mode: 'range',
  reviewable_files: [{ path: 'src/a.ts', status: 'modified' }],
  excluded_files: [{ path: 'lib/x.js', status: 'modified', exclude_reason: 'ignored' }],
  merge_base: 'abc123',
});

describe('ocr_review tool', () => {
  it('binds preview to the delivered range unless the reviewer explicitly selects a ref', async () => {
    const deps = baseDeps({ deliveryRange: repo => repo === '/ws/repo' ? { from: 'base', to: 'delivered' } : undefined });
    const tool = toolOf(deps);
    await tool.execute({ sub: 'preview' });
    await tool.execute({ sub: 'preview', commit: 'other' });
    await tool.execute({ sub: 'preview', repo: '/other' });
    const calls = vi.mocked(deps.runOcrFn).mock.calls;
    expect(calls[0]![0]).toContain('base');
    expect(calls[0]![0]).toContain('delivered');
    expect(calls[1]![0]).toContain('other');
    expect(calls[1]![0]).not.toContain('base');
    expect(calls[2]![0]).not.toContain('delivered');
  });

  it('hands an excluded-only or malformed preview to independent review and releases the scope', async () => {
    let stdout = JSON.stringify({ mode: 'commit', reviewable_files: [], excluded_files: [{path: 'tests/logic.any', exclude_reason: 'default_path'}] });
    const run = vi.fn(async (args: string[]) => ({ stdout: args[0] === 'review' ? '{"status":"completed","comments":[]}' : stdout, stderr: '' }));
    const tool = toolOf(baseDeps({runOcrFn: fakeRun(run)}));
    const request = { sub: 'managed', commit: 'aabb' };
    expect(JSON.parse(await tool.execute(request))).toMatchObject({ status: 'degraded', next: ['diff'],
      excluded: [{ path: 'tests/logic.any' }], guidance: expect.stringContaining('diff') });
    stdout = 'invalid preview';
    expect(JSON.parse(await tool.execute(request))).toMatchObject({ status: 'degraded', next: ['diff'] });
    expect(run).toHaveBeenCalledTimes(2);
    stdout = previewJson;
    expect(JSON.parse(await tool.execute(request)).status).toBe('completed');
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('separates distinct commits while coalescing a duplicate commit', async () => {
    const pending: Array<(r: OcrRunResult) => void> = [];
    const t = toolOf(baseDeps({ runOcrFn: fakeRun(() => new Promise<OcrRunResult>(resolve => pending.push(resolve))) }));
    const first = t.execute({ sub: 'preview', commit: 'aa' });
    const other = t.execute({ sub: 'preview', commit: 'bb' });
    try {
      expect(JSON.parse(await t.execute({ sub: 'preview', commit: 'aa' })).status).toBe('running');
      expect(pending).toHaveLength(2);
    } finally {
      for (const finish of pending) finish({ stdout: previewJson, stderr: '' });
      await Promise.all([first, other]);
    }
  });

  it('directs a missing CLI to ordinary review without retrying OCR commands', async () => {
    const deps = baseDeps({ probeFn: vi.fn(async () => ({ installed: false, version: '', binPath: null })) });
    const result = JSON.parse(await toolOf(deps).execute({ sub: 'preview' })) as { next: string[]; guidance: string };
    expect(result.next).not.toContain('preview');
    expect(result.next).not.toContain('rule');
    expect(result.guidance).toContain('diff');
    expect(result.guidance).toContain('OCR');
  });
  it('detects a missing CLI before suggesting delegated OCR for degraded capability', async () => {
    const deps = baseDeps({ ocrMode: () => 'degraded', probeFn: vi.fn(async () => ({ installed: false, version: '', binPath: null })) });
    const result = JSON.parse(await toolOf(deps).execute({ sub: 'managed' })) as { reason: string; next: string[] };
    expect(result.reason).toBe('ocr-not-installed');
    expect(result.next).toEqual(['diff']);
  });
  it('directs review to independent evidence when OCR preview fails', async () => {
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: '', stderr: '', error: 'review engine failed' })) });
    const result = JSON.parse(await toolOf(deps).execute({ sub: 'preview', repo: '/ws/repo' })) as { error: string; guidance?: string };
    expect(result.error).toContain('review engine failed');
    expect(result.guidance).toContain('diff');
    expect(result.guidance).toContain('证据');
  });
  it('does not start managed OCR after its scope preview fails', async () => {
    const run = fakeRun(async () => ({ stdout: '', stderr: '', error: 'preview failed' }));
    const result = JSON.parse(await toolOf(baseDeps({ runOcrFn: run })).execute({ sub: 'managed', from: 'main' })) as { status: string; guidance: string };
    expect(result.status).toBe('degraded');
    expect(result.guidance).toContain('diff');
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('工具名 ocr_review', () => {
    expect(toolOf(baseDeps()).name).toBe('ocr_review');
  });

  it('schema 含 background 参数（业务上下文说明）', () => {
    const def = toolOf(baseDeps());
    expect(def.parameters.properties.background).toBeDefined();
    expect(def.parameters.properties.background?.description).toContain('业务上下文');
  });

  it('probe 未安装 → degraded 引导直接审查，不调 runOcr', async () => {
    for (const sub of ['preview', 'rule', 'managed']) {
      const deps = baseDeps({ probeFn: vi.fn(async () => ({ installed: false, version: '', binPath: null })) });
      const t = toolOf(deps);
      const parsed = JSON.parse(await t.execute({ sub })) as { status: string; reason: string; next: string[]; guidance: string };
      expect(parsed.status).toBe('degraded');
      expect(parsed.reason).toBe('ocr-not-installed');
      expect(parsed.next).toEqual(['diff']);
      expect(parsed.guidance).toContain('@alibaba-group/open-code-review@1.13.1');
      expect(parsed.guidance).toContain('目标仓库');
      expect(deps.runOcrFn).not.toHaveBeenCalled();
    }
  });

  it('managed 且托管未就绪 → degraded 引导，不执行 runOcr', async () => {
    const deps = baseDeps({ managedReadyFn: vi.fn(() => false) });
    const t = toolOf(deps);
    const out = await t.execute({ sub: 'managed', commit: 'abc' });
    const parsed = JSON.parse(out) as { status: string; reason: string; guidance: string };
    expect(parsed.status).toBe('degraded');
    expect(parsed.reason).toBe('managed-not-configured');
    expect(parsed.guidance).toContain('托管模式未配置 LLM');
    expect(parsed.guidance).toContain("sub='preview'");
    expect(deps.runOcrFn).not.toHaveBeenCalled();
  });

  it('能力快照为 degraded → 确认 CLI 后不运行 managed；preview 仍可执行', async () => {
    const deps = baseDeps({ ocrMode: () => 'degraded' });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'managed', from: 'main' })) as { status: string; reason: string; next: string[] };
    expect(parsed.status).toBe('degraded');
    expect(parsed.reason).toBe('capability-degraded');
    expect(parsed.next).toEqual(['preview', 'rule', 'diff']);
    expect(deps.probeFn).toHaveBeenCalledTimes(1);
    expect(deps.runOcrFn).not.toHaveBeenCalled();
    const preview = JSON.parse(await t.execute({ sub: 'preview', repo: '/ws/repo' })) as { mode: string };
    expect(preview.mode).toBe('range');
    expect(deps.runOcrFn).toHaveBeenCalledTimes(1);
  });

  it('sub 非三枚举 → 抛错且不调 runOcr', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    await expect(t.execute({ sub: 'bogus' })).rejects.toThrow(/sub/);
    expect(deps.runOcrFn).not.toHaveBeenCalled();
  });

  it('rule 无 paths 或空数组 → 抛错', async () => {
    const t = toolOf(baseDeps());
    await expect(t.execute({ sub: 'rule' })).rejects.toThrow(/paths/);
    await expect(t.execute({ sub: 'rule', paths: [] })).rejects.toThrow(/paths/);
  });

  it('managed 无 commit 且无 from → 抛错；有 from → 放行（先 preview 再 review）', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    await expect(t.execute({ sub: 'managed' })).rejects.toThrow(/commit|from/);
    await expect(t.execute({ sub: 'managed', from: 'main' })).resolves.toBeDefined();
    expect(deps.runOcrFn).toHaveBeenCalledTimes(2);
  });

  it('preview：按 buildOcrArgs 构参并以 cwd 注入 + timeoutMs 120000 调 runOcr', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    await t.execute({ sub: 'preview', repo: '/ws/repo', from: 'main', to: 'feature' });
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'preview', '--format', 'json', '--from', 'main', '--to', 'feature', '--repo', '/ws/repo'],
      expect.objectContaining({ cwd: '/ws/repo', timeoutMs: 120000 }),
    );
  });

  // 目标仓库解析（2026-09-23）：不传 repo → 用当前会话工作目录
  // （exec.agent.session.header.cwd，dsh-session SessionHeader.cwd），并把它作为子进程 cwd。
  it('无 repo 参数 → 用会话工作目录（exec.agent.session.header.cwd），并作为 runOcr 的 cwd', async () => {
    const deps = baseDeps();
    delete (deps as { cwd?: () => string }).cwd;
    const t = toolOf(deps);
    await t.execute({ sub: 'preview', from: 'main' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/sess/repo' } } } });
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'preview', '--format', 'json', '--from', 'main', '--repo', '/sess/repo'],
      expect.objectContaining({ cwd: '/sess/repo', timeoutMs: 120000 }),
    );
  });

  it('configured delivery cwd wins over the chain-workspace session header', async () => {
    const deps = baseDeps({ cwd: () => '/bound/main-worktree' });
    const t = toolOf(deps);
    await t.execute({ sub: 'preview', from: 'main' }, { agent: { session: { header: { agentPreset: 'kanban-dt', cwd: '/chain/workspace' } } } });
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'preview', '--format', 'json', '--from', 'main', '--repo', '/bound/main-worktree'],
      expect.objectContaining({ cwd: '/bound/main-worktree' }),
    );
  });

  it('显式 repo 优先于会话工作目录（跨仓库评审，如临时 clone）', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    await t.execute({ sub: 'preview', repo: '/other/repo' }, { agent: { session: { header: { agentPreset: 'swarm', cwd: '/sess/repo' } } } });
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'preview', '--format', 'json', '--repo', '/other/repo'],
      expect.objectContaining({ cwd: '/other/repo' }),
    );
  });

  it('会话 cwd 与会话 header 均缺 → fail-loud，绝不回退插件进程 cwd', async () => {
    const deps = baseDeps();
    delete (deps as { cwd?: () => string }).cwd;
    const t = toolOf(deps);
    await expect(t.execute({ sub: 'preview' })).rejects.toThrow(/repo/);
    // 顶层主会话身份用于放行 caller 解析；缺 cwd 仍须在仓库解析处 fail-loud。
    await expect(t.execute({ sub: 'preview' }, { agent: { session: { header: { agentPreset: 'swarm' } } } })).rejects.toThrow(/repo/);
    expect(deps.runOcrFn).not.toHaveBeenCalled();
  });

  it('managed：timeoutMs 480000 且恒带 --audience agent、透传 --background', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    await t.execute({ sub: 'managed', from: 'main', background: '业务上下文' });
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['review', '--from', 'main', '--format', 'json', '--audience', 'agent', '--background', '业务上下文', '--repo', '/ws/repo'],
      expect.objectContaining({ cwd: '/ws/repo', timeoutMs: 480000 }),
    );
  });

  it('preview：runOcr error 且有 stdout → 不抛错，部分结果附 error 摘要（stderr 截 500）', async () => {
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: previewJson, stderr: 'x'.repeat(600) + 'TAIL', error: 'exit-2' })) });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'preview' })) as Record<string, unknown>;
    expect(parsed.mode).toBe('range');
    expect(parsed.files).toHaveLength(1);
    const errText = String(parsed.error);
    expect(errText).toContain('exit-2');
    expect(errText).toContain('x'.repeat(500));
    expect(errText.includes('x'.repeat(600))).toBe(false);
  });

  it('preview：runOcr error 且无 stdout → 不抛错，返回兜底对象附 error', async () => {
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: '', stderr: '', error: 'ocr-not-installed' })) });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'preview' })) as Record<string, unknown>;
    expect(parsed).toMatchObject({ mode: 'unknown', files: [], excluded: [], mergeBase: null, error: 'ocr-not-installed', guidance: expect.stringContaining('diff') });
  });

  it('rule：runOcr error → 返回 {error} 摘要 JSON，非空串且不抛错', async () => {
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: '', stderr: 'boom', error: 'exit-1' })) });
    const t = toolOf(deps);
    const out = await t.execute({ sub: 'rule', paths: ['src/a.ts'] });
    const parsed = JSON.parse(out) as { error: string };
    expect(parsed.error).toContain('exit-1');
    expect(parsed.error).toContain('boom');
    expect(parsed.error.length).toBeGreaterThan(0);
  });

  it('preview：解析归一化 JSON（merge_base→mergeBase），少量文件不带 suggestion', async () => {
    const deps = baseDeps();
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'preview' })) as Record<string, unknown>;
    expect(parsed).toEqual({ mode: 'range', files: [{ path: 'src/a.ts', status: 'modified' }], excluded: [{ path: 'lib/x.js', reason: 'ignored' }], mergeBase: 'abc123' });
    expect(parsed).not.toHaveProperty('suggestion');
    expect(parsed).not.toHaveProperty('error');
  });

  it('preview：文件数超阈值（51>50）→ 附 suggestion 建议托管模式', async () => {
    const many = JSON.stringify({ mode: 'range', reviewable_files: Array.from({ length: 51 }, (_, i) => ({ path: `f${i}.ts`, status: 'added' })), excluded_files: [], merge_base: 'm' });
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: many, stderr: '' })) });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'preview' })) as { files: unknown[]; suggestion?: string };
    expect(parsed.files).toHaveLength(51);
    expect(parsed.suggestion).toContain('N>50');
  });

  it('rule：原样返回 stdout 截 8000 字符', async () => {
    const long = 'r'.repeat(9000);
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: long, stderr: '' })) });
    const t = toolOf(deps);
    const out = await t.execute({ sub: 'rule', paths: ['src/a.ts'] });
    expect(out).toHaveLength(8000);
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'rule', 'src/a.ts', '--repo', '/ws/repo'],
      expect.objectContaining({ cwd: '/ws/repo', timeoutMs: 120000 }),
    );
  });

  it('managed：归一化 findings JSON（content→message 等字段归一）', async () => {
    const deps = baseDeps({
      runOcrFn: fakeRun(async (args) => (args[0] === 'review'
        ? { stdout: JSON.stringify({ status: 'completed', comments: [{ path: 'a.ts', line: 3, severity: 'warn', content: 'fix this' }] }), stderr: '' }
        : { stdout: previewJson, stderr: '' })),
    });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'managed', commit: 'abc' })) as { status: string; comments: Array<{ path: string; line: number; severity: string; message: string }> };
    expect(parsed.status).toBe('completed');
    expect(parsed.comments).toEqual([{ path: 'a.ts', line: 3, severity: 'warn', message: 'fix this' }]);
  });

  it('managed：status 非 completed 且 runOcr 有 error → 报告附 message', async () => {
    const deps = baseDeps({
      runOcrFn: fakeRun(async (args) => (args[0] === 'review'
        ? { stdout: '{"status":"failed","comments":[]}', stderr: '', error: 'ocr exited 1' }
        : { stdout: previewJson, stderr: '' })),
    });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'managed', from: 'main' })) as { status: string; message?: string };
    expect(parsed.status).toBe('failed');
    expect(parsed.message).toBe('ocr exited 1');
  });

  it('managed：status completed 即使有 error 也不附 message（AND 语义）', async () => {
    const deps = baseDeps({
      runOcrFn: fakeRun(async (args) => (args[0] === 'review'
        ? { stdout: '{"status":"completed","comments":[]}', stderr: '', error: 'warn-noise' }
        : { stdout: previewJson, stderr: '' })),
    });
    const t = toolOf(deps);
    const parsed = JSON.parse(await t.execute({ sub: 'managed', commit: 'abc' })) as Record<string, unknown>;
    expect(parsed.status).toBe('completed');
    expect(parsed).not.toHaveProperty('message');
  });

  it('cancel：exec.signal abort → 返回 cancelled（不抛错）并写 task comment', async () => {
    let started!: () => void;
    const ready = new Promise<void>((r) => { started = r; });
    const commentTask = vi.fn(async () => {});
    const deps = baseDeps({
      getCaller: () => ({ actor: 'dt', boundTaskId: 'task-1' }),
      commentTask,
      runOcrFn: fakeRun((_args, opts) => {
        started();
        return new Promise<OcrRunResult>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve({ stdout: '', stderr: '', status: 'cancelled' }));
        });
      }),
    });
    const controller = new AbortController();
    const p = toolOf(deps).execute({ sub: 'preview', repo: '/ws/repo' }, { signal: controller.signal });
    await ready;
    controller.abort();
    const parsed = JSON.parse(await p) as { status: string };
    expect(parsed.status).toBe('cancelled');
    expect(commentTask).toHaveBeenCalledWith('task-1', expect.stringContaining('ocr-cancel'));
  });

  it('cancel：无 task 绑定时跳过 comment 并在结果留痕', async () => {
    let started!: () => void;
    const ready = new Promise<void>((r) => { started = r; });
    const commentTask = vi.fn(async () => {});
    const deps = baseDeps({
      getCaller: () => ({ actor: 'dt' }),
      commentTask,
      runOcrFn: fakeRun((_args, opts) => {
        started();
        return new Promise<OcrRunResult>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve({ stdout: '', stderr: '', status: 'cancelled' }));
        });
      }),
    });
    const controller = new AbortController();
    const p = toolOf(deps).execute({ sub: 'preview', repo: '/ws/repo' }, { signal: controller.signal });
    await ready;
    controller.abort();
    const parsed = JSON.parse(await p) as { status: string; commentSkipped: string };
    expect(parsed.status).toBe('cancelled');
    expect(parsed.commentSkipped).toBe('no-task-context');
    expect(commentTask).not.toHaveBeenCalled();
  });

  it('lock：同 key 第二次立即返回 running 且不重复 spawn；不同 key 不互斥；TTL 过期可重入', async () => {
    const clock: OcrToolClock = manualClock();
    const pending: Array<(r: OcrRunResult) => void> = [];
    const deps = baseDeps({
      clock,
      runOcrFn: fakeRun((args) => {
        if (args[0] === 'delegate') return Promise.resolve({ stdout: previewJson, stderr: '' });
        return new Promise<OcrRunResult>((resolve) => pending.push(resolve));
      }),
    });
    const t = toolOf(deps);
    const first = t.execute({ sub: 'managed', from: 'main' });
    const second = JSON.parse(await t.execute({ sub: 'managed', from: 'main' })) as { status: string; startedAt: number };
    expect(second.status).toBe('running');
    expect(typeof second.startedAt).toBe('number');
    const other = t.execute({ sub: 'managed', from: 'release' });
    // 同 key 只 spawn 一次 review；不同 key 再 spawn 一次
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    (clock as unknown as { advance: (ms: number) => void }).advance(15 * 60 * 1000 + 1);
    const third = t.execute({ sub: 'managed', from: 'main' });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    for (const resolve of pending) resolve({ stdout: '{"status":"completed","comments":[]}', stderr: '' });
    await Promise.all([first, other, third]);
  });

  it('range：预览 >20 文件 → 返回前 20 个文件 + 缩小范围建议，不 spawn managed', async () => {
    const many = JSON.stringify({
      mode: 'range',
      reviewable_files: Array.from({ length: 31 }, (_, i) => ({ path: `f${i}.ts`, status: 'added', insertions: 1, deletions: 0 })),
      excluded_files: [],
      merge_base: 'm',
    });
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: many, stderr: '' })) });
    const parsed = JSON.parse(await toolOf(deps).execute({ sub: 'managed', from: 'main' })) as {
      status: string; files: unknown[]; fileCount: number; lines: number; suggestion: string;
    };
    expect(parsed.status).toBe('scope-too-large');
    expect(parsed.files).toHaveLength(20);
    expect(parsed.fileCount).toBe(31);
    expect(parsed.suggestion).toContain('缩小');
    expect(deps.runOcrFn).toHaveBeenCalledTimes(1);
    expect(deps.runOcrFn).toHaveBeenCalledWith(
      ['delegate', 'preview', '--format', 'json', '--from', 'main', '--repo', '/ws/repo'],
      expect.objectContaining({ cwd: '/ws/repo', timeoutMs: 120000 }),
    );
  });

  it('range：预览 >800 行 → 引导缩小范围，不 spawn managed', async () => {
    const big = JSON.stringify({
      mode: 'range',
      reviewable_files: [{ path: 'a.ts', status: 'modified', insertions: 500, deletions: 301 }],
      excluded_files: [],
      total_insertions: 500,
      total_deletions: 301,
      merge_base: 'm',
    });
    const deps = baseDeps({ runOcrFn: fakeRun(async () => ({ stdout: big, stderr: '' })) });
    const parsed = JSON.parse(await toolOf(deps).execute({ sub: 'managed', from: 'main' })) as { status: string; lines: number };
    expect(parsed.status).toBe('scope-too-large');
    expect(parsed.lines).toBe(801);
    expect(deps.runOcrFn).toHaveBeenCalledTimes(1);
  });

  it('progress：30s 心跳透传 tool/progress（filesRead/requests）', async () => {
    const events: Array<{ type: string; filesRead: number; requests: number; sub: string }> = [];
    let started!: () => void;
    const ready = new Promise<void>((r) => { started = r; });
    let captured: RunOpts | undefined;
    let finish!: (r: OcrRunResult) => void;
    const deps = baseDeps({
      clock: manualClock(),
      emitProgress: (e) => events.push(e),
      runOcrFn: fakeRun((_args, opts) => {
        captured = opts;
        started();
        return new Promise<OcrRunResult>((resolve) => { finish = resolve; });
      }),
    });
    const p = toolOf(deps).execute({ sub: 'preview', repo: '/ws/repo' });
    await ready;
    captured?.onProgress?.({ filesRead: 2, requests: 1, elapsedMs: 30000, bytes: 64 });
    expect(events).toEqual([{
      type: 'tool/progress', tool: 'ocr_review', sub: 'preview', repo: '/ws/repo',
      filesRead: 2, requests: 1, elapsedMs: 30000, bytes: 64,
    }]);
    finish({ stdout: previewJson, stderr: '' });
    await p;
  });

  it('progress：3 分钟无 progress → watchdog 判超时并取消子进程', async () => {
    const clock = manualClock();
    let started!: () => void;
    const ready = new Promise<void>((r) => { started = r; });
    const deps = baseDeps({
      clock,
      runOcrFn: fakeRun((_args, opts) => {
        started();
        return new Promise<OcrRunResult>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve({ stdout: '', stderr: '', status: 'cancelled' }));
        });
      }),
    });
    const p = toolOf(deps).execute({ sub: 'preview', repo: '/ws/repo' });
    await ready;
    clock.advance(3 * 60 * 1000);
    const parsed = JSON.parse(await p) as { status: string; reason: string };
    expect(parsed.status).toBe('timeout');
    expect(parsed.reason).toBe('no-progress-3min');
  });
});
