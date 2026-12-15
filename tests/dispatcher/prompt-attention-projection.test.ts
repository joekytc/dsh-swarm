import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import { projectPromptFocus, promptFocusLines } from '../../src/dispatcher/prompt-focus.js';
import {
  assertProductionSourcesClean,
  buildMetricBaseline,
  canonicalSnapshotDigest,
  countRepeatedLineClusters,
  measurePromptMetrics,
  reportCandidate,
  measureTextLayer,
  validateMetricBaseline,
  verifyManifestFiles,
  writeSnapshotCreateOnly,
  type MetricBaseline,
} from '../../scripts/prompt-attention-report.mjs';
import { promptAttentionCorpus, PROMPT_ATTENTION_ROLES, PROMPT_ATTENTION_SCENARIOS } from '../helpers/prompt-attention-corpus.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();
const temporaryDirectories: string[] = [];
let fullSnapshot: MetricBaseline;

beforeAll(async () => { fullSnapshot = await buildMetricBaseline(); });
afterAll(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'prompt-attention-contract-'));
  temporaryDirectories.push(directory);
  return directory;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function resignSnapshot(snapshot: MetricBaseline): MetricBaseline {
  const { snapshotSha256: _oldDigest, ...payload } = snapshot;
  return { ...snapshot, snapshotSha256: canonicalSnapshotDigest(payload) };
}

/**
 * The focus section runs from its heading to the next heading or the first
 * content entry. A continuation omits the `### 当前任务详细上下文` heading, so the
 * entry block follows the focus bullets directly; slicing on that heading alone
 * would swallow the rest of the prompt.
 */
function focusSection(lines: string[], headingIndex: number): string[] {
  // The section ends at the next heading or at the first detail entry. Detail
  // entries are indented list items now (one level, per the prompt template),
  // so the entry marker is matched after trimming the indent.
  const end = lines.findIndex((line, index) => index > headingIndex
    && (/^#{1,6} /.test(line) || line.trimStart().startsWith('- [')));
  return lines.slice(headingIndex + 1, end < 0 ? undefined : end);
}

function authoritativeTask(task: { title: string; body: string; status: string }): {
  title: string; body: string; status: 'blocked' | 'running';
} {
  return { title: task.title, body: task.body, status: task.status === 'blocked' ? 'blocked' : 'running' };
}

describe('prompt attention projection', () => {
  it.each(promptAttentionCorpus)('$role / $scenario puts authoritative focus before detail', cell => {
    const dAnchor = cell.role === 'd' ? {
      repoDir: '/approved/repo-' + cell.scenario,
      worktreeDir: '/bound/worktree-' + cell.scenario,
      branch: 'feature/' + cell.scenario,
      baseSha: 'base-' + cell.scenario,
    } : undefined;
    const rendered = renderRoleContractDetailed(cell.view, {
      task: authoritativeTask(cell.task),
      resume: cell.scenario === 'resume',
      dAnchor,
    }).text;
    const nonEmpty = rendered.split('\n').filter(line => line.trim().length > 0);
    const focusStart = nonEmpty.indexOf('### 本轮焦点');
    expect(focusStart).toBeGreaterThanOrEqual(0);
    expect(focusStart).toBeLessThanOrEqual(7);
    expect(nonEmpty.slice(0, 8)).toContain('### 本轮焦点');

    const focusLines = focusSection(nonEmpty, focusStart);
    const bullets = focusLines.filter(line => line.startsWith('- '));
    // `## 本轮任务` carries the same four facts for every role: the D execution
    // anchor is evidence for the delivery, so it renders in the binding block
    // under `## 依据与审计`, not as a fifth through eighth focus bullet.
    expect(bullets.filter(line => /^- (目标|状态|下一步|边界)：/.test(line))).toHaveLength(4);
    expect(bullets).toHaveLength(4);
    expect(focusLines.join('\n')).toContain('目标：' + cell.task.title);
    expect(focusLines.join('\n')).toContain('Task.status=' + authoritativeTask(cell.task).status);
    expect(focusLines.join('\n')).toContain('- 下一步：');
    expect(focusLines.join('\n')).toContain('- 边界：');
    // 导航提示句与定位符都不再进模型可见文本（只在事件/审计层）：
    // 焦点行只剩 `- 标签：正文 <prov refs="N" />`。
    expect(focusLines.join('\n')).not.toContain('导航提示');
    expect(focusLines.join('\n')).not.toContain('sourceField=');
    expect(focusLines.join('\n')).not.toContain('ROLE_SCENARIO_ACTION_MATRIX.');
    if (cell.scenario === 'resume') {
      expect(focusLines.join('\n')).toContain('recovery.nextAction=');
      expect(focusLines.join('\n')).not.toContain('正文首条内容（原文）=');
    } else {
      expect(focusLines.join('\n')).toContain('正文首条内容（原文）=' + cell.task.body);
    }
    expect(focusLines.join('\n')).not.toContain('按当前任务正文要求执行');
    const bodyLabel = cell.role === 'p' || cell.role === 'pt' ? '建卡时任务说明；当前状态和合同以系统信息为准' : '权威快照';
    expect(rendered).toContain(`- 当前任务 body（${bodyLabel}）：` + cell.task.body);
    expect(focusLines.join('\n')).toContain('environment=unknown');
    expect(focusLines.join('\n')).not.toContain('missing-binding 当前命中');
    if (dAnchor) {
      // The anchor is delivery evidence: it belongs to the binding block, and
      // the focus section keeps the same four facts every other role has.
      for (const value of Object.values(dAnchor)) expect(focusLines.join('\n')).not.toContain(value);
      expect(rendered).toContain('repoDir=' + dAnchor.repoDir);
      expect(rendered).toContain('worktreeDir=' + dAnchor.worktreeDir);
      expect(rendered).toContain('branch=' + dAnchor.branch);
      expect(rendered).toContain('baseSha=' + dAnchor.baseSha);
    }
  });

  it('renders the complete D delivery anchor in the binding block, one readable line each', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'd' && item.scenario === 'initial')!;
    const dAnchor = {
      repoDir: '/Users/jc/Documents/awsome-dsh-plugins/dsh-swarm/targets/customer-repository',
      worktreeDir: '/private/tmp/dsh-delivery-worktrees/chain-123/task-456/review',
      branch: 'feat/prompt-budget/role-d-execution',
      baseSha: 'a'.repeat(40),
    };
    const rendered = renderRoleContractDetailed(cell.view, {
      task: authoritativeTask(cell.task), dAnchor,
    }).text;
    const renderedLines = rendered.split('\n');
    const anchorLines = renderedLines.filter(line => /^\s*- (?:repoDir|worktreeDir|branch|baseSha)=/.test(line));
    expect(anchorLines).toHaveLength(4);
    expect(Math.max(...anchorLines.map(line => line.length))).toBeLessThanOrEqual(200);
    expect(anchorLines.map(line => line.trim())).toEqual([
      '- repoDir=' + dAnchor.repoDir,
      '- worktreeDir=' + dAnchor.worktreeDir,
      '- branch=' + dAnchor.branch,
      '- baseSha=' + dAnchor.baseSha,
    ]);
    // The binding block sits under `## 依据与审计`, after the heading.
    const basisIndex = renderedLines.indexOf('## 依据与审计');
    expect(basisIndex).toBeGreaterThanOrEqual(0);
    for (const anchorLine of anchorLines) expect(renderedLines.indexOf(anchorLine)).toBeGreaterThan(basisIndex);
  });

  it.each(PROMPT_ATTENTION_ROLES)('%s resume keeps task and recovery facts distinct', role => {
    const cell = promptAttentionCorpus.find(item => item.role === role && item.scenario === 'resume')!;
    const rendered = renderRoleContractDetailed(cell.view, { task: authoritativeTask(cell.task) }).text;
    const nonEmpty = rendered.split('\n').filter(line => line.trim().length > 0);
    const focusIndex = nonEmpty.indexOf('### 本轮焦点');
    const focus = focusSection(nonEmpty, focusIndex).join('\n');
    expect(focus).toContain('Task.status=blocked');
    expect(focus).toContain('recovery.status=blocked');
    expect(focus).toContain('recovery.checkpoint=checkpoint-current');
    expect(focus).toContain('recovery.nextAction=inspect the latest bound receipt');
    // 缺的恢复字段按组报一次 unknown，而不是每个键一行（每组省 ~70 字符）。
    expect(focus).toContain('recovery.blockReason/recovery.unblockReason/recovery.disposition=unknown');
    expect(focus).toContain('userComment=USER_RECOVERY_DIRECTION_CURRENT');
    expect(focus).toContain('非授权');
    // ref 标识不再进文本：状态事实只留 <prov refs="N" />，具体 ref 在事实对象上。
    expect(focus).toMatch(/状态：.*<prov refs="\d+" \/>/);
    const projection = projectPromptFocus(cell.view, {
      task: authoritativeTask(cell.task), effectiveScenario: 'resume',
    });
    const stateFact = projection.facts.find(fact => fact.label === '状态')!;
    expect(stateFact.sourceRefs).toContain('ref:user-comment-current');
    expect(rendered).not.toContain('本次恢复：status=blocked');
    expect(rendered).toContain('USER_RECOVERY_DIRECTION_CURRENT');
  });

  it('uses the effective scenario for identity, focus, issue filtering and plan absence', () => {
    const resumeCell = promptAttentionCorpus.find(item => item.role === 'p' && item.scenario === 'resume')!;
    const view = { ...resumeCell.view, scenario: 'initial' as const };
    const rendered = renderRoleContractDetailed(view, { task: authoritativeTask(resumeCell.task), resume: true }).text;
    expect(rendered).toContain('· 续跑');
    // 焦点行不再带导航提示与 locator；任务正文里由语料植入的 `sourceField=`
    // 标记是「事实定位符必须可被 metrics 量到」的探针，不属于焦点渲染。
    expect(rendered).not.toContain('导航提示');
    expect(rendered).not.toContain('ROLE_SCENARIO_ACTION_MATRIX.p.resume');
    expect(rendered).toContain('issue-open-current');
    expect(rendered).not.toContain('issue-open-stale');
    expect(rendered).not.toContain('activePlan=missing (expected at this phase');
  });

  it('keeps a missing V2 action unknown instead of inventing generic prose', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'v' && item.scenario === 'initial')!;
    const view = {
      ...cell.view,
      task: cell.view.task.filter(entry => entry.id !== 'allowed-action'),
      recovery: null,
    };
    const rendered = renderRoleContractDetailed(view).text;
    expect(rendered).toContain('unknown (V2 allowed-action unavailable)');
    expect(rendered).not.toContain('按当前目标完成本角色交付');
  });

  it('keeps absent resume recovery facts explicitly unknown', () => {
    const resume = promptAttentionCorpus.find(item => item.role === 'p' && item.scenario === 'resume')!;
    const withoutRecovery = { ...resume.view, recovery: null };
    const resumed = renderRoleContractDetailed(withoutRecovery, { task: authoritativeTask(resume.task), resume: true }).text;
    for (const field of ['status', 'checkpoint', 'blockReason', 'unblockReason', 'disposition']) {
      expect(resumed).toContain(field);
    }
    expect(resumed).toContain('recovery=unknown（status/checkpoint/blockReason/unblockReason/disposition）');
    expect(resumed).toContain('recovery.nextAction=unknown');
    expect(resumed).toContain('userComment=unknown');
    expect(resumed).toContain('非授权');
  });

  it('tags all persisted D anchor fields even when the anchor is unavailable', () => {
    const d = promptAttentionCorpus.find(item => item.role === 'd' && item.scenario === 'initial')!;
    const dPrompt = renderRoleContractDetailed(d.view, { task: authoritativeTask(d.task) }).text;
    for (const field of ['repoDir', 'worktreeDir', 'branch', 'baseSha']) {
      // 锚点字段名仍逐项出现在边界行；locator（runtime.deliveryAnchors[...]）
      // 只在事实对象上，模型可见文本里由 <prov refs="N" /> 代替。
      expect(dPrompt).toContain(field + '=unknown');
      expect(dPrompt).not.toContain('runtime.deliveryAnchors[taskId].' + field);
    }
  });

  it('marks only P and PT initial active-plan absence as expected', () => {
    const withMissingActivePlan = (view: typeof promptAttentionCorpus[number]['view']) => ({
      ...view,
      bindings: [...view.bindings, { name: 'activePlan', status: 'missing' as const }],
    });
    for (const role of ['p', 'pt'] as const) {
      const cell = promptAttentionCorpus.find(item => item.role === role && item.scenario === 'initial')!;
      expect(renderRoleContractDetailed(withMissingActivePlan(cell.view), { task: authoritativeTask(cell.task) }).text)
        .toContain('activePlan=missing (expected at this phase; not a missing-binding fault)');
    }
    const w2 = promptAttentionCorpus.find(item => item.role === 'w2' && item.scenario === 'initial')!;
    expect(renderRoleContractDetailed(withMissingActivePlan(w2.view), { task: authoritativeTask(w2.task) }).text)
      .not.toContain('activePlan=missing (expected at this phase');
  });

  it('keeps non-identical whitespace binding presentation in detailed context', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'p' && item.scenario === 'initial')!;
    const view = {
      ...cell.view,
      bindings: [...cell.view.bindings, { name: 'environment', status: 'bound' as const, value: '   ' }],
    };
    const rendered = renderRoleContractDetailed(view, { task: authoritativeTask(cell.task) }).text;
    expect(rendered).toContain('environment=unknown');
    expect(rendered).toContain('- environment=   ');
  });

  it('keeps semicolon-space inside a bound path as one boundary fact', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'w2' && item.scenario === 'initial')!;
    const value = '/approved/repository segment; literal suffix/' + 'x'.repeat(190);
    const view = { ...cell.view, bindings: [...cell.view.bindings,
      { name: 'branch', status: 'bound' as const, value }] };
    const rendered = renderRoleContractDetailed(view, { task: authoritativeTask(cell.task) }).text;
    expect(rendered).toContain('- branch=' + value);
    expect(rendered).not.toContain('- literal suffix/');
  });

  it('keeps conflicting same-name D bindings in detailed context when deduping the anchor', () => {
    const cell = promptAttentionCorpus.find(item => item.role === 'd' && item.scenario === 'initial')!;
    const anchor = { repoDir: '/approved/repo', worktreeDir: '/bound/worktree', branch: 'feature/current', baseSha: 'base-current' };
    const view = {
      ...cell.view,
      bindings: [
        ...cell.view.bindings.filter(binding => binding.name !== 'worktreeDir'),
        { name: 'worktreeDir', status: 'bound' as const, value: anchor.worktreeDir },
        { name: 'worktreeDir', status: 'missing' as const },
      ],
    };
    const rendered = renderRoleContractDetailed(view, { task: authoritativeTask(cell.task), dAnchor: anchor }).text;
    expect(rendered).toContain('worktreeDir=missing');
    expect(rendered).toContain('- worktreeDir=missing');
  });

  it('builds exactly 21 deterministic V2 cells for the seven roles and three scenarios', () => {
    expect(PROMPT_ATTENTION_ROLES).toEqual(['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3']);
    expect(PROMPT_ATTENTION_SCENARIOS).toEqual(['initial', 'rework', 'resume']);
    expect(promptAttentionCorpus).toHaveLength(21);
    expect(promptAttentionCorpus.map(cell => `${cell.role}/${cell.scenario}`)).toEqual(
      PROMPT_ATTENTION_ROLES.flatMap(role => PROMPT_ATTENTION_SCENARIOS.map(scenario => `${role}/${scenario}`)),
    );
    expect(promptAttentionCorpus.every(cell => cell.view.contractVersion === 'v2' && cell.synthetic)).toBe(true);
  });

  it('source-tags each unique fact and labels matrix cues as navigation only', () => {
    const expectedKeys = [
      'task-title', 'task-body', 'task-status', 'objective', 'current-state',
      'matrix-navigation', 'current-issue', 'binding', 'source-reference',
      'source-field', 'delivery-keys', 'role-guard',
    ];
    const markers: string[] = [];
    for (const cell of promptAttentionCorpus) {
      expect(cell.facts.map(fact => fact.key)).toEqual(expectedKeys);
      for (const fact of cell.facts) {
        markers.push(fact.marker);
        expect(Boolean(fact.sourceRef) !== Boolean(fact.sourceFields?.length)).toBe(true);
      }
      const matrixCue = cell.facts.find(fact => fact.key === 'matrix-navigation')!;
      expect(matrixCue.classification).toBe('matrix-derived-navigation');
      expect(matrixCue.taskSpecific).toBe(false);
      expect(matrixCue.sourceFields).toEqual(['PromptAttentionCell.matrixNavigationCue']);
      expect(cell.facts.find(fact => fact.key === 'source-field')?.sourceFields).toEqual(['PromptAttentionCell.task.body']);
      expect(cell.facts.find(fact => fact.key === 'role-guard')?.sourceFields).toEqual(['PromptAttentionCell.roleGuard']);
    }
    expect(new Set(markers).size).toBe(markers.length);
  });

  it('links current-state facts to their authoritative status records', () => {
    for (const cell of promptAttentionCorpus) {
      const taskStatus = cell.facts.find(fact => fact.key === 'task-status')!;
      const currentState = cell.facts.find(fact => fact.key === 'current-state')!;
      expect(taskStatus.sourceRef).toBe(cell.task.sourceRef);
      expect(currentState.sourceRef).toBe(cell.scenario === 'resume' ? 'ref:block-current' : cell.task.sourceRef);
    }
  });

  it('derives provenance from rendered output and plants objective in the copied view', () => {
    for (const cell of promptAttentionCorpus) {
      const objective = cell.facts.find(fact => fact.key === 'objective')!;
      expect(cell.view.task[0].text).toContain(objective.marker);
      const rendered = renderRoleContractDetailed(cell.view);
      expect(rendered.text).toContain(objective.marker);
      const altered = { ...cell, facts: [...cell.facts, { key: 'source-reference' as const, marker: 'ABSENT', sourceRef: 'ref:never-rendered' }] };
      expect(measurePromptMetrics(altered, rendered).sourceRefs).toEqual(measurePromptMetrics(cell, rendered).sourceRefs);
    }
  });

  it('renders every copied-view fact marker with its actual provenance', () => {
    for (const cell of promptAttentionCorpus) {
      const rendered = renderRoleContractDetailed(cell.view);
      for (const fact of cell.facts) {
        expect(rendered.text, cell.role + '/' + cell.scenario + ' marker ' + fact.key).toContain(fact.marker);
        if (fact.sourceRef) expect(rendered.text, fact.key + ' source ref').toContain(fact.sourceRef);
        for (const sourceField of fact.sourceFields ?? []) {
          expect(rendered.text, fact.key + ' source field').toContain('sourceField=' + sourceField);
        }
      }
    }
  });

  it('measures source references and field locators from rendered output without storing identifiers', () => {
    for (const cell of promptAttentionCorpus) {
      const dAnchor = cell.role === 'd' ? {
        repoDir: '/approved/repo-' + cell.scenario,
        worktreeDir: '/bound/worktree-' + cell.scenario,
        branch: 'feature/' + cell.scenario,
        baseSha: 'base-' + cell.scenario,
      } : undefined;
      const rendered = renderRoleContractDetailed(cell.view, {
        task: authoritativeTask(cell.task),
        resume: cell.scenario === 'resume',
        dAnchor,
      });
      const metrics = measurePromptMetrics(cell, rendered);
      expect(metrics.sourceRefs.count).toBeGreaterThan(0);
      expect(metrics.sourceRefs.kinds).toContain('task');
      expect(metrics.sourceFields).toContain('PromptAttentionCell.matrixNavigationCue');
      // focus 的 provenance 折成 <prov refs="N" />，不再逐个渲染 sourceField=。
      expect(rendered.text).toMatch(/<prov refs="\d+" \/>/);
      expect(metrics.sourceFields).not.toContain('MATRIX_' + 'NAVIGATION_CUES.' + cell.role + '.' + cell.scenario);
      expect(metrics.sourceFields).not.toContain('ROLE_SCENARIO_ACTION_MATRIX.' + cell.role + '.' + cell.scenario);
      expect(JSON.stringify(metrics)).not.toMatch(/synthetic-chain-id|synthetic-task-id|TASK_BODY_/);
    }
  });

  it('keeps legacy and unknown version rendering separate from the V2 corpus', () => {
    const legacy = fixture.matrix.find(cell => cell.scenario === 'rework')!.view;
    const unknown = fixture.matrix.find(cell => cell.scenario === 'resume')!.view;
    expect(legacy.contractVersion).toBe('v1');
    expect(unknown.contractVersion).toBe('unknown');
    expect(renderRoleContractDetailed(legacy).text).toContain('contractVersion=v1');
    expect(renderRoleContractDetailed(unknown).text).toContain('contractVersion=unknown');
    expect(promptAttentionCorpus.every(cell => cell.view.contractVersion === 'v2')).toBe(true);
  });

  it('rejects the preliminary renderer-only baseline as incomplete', () => {
    expect(() => validateMetricBaseline({ schemaVersion: 1 })).toThrow(/incomplete/i);
  });

  it('measures all 21 production V2 cells and paired dynamic, persona, and tool layers', () => {
    expect(fullSnapshot.schemaVersion).toBe(2);
    expect(fullSnapshot.cells).toHaveLength(21);
    expect(fullSnapshot.cells.map(cell => cell.role + '/' + cell.scenario)).toEqual(
      PROMPT_ATTENTION_ROLES.flatMap(role => PROMPT_ATTENTION_SCENARIOS.map(scenario => role + '/' + scenario)),
    );
    for (const cell of fullSnapshot.cells) {
      expect(cell.contractVersion).toBe('v2');
      expect(cell.dynamic.factCoverage.total).toBe(promptAttentionCorpus.find(item => item.role === cell.role && item.scenario === cell.scenario)!.facts.length);
      expect(cell.dynamic.factCoverage.present).toBe(cell.dynamic.factCoverage.total);
      expect(cell.dynamic.sourceRefs.count).toBeGreaterThan(0);
      expect(cell.dynamic.sourceFields.length).toBeGreaterThan(0);
      expect(cell.dynamic.focusPosition).toBeGreaterThan(0);
      expect(cell.dynamic.focusPosition).toBeLessThanOrEqual(8);
      expect(cell.dynamic.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(cell.layerSum.chars).toBe(cell.dynamic.chars + cell.persona.chars + cell.tools.chars);
      expect(cell.layerSum.lines).toBe(cell.dynamic.lines + cell.persona.lines + cell.tools.lines);
      expect(cell.layerSum.headings).toBe(cell.dynamic.headings + cell.persona.headings + cell.tools.headings);
    }
  });

  it('measures six V phases, blocked-review/rework/resume, and summary without a prompt', () => {
    expect(fullSnapshot.vCases.map(item => item.name)).toEqual([
      'phase:p', 'phase:pt', 'phase:w2', 'phase:d', 'phase:dt', 'phase:w3',
      'blocked-review', 'rework', 'resume', 'summary-no-prompt',
    ]);
    for (const item of fullSnapshot.vCases.slice(0, 9)) {
      expect(item.prompt).toBe(true);
      expect(item.metrics?.chars).toBeGreaterThan(0);
      expect(item.metrics?.focusPosition).toBeGreaterThan(0);
      expect(item.metrics?.focusPosition).toBeLessThanOrEqual(8);
      const expectedFacts = item.name === 'blocked-review' || item.name === 'resume' ? 6 : 8;
      expect(item.metrics?.factCoverage).toEqual({ present: expectedFacts, total: expectedFacts });
      expect(item.metrics?.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(fullSnapshot.vCases[9]).toEqual({ name: 'summary-no-prompt', prompt: false, metrics: null });
  });

  it('records seven persona surfaces and exact registered tool/parameter description fingerprints', () => {
    expect(fullSnapshot.personaSurfaces.map(item => item.role)).toEqual([...PROMPT_ATTENTION_ROLES]);
    expect(fullSnapshot.toolSurfaces.map(item => item.role)).toEqual([...PROMPT_ATTENTION_ROLES]);
    expect(fullSnapshot.personaSurfaces.map(item => item.path)).toContain('personas/persona-v.md');
    expect(fullSnapshot.personaSurfaces.find(item => item.role === 'w2')?.path).toBe('personas/persona-w.md');
    expect(fullSnapshot.personaSurfaces.find(item => item.role === 'w3')?.path).toBe('personas/persona-w.md');
    for (const surface of fullSnapshot.toolSurfaces) {
      expect(surface.tools.length).toBeGreaterThan(0);
      expect(surface.tools.map(tool => tool.name)).toEqual([...surface.tools.map(tool => tool.name)].sort());
      // A zero-argument tool (kanban_completion_descriptor) is legitimate; the surface
      // must still fingerprint real parameter schemas for the tools that take them.
      expect(surface.tools.some(tool => tool.parameters.length > 0)).toBe(true);
      for (const tool of surface.tools) {
        expect(tool.description.chars).toBeGreaterThan(0);
        expect(tool.description.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(Array.isArray(tool.parameters)).toBe(true);
        for (const parameter of tool.parameters) {
          expect(parameter.schemaSha256).toMatch(/^[a-f0-9]{64}$/);
          if (parameter.description) expect(parameter.description.sha256).toMatch(/^[a-f0-9]{64}$/);
        }
      }
    }
  });

  it('records actual JSON Schema parameter names instead of schema envelope keys', () => {
    const parameterNames = fullSnapshot.toolSurfaces.flatMap(surface => surface.tools.flatMap(tool => tool.parameters.map(parameter => parameter.name)));
    expect(parameterNames).toContain('taskId');
    expect(parameterNames).not.toContain('properties');
  });

  it('stores sorted complete source, persona, and corpus input manifests without prompt data', () => {
    for (const manifest of [fullSnapshot.fingerprints.productionTs, fullSnapshot.fingerprints.personas, fullSnapshot.fingerprints.corpusInputs]) {
      const paths = manifest.map(item => item.path);
      expect(paths).toEqual([...paths].sort());
      expect(new Set(paths).size).toBe(paths.length);
      expect(manifest.every(item => /^[a-f0-9]{64}$/.test(item.sha256))).toBe(true);
    }
    expect(fullSnapshot.fingerprints.productionTs.map(item => item.path)).toContain('src/dispatcher/v-orchestrator.ts');
    expect(fullSnapshot.fingerprints.personas.map(item => item.path)).toContain('personas/persona-dt.md');
    expect(fullSnapshot.fingerprints.corpusInputs.map(item => item.path)).toEqual([
      'tests/helpers/contract-fixtures.ts',
      'tests/helpers/contract-prompt-fixture.ts',
      'tests/helpers/prompt-attention-corpus.ts',
      'tests/helpers/v2-admission-fixture.ts',
    ]);
    const serialized = JSON.stringify(fullSnapshot);
    expect(serialized).not.toMatch(/TASK_TITLE_|TASK_BODY_|synthetic-chain-id|synthetic-task-id-/);
  });

  it('rejects worker snapshots with missing focus, provenance, or fact coverage', () => {
    const missingFocus = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingFocus.cells[0]!.dynamic.focusPosition = null;
    expect(() => validateMetricBaseline(resignSnapshot(missingFocus))).toThrow(/focus/i);

    const missingProvenance = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingProvenance.cells[0]!.dynamic.sourceRefs = { count: 0, kinds: [] };
    missingProvenance.cells[0]!.dynamic.sourceFields = [];
    expect(() => validateMetricBaseline(resignSnapshot(missingProvenance))).toThrow(/provenance/i);

    const missingCoverage = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingCoverage.cells[0]!.dynamic.factCoverage = { present: 0, total: 0 };
    expect(() => validateMetricBaseline(resignSnapshot(missingCoverage))).toThrow(/fact coverage/i);
  });

  it('rejects V prompt snapshots with missing focus or provenance', () => {
    const missingFocus = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingFocus.vCases[0]!.metrics!.focusPosition = null;
    expect(() => validateMetricBaseline(resignSnapshot(missingFocus))).toThrow(/focus/i);

    const missingProvenance = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingProvenance.vCases[0]!.metrics!.sourceRefs = { count: 0, kinds: [] };
    missingProvenance.vCases[0]!.metrics!.sourceFields = [];
    expect(() => validateMetricBaseline(resignSnapshot(missingProvenance))).toThrow(/provenance/i);

    const missingCoverage = JSON.parse(JSON.stringify(fullSnapshot)) as MetricBaseline;
    missingCoverage.vCases[0]!.metrics!.factCoverage = { present: 0, total: 0 };
    expect(() => validateMetricBaseline(resignSnapshot(missingCoverage))).toThrow(/fact coverage/i);
  });

  it('normalizes line endings, counts exact duplicate lines, and excludes one final newline', () => {
    expect(measureTextLayer('A\r\nB\r')).toEqual({ chars: 3, lines: 2, headings: 0 });
    expect(measureTextLayer('A\n\n')).toEqual({ chars: 2, lines: 2, headings: 0 });
    expect(countRepeatedLineClusters('A\nB\nA\nA')).toBe(2);
  });

  it('validates the full strict schema and canonical digest', () => {
    expect(validateMetricBaseline(fullSnapshot)).toEqual(fullSnapshot);
    const wrongDigest = JSON.parse(JSON.stringify(fullSnapshot));
    wrongDigest.cells[0].dynamic.chars += 1;
    wrongDigest.cells[0].layerSum.chars += 1;
    expect(() => validateMetricBaseline(wrongDigest)).toThrow(/snapshot fingerprint/i);
    const extraField = JSON.parse(JSON.stringify(fullSnapshot));
    extraField.unexpected = true;
    const { snapshotSha256: _ignored, ...payload } = extraField;
    extraField.snapshotSha256 = canonicalSnapshotDigest(payload);
    expect(() => validateMetricBaseline(extraField)).toThrow(/unexpected field/i);
  });

  it('rejects dirty production source state before allowing freeze', () => {
    expect(() => assertProductionSourcesClean(' M src/dispatcher/contract-context.ts')).toThrow(/dirty production source/i);
    expect(() => assertProductionSourcesClean('?? personas/persona-v.md')).toThrow(/dirty production source/i);
    expect(() => assertProductionSourcesClean(' M scripts/prompt-attention-report.mts')).not.toThrow();
  });

  it('checks retained input existence and SHA-256 content', () => {
    const directory = temporaryDirectory();
    mkdirSync(join(directory, 'inputs'), { recursive: true });
    const inputPath = join(directory, 'inputs', 'fixture.json');
    const content = '{"fixture":true}';
    writeFileSync(inputPath, content);
    const manifest = [{ path: 'inputs/fixture.json', sha256: sha256(content) }];
    expect(() => verifyManifestFiles(manifest, directory)).not.toThrow();
    writeFileSync(inputPath, '{"fixture":false}');
    expect(() => verifyManifestFiles(manifest, directory)).toThrow(/hash mismatch/i);
    rmSync(inputPath);
    expect(() => verifyManifestFiles(manifest, directory)).toThrow(/missing retained input/i);
  });

  it('verifies a retired source from the frozen baseline commit after its workspace file is deleted', () => {
    const frozen = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/prompt-attention-baseline.json'), 'utf8')) as MetricBaseline;
    const retired = frozen.fingerprints.productionTs.find(entry => entry.path === 'src/tools/prefetch-cache.ts');
    expect(retired).toBeDefined();
    if (!retired) return;
    const baselineBytes = execFileSync('git', ['show', `${frozen.source.commit}:${retired.path}`]);
    expect(sha256(baselineBytes)).toBe(retired.sha256);
    expect(() => verifyManifestFiles([retired], temporaryDirectory(), frozen.source.commit)).not.toThrow();
  });

  it('freezes once only when production sources are clean', () => {
    const path = join(temporaryDirectory(), 'baseline.json');
    try {
      writeSnapshotCreateOnly(path, fullSnapshot);
    } catch (error) {
      expect(String(error)).toMatch(/dirty production source/i);
      return;
    }
    const firstWrite = readFileSync(path, 'utf8');
    expect(JSON.parse(firstWrite).snapshotSha256).toBe(fullSnapshot.snapshotSha256);
    expect(() => writeSnapshotCreateOnly(path, fullSnapshot)).toThrow(/refusing to overwrite/i);
    expect(readFileSync(path, 'utf8')).toBe(firstWrite);
  });

  it('reports candidate metrics from the frozen cell values without rebuilding the baseline', async () => {
    const frozen = JSON.parse(readFileSync(join(process.cwd(), 'tests/fixtures/prompt-attention-baseline.json'), 'utf8')) as MetricBaseline;
    const altered = JSON.parse(JSON.stringify(frozen)) as MetricBaseline;
    altered.cells[0].dynamic.chars = 987654;
    altered.cells[0].layerSum.chars = 987654 + altered.cells[0].persona.chars + altered.cells[0].tools.chars;
    const { snapshotSha256: _ignored, ...payload } = altered;
    altered.snapshotSha256 = canonicalSnapshotDigest(payload);
    const report = await reportCandidate(altered);
    expect(report.cells[0].before.dynamic.chars).toBe(987654);
    expect(report.cells[0].after.dynamic.chars).not.toBe(987654);
    expect(report.baseline.snapshotSha256).toBe(altered.snapshotSha256);
    expect(report.baseline.fingerprints).toEqual(frozen.fingerprints);
    const frozenRunner = frozen.fingerprints.productionTs.find(entry => entry.path === 'src/dispatcher/agent-runner.ts')!;
    const candidateRunner = report.candidate.fingerprints.productionTs.find(entry => entry.path === 'src/dispatcher/agent-runner.ts')!;
    expect(candidateRunner.sha256).not.toBe(frozenRunner.sha256);
  });
});
