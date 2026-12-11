import { describe, expect, it } from 'vitest';
import {
  checklistProgress,
  flippedChecklistRefs,
  isSafeChecklistPath,
  parseOpenSpecChecklist,
  resolveChecklistContract,
  resolveChainChecklistContract,
  validateChecklistSnapshot,
  validateOpenSpecChecklistContractV1,
  type ChecklistItem,
  type OpenSpecChecklistContractV1,
} from '../../src/domain/openspec-checklist.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';

const contract: OpenSpecChecklistContractV1 = {
  checklistContractVersion: 1,
  artifactsPath: '/repo/openspec/changes/add-tab',
  tasksPath: '/repo/openspec/changes/add-tab/tasks.md',
};
const markdown = '- [ ] Add model <!-- dsh-task:1.1 -->\n  - [x] <!-- dsh-task:1.2 --> Add tests';
const items: ChecklistItem[] = [
  { ref: '1.1', text: 'Add model', done: false, line: 1 },
  { ref: '1.2', text: 'Add tests', done: true, line: 2 },
];
const diff = [
  '--- a/openspec/changes/add-tab/tasks.md',
  '+++ b/openspec/changes/add-tab/tasks.md',
  '@@ -1,2 +1,2 @@',
  '-- [ ] Add model <!-- dsh-task:1.1 -->',
  '+- [x] Add model <!-- dsh-task:1.1 -->',
  '-- [ ] Add tests <!-- dsh-task:1.2 -->',
  '+- [x] Add tests <!-- dsh-task:1.2 -->',
].join('\n');

describe('OpenSpec checklist contract v1', () => {
  it('validates only the paths contract', () => {
    const valid = validateOpenSpecChecklistContractV1(contract);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value).toEqual(contract);
    }
    // Legacy P handoffs that still carry taskRefs stay readable.
    expect(validateOpenSpecChecklistContractV1({ ...contract, taskRefs: ['1.1'] }).ok).toBe(true);
    const bad = validateOpenSpecChecklistContractV1({ ...contract, checklistContractVersion: 2, tasksPath: '../tasks.md' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.every((e) => e.startsWith('[checklist-contract]'))).toBe(true);
  });

  it('rejects unsafe paths and real NUL', () => {
    expect(isSafeChecklistPath('/repo\0bad')).toBe(false);
    expect(validateOpenSpecChecklistContractV1({ ...contract, artifactsPath: '/repo/../bad' }).ok).toBe(false);
    expect(validateOpenSpecChecklistContractV1({ ...contract, tasksPath: '/repo/openspec/changes/add-tab/other.md' }).ok).toBe(false);
  });

  it('parses marker before and after text with line and state', () => {
    expect(parseOpenSpecChecklist(markdown)).toEqual({ ok: true, value: items });
    expect(parseOpenSpecChecklist('- [ ] <!-- dsh-task:1.1 -->').ok).toBe(false);
    expect(parseOpenSpecChecklist('prefix - [ ] Fake <!-- dsh-task:1.1 -->').ok).toBe(false);
  });

  it('rejects malformed marker entries', () => {
    const result = parseOpenSpecChecklist('- [ ] x <!-- dsh-task:bad ref -->\n- [ ] x <!-- dsh-task:1.1 -->\n- [ ] y <!-- dsh-task:1.1 -->\n<!-- dsh-task:2 -->');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join('; ')).toMatch(/invalid ref|duplicate ref|not a checkbox/);
  });

  it('accepts text drift and checkbox reordering in the snapshot', () => {
    expect(validateChecklistSnapshot(contract, markdown)).toEqual({ ok: true, value: items });
    const renamed = '- [x] Add the model differently <!-- dsh-task:1.2 -->\n- [ ] Rename me <!-- dsh-task:1.1 -->';
    const result = validateChecklistSnapshot(contract, renamed);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.map((item) => item.ref)).toEqual(['1.2', '1.1']);
    // Missing and extra refs no longer fail.
    expect(validateChecklistSnapshot(contract, '- [ ] Only one <!-- dsh-task:9.9 -->').ok).toBe(true);
  });

  it('computes progress from the real checkbox state', () => {
    expect(checklistProgress(items)).toEqual({ done: 1, total: 2, unfinished: ['1.1'] });
  });

  it('collects only refs flipped from unchecked to checked in a diff', () => {
    expect(flippedChecklistRefs(diff)).toEqual(['1.1', '1.2']);
    expect(flippedChecklistRefs(diff.replaceAll('\n', '\r\n'))).toEqual(['1.1', '1.2']);
    expect(flippedChecklistRefs('+- [x] A <!-- dsh-task:1.1 -->')).toEqual([]);
    expect(flippedChecklistRefs('-  - [ ] A <!-- dsh-task:x -->\n+  - [x] A <!-- dsh-task:x -->')).toEqual(['x']);
    expect(flippedChecklistRefs('-- [ ] A <!-- dsh-task:1.10 -->\n+- [x] A <!-- dsh-task:1.10 -->')).toEqual(['1.10']);
  });

  it('uses latest completed P handoff and fails closed for missing or malformed latest handoff', () => {
    const task = (id: string) => ({
      id, chainId: 'ch-1', title: id, body: '', assignee: 'p' as const, mode: 'openspec' as const,
      status: 'done' as const, priority: 1, parents: [], children: [], createdBy: 'v' as const, attempts: 0,
      heartbeats: [], sessionId: '', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0,
      reviewStatus: 'not-required' as const,
    });
    const state = {
      chains: new Map(), tasks: new Map([['old', task('old')], ['latest', task('latest')]]), specCards: new Map(),
      handoffs: new Map([
        ['old', { summary: 'old', metadata: { checklist_contract: contract }, completedAt: 1 }],
        ['latest', { summary: 'bad', metadata: {}, completedAt: 2 }],
      ]),
      auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events: [],
    };
    expect(resolveChainChecklistContract(state, 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract({ ...state, tasks: new Map([['latest', task('latest')]]), handoffs: new Map() }, 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract(state, 'other')).toEqual({ kind: 'absent' });

    for (const malformed of [
      { ...contract, checklistContractVersion: 2 },
      { ...contract, artifactsPath: '/repo/openspec/changes/../bad' },
      { ...contract, tasksPath: '/repo/openspec/changes/add-tab/other.md' },
    ]) {
      const latestMalformed = {
        ...state,
        handoffs: new Map([
          ['old', { summary: 'old', metadata: { checklist_contract: contract }, completedAt: 1 }],
          ['latest', { summary: 'bad', metadata: { checklist_contract: malformed }, completedAt: 2 }],
        ]),
      };
      expect(resolveChainChecklistContract(latestMalformed, 'ch-1').kind).toBe('invalid');
    }
  });

  it('resolves a contract without taskRefs', () => {
    const resolved = resolveChecklistContract({ checklist_contract: contract });
    expect(resolved).toEqual({ kind: 'v1', contract });
  });

  it('requires a completed P contract for marked v1 chains and reports unmarked chains as absent', () => {
    const noPState = (checklistContractVersion: 1 | null) => {
      const chain = {
        id: 'ch-1', title: 'c', status: 'planning' as const, rootTaskId: null, specCardId: null,
        ownerSessionId: 's', workspaceDir: '/repo', checklistContractVersion, createdAt: 1,
      };
      return {
        chains: new Map([['ch-1', chain]]), tasks: new Map(), specCards: new Map(),
        handoffs: new Map(), auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events: [],
      };
    };

    expect(resolveChainChecklistContract(noPState(1), 'ch-1').kind).toBe('invalid');
    expect(resolveChainChecklistContract(noPState(null), 'ch-1')).toEqual({ kind: 'absent' });
  });
});
