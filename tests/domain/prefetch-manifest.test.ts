import { describe, it, expect } from 'vitest';
import { validatePrefetchManifest, normalizePrefetchManifest } from '../../src/domain/prefetch-manifest.js';

const validManifest = {
  repo: { localPath: '/ws/repo', remoteUrl: 'http://x/r.git', branch: 'main', dirtyFiles: ['a.ts'] },
  files: [
    { path: 'README.md', expected: 'exists' },
    { path: 'src/old.ts', expected: 'absent' },
    { path: 'src/config.ts', expected: 'content-hash', note: 'abc123' },
  ],
};

describe('validatePrefetchManifest', () => {
  it('accepts a well-formed manifest', () => {
    expect(validatePrefetchManifest(validManifest)).toEqual([]);
  });
  it('rejects non-object', () => {
    expect(validatePrefetchManifest('x')).not.toEqual([]);
    expect(validatePrefetchManifest(null)).not.toEqual([]);
  });
  it('requires repo.localPath non-empty string', () => {
    expect(validatePrefetchManifest({ ...validManifest, repo: { ...validManifest.repo, localPath: '  ' } }).some((e) => e.includes('manifest.repo.localPath required'))).toBe(true);
  });
  it('requires repo.dirtyFiles array', () => {
    expect(validatePrefetchManifest({ ...validManifest, repo: { ...validManifest.repo, dirtyFiles: 'x' } })).toContain('manifest.repo.dirtyFiles must be an array');
  });
  it('requires files array with path and expected enum', () => {
    expect(validatePrefetchManifest({ ...validManifest, files: [] })).toEqual([]);
    expect(validatePrefetchManifest({ ...validManifest, files: [{ path: 'x', expected: 'bogus' }] }).some((e) => e.includes('manifest.files[].expected'))).toBe(true);
    expect(validatePrefetchManifest({ ...validManifest, files: [{ path: '  ', expected: 'exists' }] }).some((e) => e.includes('manifest.files[].path'))).toBe(true);
  });
  it('requires note for content-hash', () => {
    expect(validatePrefetchManifest({ ...validManifest, files: [{ path: 'x', expected: 'content-hash' }] }).some((e) => e.includes('manifest.files[].note'))).toBe(true);
  });
  it('aggregates identical files[] violations with ×N count（26 条同文错误墙 → 1 条，2026-09-21 案例）', () => {
    const files = Array.from({ length: 26 }, (_, i) => ({ path: `f${i}.ts`, expected: 'modify' }));
    const errs = validatePrefetchManifest({ ...validManifest, files });
    const expectedErrs = errs.filter((e) => e.includes('manifest.files[].expected'));
    expect(expectedErrs).toHaveLength(1);
    expect(expectedErrs[0]).toContain('got: "modify"');
    expect(expectedErrs[0]).toContain('×26');
  });
  it('keeps distinct violations separate（不同 got 值不合并不改序）', () => {
    const errs = validatePrefetchManifest({ ...validManifest, files: [{ path: 'a', expected: 'modify' }, { path: 'b', expected: 'create' }, { path: 'c', expected: 'exists' }] });
    expect(errs.filter((e) => e.includes('manifest.files[].expected'))).toEqual([
      'manifest.files[].expected (got: "modify")',
      'manifest.files[].expected (got: "create")',
    ]);
  });
  it('findings 缺省合法（可选段，旧清单兼容）', () => {
    expect(validatePrefetchManifest(validManifest)).toEqual([]);
  });
  it('accepts a findings entry with verbatim evidence anchor', () => {
    expect(validatePrefetchManifest({
      ...validManifest,
      findings: [{ question: '状态枚举在哪定义', conclusion: 'src/types.ts 定义 STATUS', evidence: [{ path: 'src/types.ts', lines: '12-18', excerpt: 'export type STATUS = ...' }] }],
    })).toEqual([]);
  });
  it('空 evidence 合法（表仓库中确认不到），但 question/conclusion 必须非空', () => {
    expect(validatePrefetchManifest({ ...validManifest, findings: [{ question: 'q', conclusion: '仓库中未找到', evidence: [] }] })).toEqual([]);
    const errs = validatePrefetchManifest({ ...validManifest, findings: [{ question: '  ', conclusion: '', evidence: [] }] });
    expect(errs.some((e) => e.includes('manifest.findings[0].question'))).toBe(true);
    expect(errs.some((e) => e.includes('manifest.findings[0].conclusion'))).toBe(true);
  });
  it('rejects findings 非数组 / evidence 非数组', () => {
    expect(validatePrefetchManifest({ ...validManifest, findings: {} }).some((e) => e.includes('manifest.findings must be an array'))).toBe(true);
    expect(validatePrefetchManifest({
      ...validManifest,
      findings: [{ question: 'q', conclusion: 'c', evidence: 'x' }],
    }).some((e) => e.includes('manifest.findings[0].evidence must be an array'))).toBe(true);
  });
  it('rejects empty excerpt（概括不算证据）与非法 lines', () => {
    const base = { question: 'q', conclusion: 'c' };
    const noExcerpt = validatePrefetchManifest({
      ...validManifest,
      findings: [{ ...base, evidence: [{ path: 'src/a.ts', excerpt: '   ' }] }],
    });
    expect(noExcerpt.some((e) => e.includes('must be verbatim source text'))).toBe(true);
    const badLines = validatePrefetchManifest({
      ...validManifest,
      findings: [{ ...base, evidence: [{ path: 'src/a.ts', lines: '12~28', excerpt: 'x' }] }],
    });
    expect(badLines.some((e) => e.includes('lines must be "12" or "12-28"'))).toBe(true);
    const badPath = validatePrefetchManifest({
      ...validManifest,
      findings: [{ ...base, evidence: [{ path: ' ', excerpt: 'x' }] }],
    });
    expect(badPath.some((e) => e.includes('evidence[0].path'))).toBe(true);
  });
});

describe('normalizePrefetchManifest（机械纠偏，不赌整批成败）', () => {
  const base = {
    repo: { localPath: '/ws/repo', dirtyFiles: [] },
    files: [{ path: 'src/a.ts', expected: 'exists' }],
  };
  const finding = (evidence: unknown[]) => ({ question: 'q', conclusion: 'c', evidence });

  it('逗号行号拆成多条 evidence，每条都合法', () => {
    const { manifest, degraded } = normalizePrefetchManifest({
      ...base,
      findings: [finding([{ path: 'src/a.ts', lines: '147,151,154', excerpt: 'x' }])],
    });
    expect(manifest.findings![0]!.evidence.map((e) => e.lines)).toEqual(['147', '151', '154']);
    expect(validatePrefetchManifest(manifest)).toEqual([]);
    expect(degraded).toEqual([]);
  });

  it('非数字行号只丢 lines，保留 path + excerpt（不判死刑）', () => {
    const { manifest, degraded } = normalizePrefetchManifest({
      ...base,
      findings: [finding([{ path: 'src/a.ts', lines: 'ls -la', excerpt: 'x' }])],
    });
    expect(manifest.findings![0]!.evidence).toEqual([{ path: 'src/a.ts', excerpt: 'x' }]);
    expect(validatePrefetchManifest(manifest)).toEqual([]);
    expect(degraded.join(' ')).toContain('lines dropped');
  });

  it('命令串当 path 的 evidence 被丢弃并留痕', () => {
    const { manifest, degraded } = normalizePrefetchManifest({
      ...base,
      findings: [finding([
        { path: 'ls -la', excerpt: 'x' },
        { path: 'src/real.ts', lines: '3', excerpt: 'y' },
      ])],
    });
    expect(manifest.findings![0]!.evidence).toEqual([{ path: 'src/real.ts', lines: '3', excerpt: 'y' }]);
    expect(validatePrefetchManifest(manifest)).toEqual([]);
    expect(degraded.join(' ')).toContain('non-path');
  });

  it('空 excerpt 的 evidence 被丢弃，finding 仍保留（可为空 evidence）', () => {
    const { manifest, degraded } = normalizePrefetchManifest({
      ...base,
      findings: [finding([{ path: 'src/a.ts', excerpt: '   ' }])],
    });
    expect(manifest.findings![0]!.evidence).toEqual([]);
    expect(validatePrefetchManifest(manifest)).toEqual([]);
    expect(degraded.join(' ')).toContain('empty excerpt');
  });

  it('files 非法 expected 只丢该条，不拖垮整份 manifest', () => {
    const { manifest, degraded } = normalizePrefetchManifest({
      ...base,
      files: [{ path: 'src/a.ts', expected: 'bogus' }, { path: 'src/b.ts', expected: 'exists' }],
    });
    expect(manifest.files).toEqual([{ path: 'src/b.ts', expected: 'exists' }]);
    expect(validatePrefetchManifest(manifest)).toEqual([]);
    expect(degraded.join(' ')).toContain('invalid expected');
  });

  it('纠偏后仍缺 repo.localPath → 校验失败（结构性错误不猜）', () => {
    const { manifest } = normalizePrefetchManifest({ files: [] });
    expect(validatePrefetchManifest(manifest).some((e) => e.includes('repo.localPath'))).toBe(true);
  });
});
