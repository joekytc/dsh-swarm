import { expect, it, vi } from 'vitest';
import { buildProductionCardText, jsonReport, runGate } from '../../scripts/prompt-budget-check.mjs';
import * as renderer from '../../src/dispatcher/contract-context.js';
import { staticViewFixture } from '../helpers/role-contract-view-fixture.js';
import { renderRoleContractStatic } from '../../src/dispatcher/contract-context.js';

it('W2 starts from the adopted plan without inventing a page path', async () => {
  const f = staticViewFixture('w2');
  try {
    const text = buildProductionCardText(f, false);
    expect(text).not.toContain('pagePath=missing');
    expect(text).not.toContain('缺少必要绑定');
    expect(text).toContain('pagePath=auto');
    expect(text).toContain('首发');
  } finally { await f.dispose(); }
});

it('measures L3 from projected recovery facts rather than the first-card view', async () => {
  const renderDelta = vi.spyOn(renderer, 'renderTurnDelta');
  try {
    const report = await runGate('b');
    const { track2 } = jsonReport(report, 'b');
    expect(track2.source).toBe('fixture-rendered');
    expect(track2.vOrchestration.source).toBe('fixture-builder');
    for (const row of report.track2Rows) {
      expect(track2.l1StaticCandidate[row.role]).toEqual({ chars: row.l1Chars });
      expect(track2.l3Candidate[row.role]).toEqual({ chars: row.resumeChars, ratio: row.resumeRatio, ...row.l3Shape });
      expect(track2.l2ConservativeReload[row.role]).toEqual({ chars: row.reloadChars, ratio: row.reloadRatio, ...row.reloadShape });
      const withRunner = track2.withRunnerAdditions[row.role]!;
      if (row.role === 'pt' || row.role === 'dt') {
        // Review dispatch always adds this note when the attempt owns the review target.
        const chars = '\n\n本轮评审目标由系统在执行开始时绑定；kanban_complete 的 review_evidence 无需填写 target。目标发生变化时必须重新评审。'.length;
        expect(withRunner).toEqual({ initialChars: row.chars + chars, deltaCandidateChars: row.resumeChars + chars, reloadChars: row.reloadChars + chars });
        if (row.role === 'pt') expect(withRunner.initialChars).toBeLessThanOrEqual(1900);
      } else {
        expect(withRunner).toEqual({ initialChars: row.chars, deltaCandidateChars: row.resumeChars, reloadChars: row.reloadChars });
      }
    }
    expect(report.vOrchestration).toMatchObject({
      initialChars: expect.any(Number), resumeChars: expect.any(Number), resumeRatio: expect.any(Number),
    });
    const expected = ['v', 'p', 'pt', 'd', 'w2', 'dt', 'w3'];
    const retainedCalls = renderDelta.mock.calls.flatMap((call, i) => call[1]?.snapshotCard === true
      ? [{ call, result: renderDelta.mock.results[i]! }] : []);
    expect(retainedCalls.map(({ call: [view] }) => view.role)).toEqual(expected);
    expect(track2.resumeRatioBasis).toContain('exact current L2 independently retained');
    for (const [{ call: [view, options], result }, row] of retainedCalls.map((call, i) =>
      [call, report.track2Rows[i]!] as const)) {
      expect(view.scenario, view.role).toBe('resume');
      expect(view.recovery?.runtimeInterruption?.detail, view.role).toBe('The host socket closed.');
      expect(view.recovery?.continuationNote, view.role).toBe('Recheck the same operation before continuing.');
      expect(view.recovery?.sourceRefs, view.role).toEqual([expect.stringMatching(/^event:\d+$/), expect.stringMatching(/^event:\d+$/)]);
      expect(options?.task?.status, view.role).toBe('running');
      expect(row.resumeChars, view.role).toBe(result.value.length);
      expect(row.resumeRatio, view.role).toBeLessThanOrEqual(0.45);
      expect(row.reloadChars, view.role).toBeGreaterThan(row.resumeChars);
      expect(row.unverifiedDeltaChars, view.role).toBeGreaterThan(row.resumeChars);
    }
  } finally {
    renderDelta.mockRestore();
  }
});

it('measures D through buildContext with the persisted anchor and full file list', async () => {
  const fixture = staticViewFixture('d');
  try {
    const text = buildProductionCardText(fixture, false);
    expect(text).toContain('## D delivery worktree anchor');
    const anchors = fixture.state.runtime.deliveryAnchors.get(fixture.task.id)!;
    expect(anchors).toHaveLength(1);
    const anchor = anchors[0]!;
    expect(anchor.worktreeDir).toMatch(/\/worktrees\/t_d$/);
    // The anchor is delivery evidence, so it renders in the binding block under
    // `## 依据与审计` (one indent level), exactly once per fact.
    const trimmedLines = text.split('\n').map(line => line.trim());
    expect(trimmedLines.filter(line => line === `- worktreeDir=${anchor.worktreeDir}`)).toHaveLength(1);
    expect(trimmedLines.filter(line => line === '- baseSha=' + 'a'.repeat(40))).toHaveLength(1);
    expect(text.split('\n')).toContain('绑定：');
    expect(anchor.initialStatusSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(text.split('\n')).toContain(`- initial status sha256: ${anchor.initialStatusSha256}`);
    expect(text.split('\n')).toContain('- initial files:  M src/dispatcher/task-context.ts,  M tests/dispatcher/task-context.test.ts');
    expect(text).toContain('required=[commit_hash, branch, worktree_dir, tdd]');
    expect(text).toContain('declared=[changed_files, commit_hash, branch, worktree_dir, tdd, push, delegation, package_assessment, no_code_change]');
    expect(text.length).toBeLessThanOrEqual(2350);
    // The worktree-scope rule is a cross-card D rule: it is delivered in the D
    // static layer (L1, the system prompt), so it is asserted there and the
    // per-card anchor stays free of it.
    expect(renderRoleContractStatic('d')).toContain('编辑、测试、Git 操作仅限绑定工作树；不得创建、选择或报告其他工作树');
    expect(text).not.toContain('编辑、测试、Git 操作仅限绑定工作树；不得创建、选择或报告其他工作树');
    const longest = text.split('\n').sort((left, right) => right.length - left.length)[0]!;
    expect(longest.length, longest).toBeLessThanOrEqual(200);
  } finally {
    await fixture.dispose();
  }
});

it('flags machine JSON and long lines introduced only during continuation', async () => {
  const delta = renderer.renderTurnDelta;
  const card = renderer.renderCardFacts;
  const mutatedDelta = vi.spyOn(renderer, 'renderTurnDelta').mockImplementation((view, options) => {
    const text = delta(view, options);
    return view.role === 'p' ? `${text}\n{"unexpected":"serialized state"}\n${'- Extra continuation instruction.\n'.repeat(50)}` : text;
  });
  const mutatedReload = vi.spyOn(renderer, 'renderCardFacts').mockImplementation((view, options) => {
    const text = card(view, options);
    return view.role === 'p' && view.scenario === 'resume' ? `${text}\n${'x'.repeat(251)}` : text;
  });
  try {
    const report = await runGate('b');
    const row = report.track2Rows.find(candidate => candidate.role === 'p')!;
    expect(row.jsonChars).toBe(0);
    expect(row.advisory).toEqual(expect.arrayContaining([
      expect.stringMatching(/^resume followup: chars \d+>1250$/),
    ]));
    expect(row.maxLine).toBeLessThanOrEqual(200);
    expect(row.blocking).toEqual(expect.arrayContaining([
      expect.stringMatching(/^resume followup: jsonChars \d+>0$/),
      expect.stringMatching(/^delivered request: jsonChars /),
      'L2 conservative reload: maxLine 251>200',
    ]));
  } finally {
    mutatedReload.mockRestore();
    mutatedDelta.mockRestore();
  }
});
