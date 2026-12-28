import { describe, it, expect } from 'vitest';
import {
  validatePlanningChecklist, formatChecklistBody, buildChecklistTitle, routePrdPlatform, slicePrdMarkdown,
  extractChecklistJson,
  checklistMatchesRequest,
  FORBIDDEN_SHORTHANDS, type PlanningChecklist,
} from '../../src/domain/planning-checklist.js';

import { validPlanningScope } from '../../src/domain/planning-journal.js';
import { isPathInside } from '../../src/domain/path-containment.js';
import { buildRepoSlug } from '../../src/domain/memory.js';

it.each(['C:\\work\\sample', 'C:/work/sample', '/work/sample'])('accepts rooted delivery paths under %s', root => {
  const separator = root.includes('\\') ? '\\' : '/';
  const targetRepos = ['repo-a', 'repo-b'].map((name, index) => ({
    path: [root, name].join(separator), role: index ? 'additional' : 'primary',
    executionDir: [root, '.worktree', name].join(separator), baseBranch: 'origin/master',
    targetBranch: 'feature', baselineSha: 'a'.repeat(40), mergeTarget: null,
  }));
  expect(validatePlanningChecklist({ targetRepos }).filter(error => error.includes('must be absolute'))).toEqual([]);
  for (const repo of targetRepos) {
    expect(validPlanningScope({ sessionId: 'owner', repoDir: repo.path, baselineSha: repo.baselineSha, targetBranch: 'feature' })).toBe(true);
    expect(isPathInside(repo.path, root)).toBe(true);
    expect(buildRepoSlug(repo.path)).toMatch(/^repo-[ab]$/);
  }
});

it('rejects ambiguous roots, sibling prefixes and cross-drive traversal', () => {
  expect(isPathInside('C:\\work\\repo', 'C:/work')).toBe(true);
  expect(isPathInside('c:\\Work\\repo', 'C:/work')).toBe(true);
  expect(isPathInside('/Work/repo', '/work')).toBe(false);
  for (const path of ['C:repo', '\\repo', '/work/repo', 'D:/work/repo', 'C:/work2', 'C:\\work\\..\\outside', 'C:/work/\0']) {
    expect(isPathInside(path, 'C:/work'), path).toBe(false);
  }
});

const base = {
  spec: { problem: 'p', solution: 's', user_stories: ['u1'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
  clarifications: [{ q: '目的?', a: 'A' }],
  doubts: [{ q: '权限细节?', resolved: true, answer: '仅本人' }],
  sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }],
  prdCollection: [],
};

describe('planning-checklist schema', () => {
  it('selects a named draft for confirmation without inventing a human approval record', () => {
    const draft = { ...base, requirementName: 'Search', status: 'draft' } as PlanningChecklist;
    expect(checklistMatchesRequest(draft, 'Search')).toEqual({ kind: 'match' });
    expect(checklistMatchesRequest(draft, 'Other')).toEqual({ kind: 'no-match' });
    expect(checklistMatchesRequest({ ...draft, status: undefined }, 'Search')).toEqual({ kind: 'no-match' });
    const rejected: PlanningChecklist = { ...draft, clarifications: [{ q: 'Identity?', a: 'Rejected',
      requirementConfirmation: { version: 1, type: 'requirement-confirmation', decision: 'rejected', requirementName: 'Search' } }] };
    expect(checklistMatchesRequest(rejected, 'Search')).toEqual({ kind: 'no-match' });
  });
  it('合法清单返回空错误', () => {
    expect(validatePlanningChecklist(base)).toEqual([]);
  });
  it('缺 spec 六段 → 报错', () => {
    const bad = { ...base, spec: { ...base.spec, testing: '' } };
    expect(validatePlanningChecklist(bad).join('; ')).toContain('spec.testing');
  });
  it('spec 数组段非数组 → 报错且文案含 got 回显', () => {
    const bad = { ...base, spec: { ...base.spec, user_stories: 'not-array' as never } };
    const errs = validatePlanningChecklist(bad).join('; ');
    expect(errs).toContain('spec.user_stories');
    expect(errs).toContain('got: "not-array"');
  });
  it('user_stories 传对象数组 → 报错且文案含 got 回显与拍平指引', () => {
    const bad = { ...base, spec: { ...base.spec, user_stories: [{ as_a: 'user', i_want: 'x', so_that: 'y' }] as never } };
    const errs = validatePlanningChecklist(bad).join('; ');
    expect(errs).toContain('spec.user_stories');
    expect(errs).toContain('element 0 is not a string');
    expect(errs).toContain('got: {"as_a":"user","i_want":"x","so_that":"y"}');
    expect(errs).toContain('Flatten objects into one sentence per element');
    expect(errs).toContain('As a <role>, I want <capability>, so that <benefit>');
  });
  it('impl_decisions 含非字符串元素 → 拍平指引带本段字段名', () => {
    const errs = validatePlanningChecklist({ ...base, spec: { ...base.spec, impl_decisions: [42] as never } }).join('; ');
    expect(errs).toContain('spec.impl_decisions');
    expect(errs).toContain('for impl_decisions');
  });
  it('clarifications 空数组 → 被拒，文案含非空要求与 restoreRef 逃生口', () => {
    const errs = validatePlanningChecklist({ ...base, clarifications: [] }).join('; ');
    expect(errs).toContain('clarifications');
    expect(errs).toContain('non-empty');
    expect(errs).toContain('restoreRef');
    expect(errs).toContain('本轮无澄清（恢复重建）');
  });
  it('clarifications [{q,a}] 非空 → 合法（[] 已收紧为非法）', () => {
    expect(validatePlanningChecklist({ ...base, clarifications: [{ q: '目的?', a: 'A' }] })).toEqual([]);
  });
  it('manifest 非法（复用 validatePrefetchManifest）→ 报错', () => {
    const bad = { ...base, manifest: { repo: { localPath: '' }, files: [] } };
    expect(validatePlanningChecklist(bad).join('; ')).toContain('localPath');
  });
  it('clarifications/doubts 非数组 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, clarifications: 'x' as never })).not.toEqual([]);
  });
  it('clarifications 元素键名错（question/answer）→ 报错并指认确切键名 q/a', () => {
    const bad = { ...base, clarifications: [{ question: '目的?', answer: 'A' }] };
    const errs = validatePlanningChecklist(bad);
    expect(errs.join('; ')).toContain('clarifications[0]');
    expect(errs.join('; ')).toContain('"q"');
  });
  it('clarifications 元素缺 a 或空串 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, clarifications: [{ q: '目的?' }] }).join('; ')).toContain('clarifications[0]');
    expect(validatePlanningChecklist({ ...base, clarifications: [{ q: '目的?', a: '  ' }] }).join('; ')).toContain('clarifications[0]');
  });
  it('doubts 元素键名错/resolved 非布尔 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, doubts: [{ question: 'x', resolved: true }] }).join('; ')).toContain('doubts[0]');
    expect(validatePlanningChecklist({ ...base, doubts: [{ q: 'x', resolved: 'yes' }] }).join('; ')).toContain('doubts[0]');
  });
  it('带 risks 的合法清单 → 校验通过（含空数组 []）', () => {
    expect(validatePlanningChecklist({ ...base, risks: [{ description: '键名漂移', source: 'guidance 第4条', mitigation: 'schema 锁键名' }] })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, risks: [] })).toEqual([]);
  });
  it('risks 元素键名错（desc/from/fix）→ 报错并指认 risks[0] 与确切键名 "description"', () => {
    const errs = validatePlanningChecklist({ ...base, risks: [{ desc: 'x', from: 'y', fix: 'z' }] });
    expect(errs.join('; ')).toContain('risks[0]');
    expect(errs.join('; ')).toContain('"description"');
  });
  it('risks 元素存在空串 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, risks: [{ description: 'x', source: '  ', mitigation: 'z' }] }).join('; ')).toContain('risks[0]');
  });
  it('risks 非数组 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, risks: 'no' as never }).join('; ')).toContain('risks');
  });
  it('requirementName 存在但非空字符串 → 合法；空串 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, requirementName: '为 autoNote 增加专注功能' })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, requirementName: '  ' }).join('; ')).toContain('requirementName');
  });
  it('targetBranch（可选）：合法分支/空串/缺省 → 合法；旗标注入/非法字符 → 报错', () => {
    expect(validatePlanningChecklist({ ...base, targetBranch: 'release/1.0' })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, targetBranch: '' })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, targetBranch: null })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, targetBranch: undefined })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, targetBranch: '--upload-pack=/x' }).join('; ')).toContain('targetBranch');
    expect(validatePlanningChecklist({ ...base, targetBranch: 'main; rm -rf /' }).join('; ')).toContain('targetBranch');
  });
  it('rejects a model-declared path when the server verified set is empty', () => {
    const candidate = {
      ...base,
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [
        { path: 'src/x.ts', expected: 'exists' },
      ] },
      clarifications: [{ q: '复用哪个枚举?', a: '复用 src/x.ts 中的 STATUS', evidence: [
        { path: 'src/x.ts', lines: '12-18' },
      ] }],
    };
    expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set() }).join('; '))
      .toContain('server-verified');
    expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set(['src/x.ts']) })).toEqual([]);
  });
  it('keeps persisted-checklist consumers shape-only when no verified set is supplied', () => {
    const candidate = {
      ...base,
      clarifications: [{ q: '复用哪个枚举?', a: '复用 src/x.ts 中的 STATUS', evidence: [
        { path: 'src/x.ts', lines: '12-18' },
      ] }],
    };
    expect(validatePlanningChecklist(candidate)).toEqual([]);
    expect(validatePlanningChecklist(candidate, { verifiedPaths: new Set() }).join('; ')).toContain('server-verified');
  });
  it('evidence 引用未经理服核验的路径 → 拒收并引导子代理调查与服务端核验', () => {
    const c = { ...base, clarifications: [{ q: 'q', a: 'a', evidence: [{ path: 'src/never-read.ts' }] }] };
    const errs = validatePlanningChecklist(c, { verifiedPaths: new Set() }).join('; ');
    expect(errs).toContain('src/never-read.ts');
    expect(errs).toContain('server-verified');
    expect(errs).toContain('never cite a path you did not read');
  });
  it('evidence 空数组 / 缺 path / lines 格式非法 → 拒收', () => {
    expect(validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: 'a', evidence: [] }] }).join('; ')).toContain('evidence must be a non-empty array');
    expect(validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: 'a', evidence: [{ path: '  ' }] }] }).join('; ')).toContain('evidence[0]');
    const badLines = {
      ...base,
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [{ path: 'src/x.ts', expected: 'exists' }] },
      clarifications: [{ q: 'q', a: 'a', evidence: [{ path: 'src/x.ts', lines: 'L12' }] }],
    };
    expect(validatePlanningChecklist(badLines).join('; ')).toContain('lines must be "12" or "12-28"');
  });
  it('targetBranch 机读段无损往返：formatChecklistBody → extractChecklistJson 保留真源字段', () => {
    // requirementName 必带：机读段 requirementName 为 null 时 validate 拒收（既有语义）→ extract null
    const restored = extractChecklistJson(formatChecklistBody({ ...base, requirementName: '登录优化', targetBranch: 'release/1.0' } as PlanningChecklist));
    expect(restored?.targetBranch).toBe('release/1.0');
    const restoredNoBranch = extractChecklistJson(formatChecklistBody({ ...base, requirementName: '登录优化' } as PlanningChecklist));
    expect(restoredNoBranch?.targetBranch ?? null).toBeNull();
  });
});

describe('validatePlanningChecklist 三道硬闸', () => {
  it('合法清单（含 sources/prdCollection/placeholders）过闸', () => {
    expect(validatePlanningChecklist({ ...base, placeholders: [{ target: '字段 course_id', value: 'TBD', replace: '后端就绪后替换' }] })).toEqual([]);
  });
  it('闸1：缺 sources → 拒收并给无来源逃生口指引', () => {
    const { sources: _s, ...rest } = base;
    const errors = validatePlanningChecklist(rest);
    expect(errors.some((e) => e.includes('checklist.sources') && e.includes('无来源'))).toBe(true);
  });
  it('闸1：sources 空数组 → 拒收', () => {
    expect(validatePlanningChecklist({ ...base, sources: [] }).some((e) => e.includes('checklist.sources'))).toBe(true);
  });
  it('闸1：url 为空时 note 必须非空（无来源原因）', () => {
    const errors = validatePlanningChecklist({ ...base, sources: [{ type: '其他', url: '', note: '' }] });
    expect(errors.some((e) => e.includes('sources[0]'))).toBe(true);
  });
  it('闸2：澄清答案命中禁词（按推荐）→ 拒收并回显索引与禁词', () => {
    const errors = validatePlanningChecklist({ ...base, clarifications: [{ q: '选哪个?', a: '按推荐' }] });
    expect(errors.some((e) => e.includes('clarifications[0]') && e.includes('按推荐'))).toBe(true);
  });
  it('闸2：英文禁词大小写不敏感（Same As Above）', () => {
    const errors = validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: 'Same As Above 即可' }] });
    expect(errors.some((e) => e.includes('same as above'))).toBe(true);
  });
  it('闸2：纯缩写组合「按推荐，同上」→ 拒收', () => {
    const errors = validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: '按推荐，同上' }] });
    expect(errors.some((e) => e.includes('clarifications[0]'))).toBe(true);
  });
  it('闸2：长正文里记录「用户回复都按推荐确认」→ 放行（是来源说明，不是缩写）', () => {
    const answer = '放在 src/views/configure/salesService/TaskList.vue 的 .task-header 右侧，复用 VanIcon name="replay"，'
      + '尺寸 px2rem(18)，点击调用 refresh()；不改共用 Card 的 .extra。用户回复「都按推荐」确认。';
    const errors = validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: answer }] });
    expect(errors.some((e) => e.includes('clarifications[0]'))).toBe(false);
  });
  it('闸2：长正文里出现「同上」用于表达复用关系 → 放行', () => {
    const answer = '请求失败提示同上一条：统一走 src/utils/axios/utils.js:16-19 的全局 toast，业务层不写 catch，也不传 notNeedErrorToast。';
    const errors = validatePlanningChecklist({ ...base, clarifications: [{ q: 'q', a: answer }] });
    expect(errors.some((e) => e.includes('clarifications[0]'))).toBe(false);
  });
  it('闸3：prdCollection 条目 status 非法 → 拒收', () => {
    const errors = validatePlanningChecklist({ ...base, prdCollection: [{ url: 'https://modao.cc/x', status: 'pending', summary: 's' }] });
    expect(errors.some((e) => e.includes('prdCollection[0].status'))).toBe(true);
  });
  it('闸3：blocked 必带 blockedReason', () => {
    const errors = validatePlanningChecklist({ ...base, prdCollection: [{ url: 'https://modao.cc/x', status: 'blocked', summary: 's' }] });
    expect(errors.some((e) => e.includes('blockedReason'))).toBe(true);
  });
  it('retains historical blocked PRD records for reading', () => {
    const old = { ...base, prdCollection: [{ url: 'https://example.invalid/prd', status: 'blocked', summary: 'Section unavailable', blockedReason: 'login' }] };
    expect(validatePlanningChecklist(old)).toEqual([]);
  });
  it('闸3：collected 合法条目过闸', () => {
    expect(validatePlanningChecklist({ ...base, prdCollection: [{ url: 'https://modao.cc/x', status: 'collected', summary: 's', pages: ['projects/repo/source-docs/x-part-01.md'] }] })).toEqual([]);
  });
  it('placeholders 可选；存在则三要素非空', () => {
    expect(validatePlanningChecklist({ ...base, placeholders: [{ target: '', value: 'v', replace: 'r' }] }).some((e) => e.includes('placeholders[0]'))).toBe(true);
  });
});

const richBase = {
  requirementName: '为 autoNote 增加专注功能。补充…',
  spec: { problem: '问题', solution: '方案', user_stories: ['u1', 'u2'], impl_decisions: ['d1'], testing: '测试', out_of_scope: '范围外' },
  manifest: { repo: { localPath: '/ws/repo', remoteUrl: 'https://x', branch: 'feat/a', dirtyFiles: ['a.js', 'b/'] }, files: [{ path: 'src/x.ts', expected: 'exists' as const, note: 'n' }] },
  clarifications: [{ q: 'q1', a: 'a1' }],
  doubts: [{ q: 'd1', resolved: false }, { q: 'd2', resolved: true, answer: 'ans' }],
  sources: [{ type: 'TAPD' as const, url: 'https://tapd.cn/123', note: '需求单' }],
  prdCollection: [],
};

describe('buildChecklistTitle', () => {
  it('标题 = 【需求】+ 首句（与任务卡 title 同源同逻辑）', () => {
    expect(buildChecklistTitle(richBase)).toBe('【需求】为 autoNote 增加专注功能');
  });
  it('无 requirementName 回退 spec.problem 首句', () => {
    expect(buildChecklistTitle({ ...richBase, requirementName: undefined })).toBe('【需求】问题');
  });
});

describe('formatChecklistBody', () => {
  it('首行 # 【需求】…；Spec/Repo/澄清问答/疑问点 均格式化（非裸 JSON）', () => {
    const body = formatChecklistBody(richBase);
    expect(body.startsWith('# 【需求】为 autoNote 增加专注功能')).toBe(true);
    expect(body).toContain('## Spec');
    expect(body).toContain('### 问题描述 (problem)');
    expect(body).toContain('### 用户故事 (user_stories)');
    expect(body).toContain('- u1');
    expect(body).toContain('## Repo 事实 (manifest)');
    expect(body).toContain('| src/x.ts | exists | n |');
    expect(body).toContain('### Q1. q1');
    expect(body).toContain('- **A**: a1');
    expect(body).toContain('- [ ] d1');
    expect(body).toContain('- [x] d2 — ans');
    // 非裸 JSON 断言限定人读段：机读段（页尾 checklist-json 注释）是设计内无损 JSON，不属"裸 dump"回归
    const human = body.slice(0, body.indexOf('<!-- dsh-swarm:checklist-json'));
    expect(human).not.toContain('"problem"');
  });
  it('带 risks：## 风险点 节在 ## 疑问点 之前，每条 - description（来源: …；缓解: …）', () => {
    const withRisks = { ...richBase, risks: [{ description: '键名漂移', source: 'guidance 第4条', mitigation: 'schema 锁键名' }] };
    const body = formatChecklistBody(withRisks);
    expect(body).toContain('## 风险点');
    expect(body).toContain('- 键名漂移（来源: guidance 第4条；缓解: schema 锁键名）');
    expect(body.indexOf('## 风险点')).toBeLessThan(body.indexOf('## 疑问点'));
  });
  it('risks 缺省：合法且渲染 ## 风险点 + （无）', () => {
    expect(validatePlanningChecklist(richBase)).toEqual([]);
    const body = formatChecklistBody(richBase);
    expect(body).toContain('## 风险点');
    expect(body).toContain('（无）');
  });
  it('机读段：页尾内嵌 dsh-swarm:checklist-json 注释', () => {
    const body = formatChecklistBody(richBase);
    expect(body).toContain('<!-- dsh-swarm:checklist-json ');
    expect(body.trimEnd().endsWith('-->')).toBe(true);
  });
});

describe('源码证据渲染与往返（findings / evidence）', () => {
  const withEvidence = {
    ...richBase,
    manifest: {
      ...richBase.manifest,
      findings: [
        { question: '枚举在哪定义', conclusion: 'src/x.ts 定义 STATUS', evidence: [{ path: 'src/x.ts', lines: '12-18', excerpt: 'export type STATUS' }] },
        { question: '是否有现成 hook', conclusion: '仓库中未找到', evidence: [] },
      ],
    },
    clarifications: [{ q: 'q1', a: 'a1', evidence: [{ path: 'src/x.ts', lines: '12-18' }] }],
  } as PlanningChecklist;

  it('清单合法（findings 与决策 evidence 均引用已核验路径）', () => {
    expect(validatePlanningChecklist(withEvidence)).toEqual([]);
  });
  it('渲染 ### 源码证据 (findings)：问 / 结论 / 依据；空 evidence 标注未找到', () => {
    const human = formatChecklistBody(withEvidence).split('<!-- dsh-swarm:checklist-json')[0];
    expect(human).toContain('### 源码证据 (findings)');
    expect(human).toContain('- **问**: 枚举在哪定义');
    expect(human).toContain('  - 结论: src/x.ts 定义 STATUS');
    expect(human).toContain('  - 依据: `src/x.ts:12-18`');
    expect(human).toContain('  - 依据: （仓库中未找到，见结论）');
  });
  it('澄清问答渲染 **依据** 行', () => {
    const human = formatChecklistBody(withEvidence).split('<!-- dsh-swarm:checklist-json')[0];
    expect(human).toContain('- **A**: a1');
    expect(human).toContain('- **依据**: `src/x.ts:12-18`');
  });
  it('机读段往返无损保留 findings 与 evidence', () => {
    const restored = extractChecklistJson(formatChecklistBody(withEvidence));
    expect(restored).toEqual({ ...withEvidence, risks: [], placeholders: [], greenfield: false, targetBranch: null, hardMcpDependencies: [] });
  });
});

describe('extractChecklistJson（机读无损恢复，2026-09-21 恢复流程矫正）', () => {
  it('往返无损：formatChecklistBody 落库页 → extract → 深比较等于原清单', () => {
    const body = formatChecklistBody(richBase);
    const restored = extractChecklistJson(body);
    expect(restored).not.toBeNull();
    expect(restored).toEqual({ ...richBase, risks: [], placeholders: [], greenfield: false, targetBranch: null, hardMcpDependencies: [] });
  });
  it('legacy 页（无机读段）→ null（回退 LLM 重建流程）', () => {
    expect(extractChecklistJson('# 【需求】X\n## Spec\n正文（旧版无机读段）')).toBeNull();
  });
  it('机读段损坏（非法 JSON）→ null', () => {
    expect(extractChecklistJson('# t\n<!-- dsh-swarm:checklist-json {broken -->')).toBeNull();
  });
  it('机读段校验不过（spec 字段形状非法）→ null（不灌内存脏数据）', () => {
    const bad = JSON.stringify({ spec: { solution: ['数组'] }, manifest: {}, clarifications: [], doubts: [] });
    expect(extractChecklistJson(`# t\n<!-- dsh-swarm:checklist-json ${bad} -->`)).toBeNull();
  });
});

describe('tddPlan 计划（澄清阶段冻结）', () => {
  const existing = {
    version: 1 as const, mode: 'tdd' as const,
    existingRunner: {
      runner: 'vitest', command: ['npx', 'vitest', 'run', '{testFile}'],
      source: 'package.json#devDependencies.vitest', testPattern: ['tests/unit/**/*.spec.ts'],
      evidence: ['package.json#scripts.test'],
    },
  };
  const unavailable = {
    version: 1 as const, mode: 'unavailable' as const,
    unavailable: { reason: '目标仓库无 Node 环境', evidence: ['node --version 失败'] },
  };

  it('旧清单（无 tddPlan）仍通过', () => {
    expect(validatePlanningChecklist(base)).toEqual([]);
  });
  it('合法 tdd / unavailable 计划通过', () => {
    expect(validatePlanningChecklist({ ...base, tddPlan: existing })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, tddPlan: unavailable })).toEqual([]);
  });
  it('非法计划 → checklist.tddPlan 报错（含具体原因）', () => {
    const errs = validatePlanningChecklist({ ...base, tddPlan: { version: 1, mode: 'tdd' } }).join('; ');
    expect(errs).toContain('checklist.tddPlan');
    expect(errs).toContain('existingRunner');
  });
  it('机读段往返保留 tddPlan；缺省时不出现在机读段', () => {
    const named = { ...base, requirementName: '计划往返' } as PlanningChecklist;
    const restored = extractChecklistJson(formatChecklistBody({ ...named, tddPlan: unavailable }));
    expect(restored?.tddPlan).toEqual(unavailable);
    const legacy = extractChecklistJson(formatChecklistBody(named));
    expect(legacy).not.toBeNull();
    expect(legacy?.tddPlan).toBeUndefined();
  });
  it('人读段渲染计划', () => {
    const human = formatChecklistBody({ ...base, tddPlan: existing } as PlanningChecklist).split('<!-- dsh-swarm:checklist-json')[0];
    expect(human).toContain('## TddPlan');
    expect(human).toContain('package.json#devDependencies.vitest');
  });
});

describe('capabilities 能力快照（澄清阶段冻结）', () => {
  const frozen = {
    openspec: { layout: true, validator: 'local' as const, state: 'available' as const },
    skills: { installed: ['llm-wiki-skill'], state: 'degraded' as const },
    presets: { registered: ['kanban-v'], state: 'available' as const },
    mcp: { tapd: true, semble: false, codegraph: false },
    ocr: { available: false, mode: 'degraded' as const, state: 'degraded' as const },
  };

  it('旧清单（无 capabilities）仍通过；合法快照通过', () => {
    expect(validatePlanningChecklist(base)).toEqual([]);
    expect(validatePlanningChecklist({ ...base, capabilities: frozen })).toEqual([]);
  });
  it('非法快照 → checklist.capabilities 报错', () => {
    const errs = validatePlanningChecklist({ ...base, capabilities: { openspec: {}, skills: {}, presets: {}, mcp: {}, ocr: {} } }).join('; ');
    expect(errs).toContain('checklist.capabilities');
  });
  it('机读段往返保留 capabilities；缺省时不出现在机读段', () => {
    const named = { ...base, requirementName: '能力往返' } as PlanningChecklist;
    expect(extractChecklistJson(formatChecklistBody({ ...named, capabilities: frozen }))?.capabilities).toEqual(frozen);
    expect(extractChecklistJson(formatChecklistBody(named))?.capabilities).toBeUndefined();
  });
  it('人读段渲染 ## 能力快照（降级留痕）', () => {
    const human = formatChecklistBody({ ...base, capabilities: frozen } as PlanningChecklist).split('<!-- dsh-swarm:checklist-json')[0];
    expect(human).toContain('## 能力快照');
    expect(human).toContain('validator=local');
    expect(human).toContain('semble');
  });
});

describe('hardMcpDependencies checklist contract', () => {
  it('accepts omission and [] but rejects unsupported or duplicate canonical servers', () => {
    expect(validatePlanningChecklist(base)).toEqual([]);
    expect(validatePlanningChecklist({ ...base, hardMcpDependencies: [] })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, hardMcpDependencies: ['tapd', 'codegraph'] })).toEqual([]);
    expect(validatePlanningChecklist({ ...base, hardMcpDependencies: ['chrome'] }).join('; ')).toContain('checklist.hardMcpDependencies[0]');
    expect(validatePlanningChecklist({ ...base, hardMcpDependencies: ['tapd', 'tapd'] }).join('; ')).toContain('duplicate');
  });
  it('writes only canonical hard dependency data', () => {
    const body = formatChecklistBody({ ...base, hardMcpDependencies: ['tapd'] } as PlanningChecklist);
    expect(body).toContain('## Hard MCP Dependencies');
    expect(body).toContain('"hardMcpDependencies":["tapd"]');
    expect(body).not.toContain('"requiredMcp"');
    expect(extractChecklistJson(body)?.hardMcpDependencies).toEqual(['tapd']);
  });
  it('reads legacy machine records without dropping hard requirements or requiring a TDD plan', () => {
    const raw = { ...base, requiredMcp: ['tapd'] };
    const restored = extractChecklistJson('<!-- dsh-swarm:checklist-json ' + JSON.stringify(raw) + ' -->');
    expect(restored?.hardMcpDependencies).toEqual(['tapd']);
    expect(restored).not.toHaveProperty('requiredMcp');
    expect(restored?.tddPlan).toBeUndefined();
  });
  it('restores equal canonical and legacy member sets regardless of list order', () => {
    const raw = { ...base, requiredMcp: ['tapd', 'semble'], hardMcpDependencies: ['semble', 'tapd'] };
    expect(validatePlanningChecklist(raw)).toEqual([]);
    const restored = extractChecklistJson('<!-- dsh-swarm:checklist-json ' + JSON.stringify(raw) + ' -->');
    expect(restored?.hardMcpDependencies).toEqual(['semble', 'tapd']);
    expect(restored).not.toHaveProperty('requiredMcp');
  });
  it('rejects divergent member sets even when both lists have the same length', () => {
    const raw = { ...base, requiredMcp: ['tapd', 'semble'], hardMcpDependencies: ['tapd', 'codegraph'] };
    expect(validatePlanningChecklist(raw).join('; ')).toContain('conflicts');
    expect(extractChecklistJson('<!-- dsh-swarm:checklist-json ' + JSON.stringify(raw) + ' -->')).toBeNull();
  });
  it.each([
    { requiredMcp: ['tapd', 'tapd'], hardMcpDependencies: ['tapd'], error: 'duplicate' },
    { requiredMcp: ['tapd'], hardMcpDependencies: ['tapd', 'tapd'], error: 'duplicate' },
    { requiredMcp: ['chrome'], hardMcpDependencies: ['tapd'], error: 'must be one of' },
    { requiredMcp: ['tapd'], hardMcpDependencies: ['chrome'], error: 'must be one of' },
  ])('still rejects malformed aliases during member comparison: %j', ({ error, ...aliases }) => {
    const raw = { ...base, ...aliases };
    expect(validatePlanningChecklist(raw).join('; ')).toContain(error);
    expect(extractChecklistJson('<!-- dsh-swarm:checklist-json ' + JSON.stringify(raw) + ' -->')).toBeNull();
  });
  it('rejects conflicting canonical and legacy requirements rather than silently dropping one', () => {
    const raw = { ...base, requiredMcp: ['tapd'], hardMcpDependencies: [] };
    expect(extractChecklistJson('<!-- dsh-swarm:checklist-json ' + JSON.stringify(raw) + ' -->')).toBeNull();
  });
});

describe('formatChecklistBody 新段渲染', () => {
  it('渲染 需求来源 / PRD 采集记录 / 占位策略 三段', () => {
    const body = formatChecklistBody({
      ...base,
      prdCollection: [{ url: 'https://modao.cc/x', status: 'collected', summary: '采到 3 页', pages: ['projects/repo/source-docs/x-part-01.md'], degraded: true }],
      placeholders: [{ target: '字段 course_id', value: 'TBD', replace: '后端就绪替换' }],
    } as PlanningChecklist);
    expect(body).toContain('## 需求来源');
    expect(body).toContain('https://tapd.cn/123');
    expect(body).toContain('## PRD 采集记录');
    expect(body).toContain('projects/repo/source-docs/x-part-01.md');
    expect(body).toContain('degraded');
    expect(body).toContain('## 占位策略');
    expect(body).toContain('字段 course_id');
  });
});

describe('routePrdPlatform 域名路由', () => {
  it('feishu.cn → feishu', () => expect(routePrdPlatform('https://ccnfn01oxywo.feishu.cn/docx/abc')).toBe('feishu'));
  it('doc.weixin.qq.com → wecom', () => expect(routePrdPlatform('https://doc.weixin.qq.com/xxx')).toBe('wecom'));
  it('modao.cc → modao', () => expect(routePrdPlatform('https://modao.cc/app/xyz')).toBe('modao'));
  it('其他域名 → null（LLM 自判）', () => expect(routePrdPlatform('https://example.com/prd')).toBeNull());
  it('非法 URL → null', () => expect(routePrdPlatform('not a url')).toBeNull());
});

describe('slicePrdMarkdown 切片', () => {
  it('按章节切片且每片不超限', () => {
    const md = '# A\n' + 'a'.repeat(100) + '\n# B\n' + 'b'.repeat(100) + '\n# C\n' + 'c'.repeat(100);
    const parts = slicePrdMarkdown(md, 120);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(Buffer.byteLength(p, 'utf8')).toBeLessThanOrEqual(120);
  });
  it('单章超限按行硬切', () => {
    const md = '# A\n' + Array.from({ length: 50 }, (_, i) => `line-${i}-padding`).join('\n');
    const parts = slicePrdMarkdown(md, 200);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('\n')).toContain('line-49');
  });
});

describe('FORBIDDEN_SHORTHANDS', () => {
  it('含全部约定禁词', () => {
    for (const w of ['按推荐', '同上', '见上', '同前', '如前所述', 'same as above', 'ditto', 'see above']) {
      expect(FORBIDDEN_SHORTHANDS).toContain(w);
    }
  });
});

describe('greenfield 声明', () => {
  it('greenfield 缺省合法（可选字段）', () => {
    expect(validatePlanningChecklist(base)).toEqual([]);
  });
  it('greenfield=true 合法且容忍目标目录不存在（无 .git 全新项目）', () => {
    const c = {
      ...base,
      greenfield: true,
      manifest: { repo: { localPath: '/ws/greenfield-new', dirtyFiles: [] }, files: [] },
    };
    expect(validatePlanningChecklist(c)).toEqual([]);
  });
  it('greenfield 非布尔 → 拒收并回显 got', () => {
    const errors = validatePlanningChecklist({ ...base, greenfield: 'yes' as never });
    expect(errors.some((e) => e.includes('checklist.greenfield') && e.includes('got: "yes"'))).toBe(true);
  });
  it('渲染：greenfield:true 出现于 Repo 事实段', () => {
    const body = formatChecklistBody({ ...base, greenfield: true } as PlanningChecklist);
    expect(body).toContain('greenfield: true');
  });
});
