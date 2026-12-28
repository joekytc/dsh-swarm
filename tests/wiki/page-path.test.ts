// tests/wiki/page-path.test.ts
import { describe, it, expect } from 'vitest';
import { isTemporaryChecklistRef, isAllowedWikiPagePath, isAllowedRepoEvidencePagePath, isLearningsPath, buildChecklistSlug, KB_PAGE_NAMESPACES_HINT, assertAllowedWikiPagePath, parseTrustedPlanningKbPageUrl } from '../../src/wiki/page-path.js';

it('accepts Windows temporary checklist references only directly under their root', () => {
  const root = 'C:\\Temp\\dsh-swarm-checklists';
  expect(isTemporaryChecklistRef(root + '\\session-123.md', root)).toBe(true);
  expect(isTemporaryChecklistRef(root + '/session-123.md', root)).toBe(true);
  for (const suffix of ['-other/file.md', '\\..\\outside.md', '/nested/file.md', '/file.md:stream']) {
    expect(isTemporaryChecklistRef(root + suffix, root)).toBe(false);
  }
});

describe('page-path whitelist (repoSlug dimension)', () => {
  it('accepts namespaces under projects/<repoSlug>/', () => {
    expect(isAllowedWikiPagePath('projects/repo/checklists/s-abc.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/learnings/x-abc.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/ch_1_abc/learnings/x-abc.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/ch_1_abc/t_1_abc.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/ch_1_abc/review/r.md')).toBe(true);
  });
  it('rejects legacy root-level namespaces (no backward compat)', () => {
    expect(isAllowedWikiPagePath('projects/checklists/s-abc.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/learnings/x-abc.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/ch_1_abc/t_1_abc.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/ch_1_abc/review/r.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/ch_1_abc/learnings/x.md')).toBe(false);
  });
  it('rejects paths outside allowed namespaces', () => {
    expect(isAllowedWikiPagePath('projects/evil/x.md')).toBe(false);
    expect(isAllowedWikiPagePath('evil/learnings/x.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/x/learnings.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/Repo/checklists/s.md')).toBe(false); // repoSlug 必须小写
    expect(isAllowedWikiPagePath('projects/repo/ch_1/other.md')).toBe(false);
  });
  it('isLearningsPath only matches learnings namespaces under repoSlug', () => {
    expect(isLearningsPath('projects/repo/learnings/a.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/ch_1/learnings/a.md')).toBe(true);
    expect(isLearningsPath('projects/repo/ch_1/learnings/a.md')).toBe(true);
    expect(isLearningsPath('projects/learnings/a.md')).toBe(false);
    expect(isLearningsPath('projects/repo/checklists/a.md')).toBe(false);
    expect(isLearningsPath('projects/repo/ch_1/t_1.md')).toBe(false);
  });
  it('exports namespaces hint for error copy reuse', () => {
    expect(KB_PAGE_NAMESPACES_HINT).toContain('projects/<repoSlug>/checklists/');
  });
  it('buildChecklistSlug ASCII-folds and falls back', () => {
    expect(buildChecklistSlug('Vue Admin 登录')).toBe('vue-admin');
    expect(buildChecklistSlug('纯中文需求')).toBe('req');
    expect(buildChecklistSlug('')).toBe('req');
  });
});

describe('repository-scoped remote evidence paths', () => {
  it('allows current-repository evidence namespaces only', () => {
    for (const path of [
      'projects/repo/checklists/req.md',
      'projects/repo/source-docs/req-part-01.md',
      'projects/repo/learnings/lesson.md',
      'projects/repo/ch_chain/t_task.md',
      'projects/repo/ch_chain/review/dt.md',
      'projects/repo/reviews/auth-flow-2026-09-08/report.md',
    ]) {
      expect(isAllowedRepoEvidencePagePath(path, 'repo')).toBe(true);
    }
  });

  it('rejects sibling-repository, global atomic-memory, and non-evidence paths', () => {
    for (const path of [
      'projects/sibling/checklists/req.md',
      'projects/global/memories/atomic.md',
      'projects/repo/unrelated/page.md',
    ]) {
      expect(isAllowedRepoEvidencePagePath(path, 'repo')).toBe(false);
    }
  });

  it('honors a configured page prefix while keeping the same repo scope', () => {
    expect(isAllowedRepoEvidencePagePath('tenant/repo/checklists/req.md', 'repo', 'tenant/')).toBe(true);
    expect(isAllowedRepoEvidencePagePath('tenant/sibling/checklists/req.md', 'repo', 'tenant/')).toBe(false);
    expect(isAllowedRepoEvidencePagePath(
      'projects/global/memories/repo/checklists/atomic.md',
      'repo',
      'projects/global/memories/',
    )).toBe(false);
  });
});

import { isLocalKbPagePath, assertLocalKbPagePath, LOCAL_CHECKLIST_PREFIX, LOCAL_LEARNING_BASE, LOCAL_SOURCE_DOCS_PREFIX } from '../../src/wiki/page-path.js';

describe('standalone review namespace (projects/<repoSlug>/reviews/<topic>-<ymd>/)', () => {
  it('accepts review namespace pages (read + write gate)', () => {
    expect(isAllowedWikiPagePath('projects/repo/reviews/auth-flow-2026-09-08/report.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/reviews/review-2026-09-08/')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/reviews/t-2026-09-08/nested/deep/x.md')).toBe(true);
    expect(() => assertAllowedWikiPagePath('projects/repo/reviews/auth-flow-2026-09-08/report.md')).not.toThrow();
  });
  it('rejects malformed review namespace (missing date / bad topic / bad date)', () => {
    expect(isAllowedWikiPagePath('projects/repo/reviews/')).toBe(false);
    expect(isAllowedWikiPagePath('projects/repo/reviews/notes.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/repo/reviews/Bad!-2026-09-08/report.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/repo/reviews/topic-2026-9-8/report.md')).toBe(false);
    expect(isAllowedWikiPagePath('projects/repo/reviews/topic-20260908/report.md')).toBe(false);
  });
  it('rejects traversal and absolute paths inside review namespace', () => {
    expect(isAllowedWikiPagePath('projects/repo/reviews/t-2026-09-08/../secret.md')).toBe(false);
    expect(isAllowedWikiPagePath('/projects/repo/reviews/t-2026-09-08/x.md')).toBe(false);
  });
  it('existing namespaces and hint stay intact', () => {
    expect(isAllowedWikiPagePath('projects/repo/ch_1_abc/review/r.md')).toBe(true);
    expect(KB_PAGE_NAMESPACES_HINT).toContain('projects/<repoSlug>/checklists/');
  });
});

describe('source-docs 命名空间', () => {
  it('remote: projects/<repoSlug>/source-docs/ 页路径合法', () => {
    expect(isAllowedWikiPagePath('projects/repo/source-docs/req-part-01.md')).toBe(true);
  });
  it('remote: 既有命名空间不受影响', () => {
    expect(isAllowedWikiPagePath('projects/repo/checklists/a.md')).toBe(true);
    expect(isAllowedWikiPagePath('projects/repo/ch_1_x/t_1.md')).toBe(true);
  });
  it('白名单外路径仍拒绝', () => {
    expect(isAllowedWikiPagePath('projects/repo/evil/x.md')).toBe(false);
    expect(() => assertAllowedWikiPagePath('evil/x.md')).toThrow(/kb-rejected/);
  });
  it('HINT 含 source-docs', () => {
    expect(KB_PAGE_NAMESPACES_HINT).toContain('source-docs/');
  });
  it('local 前缀常量', () => {
    expect(LOCAL_SOURCE_DOCS_PREFIX).toBe('wiki/queries/source-docs/');
  });
});

describe('local KB page path (双模式 D5)', () => {
  it('wiki/** 相对路径合法', () => {
    expect(isLocalKbPagePath('wiki/sources/ch_c1/t_t1.md')).toBe(true);
    expect(isLocalKbPagePath('wiki/queries/checklists/req-abc.md')).toBe(true);
    expect(isLocalKbPagePath('wiki/synthesis/learnings/ch_c1/x.md')).toBe(true);
    expect(isLocalKbPagePath('wiki/queries/ch_c1/review/dt_1.md')).toBe(true);
  });
  it('越界拒绝：绝对路径 / .. 穿越 / 非 wiki 前缀 / 空串', () => {
    expect(isLocalKbPagePath('/etc/passwd')).toBe(false);
    expect(isLocalKbPagePath('wiki/../secrets.md')).toBe(false);
    expect(isLocalKbPagePath('projects/checklists/x.md')).toBe(false);
    expect(isLocalKbPagePath('')).toBe(false);
  });
  it('assertLocalKbPagePath 越界抛 kb-rejected', () => {
    expect(() => assertLocalKbPagePath('projects/checklists/x.md')).toThrow(/kb-rejected/);
    expect(() => assertLocalKbPagePath('wiki/entities/X.md')).not.toThrow();
  });
  it('常量导出', () => {
    expect(LOCAL_CHECKLIST_PREFIX).toBe('wiki/queries/checklists/');
    expect(LOCAL_LEARNING_BASE).toBe('wiki/synthesis/learnings/');
  });
});

describe('trusted planning KB page URL', () => {
  const config = { baseUrl: 'https://kb.example/wiki/', repoSlug: 'repo' };

  it('accepts an exact configured origin and authorized checklist or source-docs page', () => {
    expect(parseTrustedPlanningKbPageUrl('https://kb.example/wiki/#/page/projects/repo/checklists/ready.md', config))
      .toEqual({ canonicalUrl: 'https://kb.example/wiki/#/page/projects/repo/checklists/ready.md', pagePath: 'projects/repo/checklists/ready.md' });
    expect(parseTrustedPlanningKbPageUrl('https://kb.example/wiki/#/page/projects/repo/source-docs/prd.md', config)?.pagePath)
      .toBe('projects/repo/source-docs/prd.md');
    expect(parseTrustedPlanningKbPageUrl('https://kb.example/wiki/#/page/projects/repo/checklists/current', config)?.pagePath)
      .toBe('projects/repo/checklists/current');
  });

  it('returns null for an external origin even when its page path matches', () => {
    expect(parseTrustedPlanningKbPageUrl('https://other.example/wiki/#/page/projects/repo/source-docs/prd.md', config)).toBeNull();
  });

  it.each([
    'https://kb.example/wiki/#/page/projects/dsh-dashboard-copy/source-docs/prd.md',
    'https://kb.example/wiki/#/page/projects/repo/source-docs/%2e%2e/checklists/prd.md',
    'https://kb.example/wiki/#/page/projects/repo/source-docs/%E0%A4%A.md',
    'https://kb.example/wiki/#/page/projects/repo/source-docs/prd.md#/page/other',
    'https://kb.example/outside/#/page/projects/repo/source-docs/prd.md',
    'https://kb.example/wiki/?route=unexpected#/page/projects/repo/source-docs/prd.md',
  ])('rejects same-origin page outside the strict route/path contract: %s', (url) => {
    expect(() => parseTrustedPlanningKbPageUrl(url, config)).toThrow(/kb-rejected/);
  });
});
