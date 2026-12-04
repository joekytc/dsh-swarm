import { describe, expect, it } from 'vitest';
import { adviceEntryLines, adviceTransferErrors, extractAdviceSection } from '../../src/domain/advice-transfer.js';

const ADVICE_A = '- [high] 补充边界条件 — problem: 缺少空输入';
const ADVICE_B = '- [low] 命名对齐 — suggestion: 统一为 kebab-case';

describe('PT pass advice transfer contract', () => {
  it('accepts a body that carries every advice line verbatim', () => {
    const body = [
      '## 本轮任务',
      'implement the plan',
      '',
      '## 评审遗留建议（PT 评审 pass 留档，非阻塞；原文完整复制进 D 卡 body 末尾「评审遗留建议」节，不得删改省略）',
      ADVICE_A,
      ADVICE_B,
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A, ADVICE_B], body })).toEqual([]);
  });

  it('rejects a body that omits the advice section', () => {
    const body = '## 本轮任务\nimplement the plan';
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it('rejects a body that rewrites an advice line', () => {
    const body = [
      '## 评审遗留建议',
      '- [high] 补充边界条件 — problem: 缺少空输入（已自行处理）',
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it('rejects a body that drops one of several advice entries', () => {
    const body = ['## 评审遗留建议', ADVICE_A].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A, ADVICE_B], body }))
      .toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it('rejects an extra advice line that is absent from the accepted PT output', () => {
    const body = ['## 评审遗留建议', ADVICE_A, '- [low] 新增建议 — 无 PT 来源'].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it('rejects a body that carries an advice section when the chain has no PT pass advice', () => {
    const body = ['## 评审遗留建议', ADVICE_A].join('\n');
    expect(adviceTransferErrors({ expectedLines: [], body }))
      .toEqual([expect.stringContaining('advice-not-expected')]);
  });

  it('accepts a body without the advice section when the chain has no PT pass advice', () => {
    expect(adviceTransferErrors({ expectedLines: [], body: '## 本轮任务\nimplement the plan' })).toEqual([]);
  });

  it('reads the section until the next real heading and keeps fenced examples in it', () => {
    const body = [
      '## 评审遗留建议',
      ADVICE_A,
      '',
      '```markdown',
      '## 评审遗留建议 inside a fence',
      '```',
      '',
      '## 其它节',
      'text',
    ].join('\n');
    const section = extractAdviceSection(body);
    expect(section).toContain(ADVICE_A);
    // The section is copied verbatim for the rework transfer, so a fenced
    // example inside it stays part of the section.
    expect(section).toContain('inside a fence');
    // The entry lines exclude fenced examples: an example is not an advice
    // entry and must not satisfy the transfer check.
    expect(adviceEntryLines(body)).toEqual([ADVICE_A]);
  });

  it('reads a section that the role wrapped in a markdown fence', () => {
    // The V context injects the section as a markdown block; a role that copies
    // it verbatim may keep that wrapper. The transfer must still be recognised.
    const body = [
      '## 本轮任务',
      'implement the plan',
      '',
      '```markdown',
      '## 评审遗留建议',
      ADVICE_A,
      '```',
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body })).toEqual([]);
    expect(extractAdviceSection(body)).toContain(ADVICE_A);
  });

  it('rejects duplicate advice sections even when the first one is complete', () => {
    const body = [
      '## 本轮任务',
      'implement the plan',
      '## 评审遗留建议',
      ADVICE_A,
      '## 评审遗留建议',
      ADVICE_A.replace('缺少空输入', '已自行处理'),
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-section-duplicate')]);
  });

  it('rejects an advice section followed by another section', () => {
    const body = [
      '## 评审遗留建议',
      ADVICE_A,
      '  ## 后续说明',
      'other card content',
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-section-not-final')]);
  });

  it('rejects leading or trailing whitespace changes to an advice line', () => {
    for (const changed of [` ${ADVICE_A}`, `${ADVICE_A} `]) {
      const body = ['## 评审遗留建议', changed].join('\n');
      expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
        .toEqual([expect.stringContaining('advice-not-transferred')]);
    }
  });

  it('preserves whitespace that belongs to the authoritative advice line', () => {
    const expected = `${ADVICE_A} `;
    expect(adviceTransferErrors({
      expectedLines: [expected],
      body: ['## 评审遗留建议', expected].join('\n'),
    })).toEqual([]);
    expect(adviceTransferErrors({
      expectedLines: [expected],
      body: ['## 评审遗留建议', expected.trimEnd()].join('\n'),
    })).toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it.each([
    ['out-of-order entries', [ADVICE_A, ADVICE_B], [ADVICE_B, ADVICE_A]],
    ['a duplicated authoritative entry', [ADVICE_A, ADVICE_A], [ADVICE_A]],
  ] as const)('rejects %s', (_case, expectedLines, transferredLines) => {
    const body = ['## 评审遗留建议', ...transferredLines].join('\n');
    expect(adviceTransferErrors({ expectedLines, body }))
      .toEqual([expect.stringContaining('advice-not-transferred')]);
  });

  it('rejects a pseudo heading that only starts with the advice heading text', () => {
    const body = ['## 评审遗留建议说明', ADVICE_A].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-section-heading-invalid')]);
  });

  it('rejects a wrapped advice section when content follows its closing fence', () => {
    const body = [
      '## 本轮任务',
      'implement the plan',
      '```markdown',
      '## 评审遗留建议',
      ADVICE_A,
      '```',
      '## 后续说明',
      'more content',
    ].join('\n');
    expect(adviceTransferErrors({ expectedLines: [ADVICE_A], body }))
      .toEqual([expect.stringContaining('advice-section-not-final')]);
  });
});
