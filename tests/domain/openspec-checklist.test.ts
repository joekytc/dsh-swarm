import { describe, expect, it } from 'vitest';
import { isSafeChecklistPath, parseOpenSpecChecklist, validateChecklistReport, validateChecklistSnapshot, validateOpenSpecChecklistContractV1, resolveChainChecklistContract, type ChecklistItem, type OpenSpecChecklistContractV1 } from '../../src/domain/openspec-checklist.js';

const contract: OpenSpecChecklistContractV1 = { checklistContractVersion: 1, artifactsPath: '/repo/openspec/changes/add-tab', tasksPath: '/repo/openspec/changes/add-tab/tasks.md', taskRefs: ['1.1', '1.2'] };
const markdown = '- [ ] Add model <!-- dsh-task:1.1 -->\n  - [x] <!-- dsh-task:1.2 --> Add tests';
const items: ChecklistItem[] = [{ ref: '1.1', text: 'Add model', done: false, line: 1 }, { ref: '1.2', text: 'Add tests', done: true, line: 2 }];

describe('OpenSpec checklist contract v1', () => {
  it('validates contract fields and stable errors', () => {
    const valid = validateOpenSpecChecklistContractV1(contract);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.checklistContractVersion).toBe(1);
      expect(valid.value.tasksPath).toBe('/repo/openspec/changes/add-tab/tasks.md');
      expect(valid.value.taskRefs).toEqual(['1.1', '1.2']);
    }
    const bad = validateOpenSpecChecklistContractV1({ ...contract, checklistContractVersion: 2, tasksPath: '../tasks.md', taskRefs: ['1.1', '1.1'] });
    expect(bad.ok).toBe(false); if (!bad.ok) expect(bad.errors.every((e) => e.startsWith('[checklist-contract]'))).toBe(true);
  });
  it('rejects unsafe paths and real NUL', () => {
    expect(isSafeChecklistPath('/repo\0bad')).toBe(false);
    expect(validateOpenSpecChecklistContractV1({ ...contract, artifactsPath: '/repo/../bad' }).ok).toBe(false);
  });
  it('parses marker before and after text with line and state', () => {
    expect(parseOpenSpecChecklist(markdown)).toEqual({ ok: true, value: items });
    expect(parseOpenSpecChecklist('- [ ] <!-- dsh-task:1.1 -->').ok).toBe(false);
    expect(parseOpenSpecChecklist('prefix - [ ] Fake <!-- dsh-task:1.1 -->').ok).toBe(false);
  });
  it('rejects malformed marker entries', () => {
    const result = parseOpenSpecChecklist('- [ ] x <!-- dsh-task:bad ref -->\n- [ ] x <!-- dsh-task:1.1 -->\n- [ ] y <!-- dsh-task:1.1 -->\n<!-- dsh-task:2 -->');
    expect(result.ok).toBe(false); if (!result.ok) expect(result.errors.join('; ')).toMatch(/invalid ref|duplicate ref|not a checkbox/);
  });
  it('validates snapshot refs and order', () => {
    expect(validateChecklistSnapshot(contract, markdown)).toEqual({ ok: true, value: items });
    const wrong = validateChecklistSnapshot({ ...contract, taskRefs: ['1.2', '1.1'] }, markdown); expect(wrong.ok).toBe(false);
  });
  it('requires explicit v1 report refs and preserves exact text', () => {
    expect(validateChecklistReport(items, { tasks: items.map(({ ref, text, done }) => ({ ref, text, done })) })).toEqual({ ok: true, value: items });
    expect(validateChecklistReport(items, { tasks: [{ text: 'Add model', done: false }, { text: 'Add tests', done: true }] })).toEqual({ ok: false, errors: expect.any(Array) });
    expect(validateChecklistReport(items, { tasks: [{ text: 'Add model', done: false }, { text: 'Add tests', done: true }] }, 'legacy')).toEqual({ ok: true, value: items });
    expect(validateChecklistReport(items, { tasks: [{ ref: '1.1', text: ' Add model', done: false }, { ref: '1.2', text: 'Add tests', done: true }] }).ok).toBe(false);
  });
  it('reports expected and submitted task counts when checklist report length differs', () => {
    const result = validateChecklistReport(items, { tasks: [{ ref: '1.1', text: 'Add model', done: false }] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join('; ')).toContain('期望 2 项');
      expect(result.errors.join('; ')).toContain('提交 1 项');
    }
  });
  it('shows the exact expected and submitted text and asks to copy from tasks.md', () => {
    const result = validateChecklistReport(items, { tasks: [
      { ref: '1.1', text: 'Add model', done: false },
      { ref: '1.2', text: 'Add tests later', done: true },
    ] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const mismatch = result.errors.find((message) => message.includes('mismatch 第 2 项')) ?? '';
      expect(mismatch).toContain('合同「Add tests」');
      expect(mismatch).toContain('你提交「Add tests later」');
      expect(mismatch).toContain('从 tasks.md 逐字复制');
    }
  });
  it('uses latest completed P handoff and fails closed for missing or malformed latest handoff', () => {
    const task = (id: string) => ({ id, chainId: 'ch-1', title: id, body: '', assignee: 'p' as const, mode: 'openspec' as const, status: 'done' as const, priority: 1, parents: [], children: [], createdBy: 'v' as const, attempts: 0, heartbeats: [], sessionId: '', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' as const });
    const state = { chains: new Map(), tasks: new Map([['old', task('old')], ['latest', task('latest')]]), specCards: new Map(), handoffs: new Map([['old', { summary: 'old', metadata: { checklist_contract: contract }, completedAt: 1 }], ['latest', { summary: 'bad', metadata: {}, completedAt: 2 }]]), auditWarnings: new Map(), events: [] };
    expect(resolveChainChecklistContract(state, 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract({ ...state, tasks: new Map([['latest', task('latest')]]), handoffs: new Map() }, 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract(state, 'other')).toEqual({ kind: 'legacy' });

    for (const malformed of [
      { ...contract, checklistContractVersion: 2 },
      { ...contract, artifactsPath: '/repo/openspec/changes/../bad' },
      { ...contract, taskRefs: ['1.1', '1.1'] },
    ]) {
      const latestMalformed = { ...state, handoffs: new Map([
        ['old', { summary: 'old', metadata: { checklist_contract: contract }, completedAt: 1 }],
        ['latest', { summary: 'bad', metadata: { checklist_contract: malformed }, completedAt: 2 }],
      ]) };
      expect(resolveChainChecklistContract(latestMalformed, 'ch-1').kind).toBe('invalid');
    }
  });

  it('requires a completed P contract for marked v1 chains but keeps unmarked chains legacy', () => {
    const noPState = (checklistContractVersion: 1 | null) => {
      const chain = {
        id: 'ch-1', title: 'c', status: 'planning' as const, rootTaskId: null, specCardId: null,
        ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion, createdAt: 1,
      };
      return {
        chains: new Map([['ch-1', chain]]), tasks: new Map(), specCards: new Map(),
        handoffs: new Map(), auditWarnings: new Map(), events: [],
      };
    };

    expect(resolveChainChecklistContract(noPState(1), 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract(noPState(null), 'ch-1')).toEqual({ kind: 'legacy' });
  });

  it('rejects snapshot missing, extra, and unexpected refs separately', () => {
    const missing = validateChecklistSnapshot(contract, '- [ ] Add model <!-- dsh-task:1.1 -->');
    expect(missing.ok).toBe(false);
    const extra = validateChecklistSnapshot(contract, markdown + '\n- [ ] Extra <!-- dsh-task:1.3 -->');
    expect(extra.ok).toBe(false);
    const unexpected = validateChecklistSnapshot(contract, '- [ ] Add model <!-- dsh-task:1.1 -->\n- [x] Other <!-- dsh-task:9.9 -->');
    expect(unexpected.ok).toBe(false);
    if (!unexpected.ok) expect(unexpected.errors.join('; ')).toContain('unexpected');
  });

  it('rejects blank report text in strict v1 mode', () => {
    const whitespaceItems = [{ ...items[0], text: '   ' }, items[1]];
    const blank = validateChecklistReport(whitespaceItems, { tasks: [
      { ref: '1.1', text: '   ', done: false },
      { ref: '1.2', text: 'Add tests', done: true },
    ] });
    expect(blank.ok).toBe(false);
  });
});
