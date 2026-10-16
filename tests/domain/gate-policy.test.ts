// tests/domain/gate-policy.test.ts
import { describe, expect, it } from 'vitest';
import { classifySkippedDeclaration, classifyTestFilesDeclaration, deriveGatePlan, resolveDiffBase, branchMatches } from '../../src/domain/gate-policy.js';

const base = { assignee: 'd', mode: 'execute', config: { enabled: true } };
const wt = { worktree_dir: '/wt/x' };

describe('classifySkippedDeclaration（④ 互证）', () => {
  it('diff 不可得 → 保守放行+警报', () => {
    expect(classifySkippedDeclaration(null)).toEqual({ action: 'allow-alarm', reason: expect.stringContaining('diff unavailable') });
  });
  it('diff 含测试文件 → bounce 改声明', () => {
    expect(classifySkippedDeclaration(['src/a.ts', 'tests/a.test.ts']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('改声明 tdd.test_files') });
  });
  it('无测试 + 含代码 → bounce tdd 先行', () => {
    expect(classifySkippedDeclaration(['src/a.ts', 'README.md']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('tdd 先行') });
  });
  it('无测试 + 纯文档/配置 → 放行+警报', () => {
    expect(classifySkippedDeclaration(['README.md', 'config.json']))
      .toEqual({ action: 'allow-alarm', reason: expect.stringContaining('pure docs/config') });
  });
});

describe('classifyTestFilesDeclaration（对称核验）', () => {
  it('diff 不可得 → allow-alarm（不再静默 proceed）', () => {
    expect(classifyTestFilesDeclaration(null))
      .toEqual({ action: 'allow-alarm', reason: expect.stringContaining('diff 基准不可得') });
  });
  it('diff 含测试变更 → proceed', () => {
    expect(classifyTestFilesDeclaration(['tests/a.test.ts'])).toEqual({ action: 'proceed' });
  });
  it('diff 零测试变更 → bounce（拿旧测试交差）', () => {
    expect(classifyTestFilesDeclaration(['src/a.ts']))
      .toEqual({ action: 'bounce', reason: expect.stringContaining('未包含测试文件') });
  });
});

describe('resolveDiffBase（body TARGET_BRANCH 解析）', () => {
  it('命中声明行', () => {
    expect(resolveDiffBase('第一行 TARGET_REPO=/repo\nTARGET_BRANCH=main 其他')).toBe('main');
  });
  it('缺失 → null', () => {
    expect(resolveDiffBase('no marker')).toBeNull();
  });
  it('upstreamBranch（规格卡字段）优先于 body 文本', () => {
    expect(resolveDiffBase('TARGET_BRANCH=bodyb', 'specb')).toBe('specb');
    expect(resolveDiffBase('no marker', 'specb')).toBe('specb');
  });
  it('upstreamBranch 缺失/null → 回落 body 解析（存量兼容）', () => {
    expect(resolveDiffBase('TARGET_BRANCH=main', null)).toBe('main');
    expect(resolveDiffBase('TARGET_BRANCH=main')).toBe('main');
    expect(resolveDiffBase('no marker', null)).toBeNull();
  });
  it('upstreamBranch 白名单拒坏值（旗标注入）→ 忽略并回落 body', () => {
    expect(resolveDiffBase('TARGET_BRANCH=main', '--upload-pack=/x')).toBe('main');
    expect(resolveDiffBase('no marker', '-oProxyCommand=x')).toBeNull();
    expect(resolveDiffBase('no marker', 'bad branch')).toBeNull();
  });
});

describe('deriveGatePlan（核验语义，零执行）', () => {
  const declared = { ...wt, tdd: { runner: 'go-unit', command: 'go test ./...', source: 'Makefile#test', test_files: ['internal/store/store_test.go'] } };
  const sourceOk = { ok: true };
  const hitOk = { match: 'hit-ok' as const, complete: true, sessionId: 'kbn-t1', seq: 12 };
  const plan = (over: Record<string, unknown>) => deriveGatePlan({
    ...base, handoff: { metadata: declared }, diffFiles: ['src/a.ts', 'tests/a.test.go'],
    sourceCheck: sourceOk, sessionCheck: hitOk, ...over,
  } as Parameters<typeof deriveGatePlan>[0]);

  it('gates disabled → silent-skip', () => {
    expect(deriveGatePlan({ ...base, config: { enabled: false }, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: 'gates disabled' });
  });
  it('非 D/execute → silent-skip', () => {
    expect(deriveGatePlan({ assignee: 'dt', mode: 'review-impl', config: { enabled: true }, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: 'not d/execute' });
  });
  it('旧卡无 worktree → silent-skip（兼容红线）', () => {
    expect(deriveGatePlan({ ...base, handoff: { metadata: {} }, diffFiles: ['src/a.ts'] }))
      .toEqual({ kind: 'silent-skip', reason: expect.stringContaining('legacy card') });
  });
  it('tdd.skipped + 纯文档 → alarm-skip 放行', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { skipped: { reason: 'docs' } } } }, diffFiles: ['README.md'] });
    expect(r.kind).toBe('alarm-skip');
  });
  it('tdd.skipped + 含代码 → bounce', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { skipped: { reason: 'docs' } } } }, diffFiles: ['src/a.ts'] });
    expect(r.kind).toBe('bounce');
  });
  it('T7 legacy 卡（无 command/source）→ alarm-skip 留痕放行，不失流也不 bounce', () => {
    const r = deriveGatePlan({ ...base, handoff: { metadata: { ...wt, tdd: { test_files: ['tests/old.test.ts'] } } }, diffFiles: ['src/a.ts'] });
    expect(r).toEqual({ kind: 'alarm-skip', reason: expect.stringContaining('legacy 声明缺 tdd.command/source') });
  });
  it('无 tdd 声明（更老卡）→ alarm-skip（不回退到 bounce）', () => {
    expect(deriveGatePlan({ ...base, handoff: { metadata: wt }, diffFiles: ['src/a.ts'] }).kind).toBe('alarm-skip');
  });
  it('T1 命令含 shell 构造 → bounce（理由=不可核验 + 正确写法指引）', () => {
    const r = plan({ handoff: { metadata: { ...wt, tdd: { command: 'go test ./... && echo ok', source: 'Makefile#test' } } } });
    expect(r.kind).toBe('bounce');
    expect((r as { reason: string }).reason).toContain('不可核验');
    expect((r as { reason: string }).reason).toContain('拆成单条 argv 命令');
  });
  it('test_files 路径违规（含 .. 段/元字符）→ bounce', () => {
    expect(plan({ handoff: { metadata: { ...wt, tdd: { ...(declared.tdd as object), test_files: ['../esc.ts'] } } } }).kind).toBe('bounce');
    expect(plan({ handoff: { metadata: { ...wt, tdd: { ...(declared.tdd as object), test_files: ['a;git push'] } } } }).kind).toBe('bounce');
  });
  it('T2/T3 source 锚不成立 → bounce（理由=命令出处不可证实，带期望/实际）', () => {
    const r = plan({ sourceCheck: { ok: false, reason: "source 文件不可读：期望 /wt/x/Makefile（worktree /wt/x 内的 'Makefile'）" } });
    expect(r).toEqual({ kind: 'bounce', reason: expect.stringContaining('命令出处不可证实') });
    expect((r as { reason: string }).reason).toContain('/wt/x/Makefile');
  });
  it('source 核验事实缺失 → alarm-skip（不阻断）', () => {
    expect(plan({ sourceCheck: null }).kind).toBe('alarm-skip');
  });
  it('T4/T12 会话命中且无失败标记 → verify（含命令/出处/会话证据）', () => {
    const r = plan({});
    expect(r).toEqual({
      kind: 'verify',
      checks: {
        command: 'go test ./...', source: 'Makefile#test', runner: 'go-unit',
        testFiles: ['internal/store/store_test.go'], sessionId: 'kbn-t1', seq: 12,
      },
    });
  });
  it('T5b 命中但执行失败 → bounce（禁止把失败执行当通过）', () => {
    const r = plan({ sessionCheck: { match: 'hit-failed', complete: true, sessionId: 'kbn-t1', seq: 12, note: '结果带失败标记（result seq 13）' } });
    expect(r.kind).toBe('bounce');
    expect((r as { reason: string }).reason).toContain('kbn-t1');
    expect((r as { reason: string }).reason).toContain('seq 12');
  });
  it('T5 全树可读且确无该命令 → bounce（理由含会话 id）', () => {
    const r = plan({ sessionCheck: { match: 'none', complete: true, sessionId: 'kbn-t1' } });
    expect(r.kind).toBe('bounce');
    expect((r as { reason: string }).reason).toContain('无命令');
    expect((r as { reason: string }).reason).toContain('kbn-t1');
  });
  it('T6 会话核验不可得 / 树不完整且无命中 → alarm-skip（不得误 bounce）', () => {
    expect(plan({ sessionCheck: null }).kind).toBe('alarm-skip');
    expect(plan({ sessionCheck: { match: 'none', complete: false, sessionId: 'kbn-t1' } }).kind).toBe('alarm-skip');
  });
  it('diff 不可得不再阻断核验（仅 tdd.skipped 分支受影响）', () => {
    expect(plan({ diffFiles: null }).kind).toBe('verify');
  });
});

describe('branchMatches（⑦ 保留函数）', () => {
  it('真值表', () => {
    expect(branchMatches('feature/x', 'feature/x')).toBe(true);
    expect(branchMatches('main', 'feature/x')).toBe(false);
    expect(branchMatches(null, 'feature/x')).toBe(false);
    expect(branchMatches('feature/x', '')).toBe(false);
  });
});
