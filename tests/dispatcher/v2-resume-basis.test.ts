import { describe, expect, it } from 'vitest';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import { promptAttentionCorpus } from '../helpers/prompt-attention-corpus.js';

describe('V2 resume current basis', () => {
  it.each(promptAttentionCorpus.filter(cell => cell.scenario === 'resume'))(
    '$role retains current basis, upstream and delivery provenance', cell => {
      const result = renderRoleContractDetailed(cell.view, { resume: true });
      for (const entry of [...cell.view.basis, ...cell.view.upstream]) {
        expect(result.text).toContain(entry.text);
        for (const ref of entry.sourceRefs) expect(result.text).toContain(ref);
      }
      for (const entry of cell.view.delivery) {
        for (const ref of entry.sourceRefs) expect(result.text).toContain(ref);
      }
    },
  );

  it('projects reference provenance by entry status and preserves unowned refs', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, basis: [
      { id: 'active', text: 'ACTIVE', status: 'current' as const, producer: 'system' as const, sourceRefs: ['ref:shared'] },
      { id: 'unknown', text: 'UNCERTAIN', status: 'unknown' as const, producer: 'system' as const, sourceRefs: ['ref:uncertain'] },
      { id: 'old', text: 'OLD', status: 'historical' as const, producer: 'system' as const, sourceRefs: ['ref:old', 'ref:shared', 'ref:historical-only'] },
    ], references: ['ref:old', 'ref:shared', 'ref:uncertain', 'ref:unowned'] };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('- ref:uncertain [unknown-basis:unknown, unknown-view]');
    expect(prompt).toContain('- ref:old [unknown-view]');
    expect(prompt).not.toContain('ref:historical-only');
    expect(prompt).toContain('- ref:shared [current-basis:active, unknown-view]');
    expect(prompt).toContain('- ref:unowned [unknown-view]');
  });

  it('distinguishes delivery and issue provenance when references overlap', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view,
      basis: [
        { id: 'current', text: 'CURRENT', status: 'current' as const, producer: 'system' as const, sourceRefs: ['ref:mixed'] },
        { id: 'uncertain', text: 'UNCERTAIN', status: 'unknown' as const, producer: 'system' as const, sourceRefs: ['ref:mixed'] },
      ],
      delivery: [{ id: 'old-delivery', text: 'OLD_DELIVERY', status: 'historical' as const, producer: 'system' as const, sourceRefs: ['ref:old-delivery'] }],
      issues: [{ ref: 'ref:mixed', status: 'open' as const, sourceRefs: ['ref:issue-source'] }],
      recovery: { ...cell.view.recovery!, currentIssueRefs: ['ref:mixed'] },
      references: ['ref:mixed', 'ref:old-delivery'],
    };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('[historical; producer=system] OLD_DELIVERY');
    expect(prompt).toContain('- ref:old-delivery [unknown-view]');
    expect(prompt).toContain('- ref:mixed [current-basis:current, unknown-basis:uncertain, current-issue:ref:mixed, unknown-view]');
    expect(prompt).toContain('open issue ref=ref:mixed');
  });

  it('keeps a noncurrent resolved issue reference as an independently unknown view origin', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, issues: [{ ref: 'ref:resolved-old', status: 'resolved' as const, sourceRefs: [] }],
      recovery: { ...cell.view.recovery!, currentIssueRefs: [] }, references: ['ref:resolved-old'] };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('- ref:resolved-old [unknown-view]');
    expect(prompt).not.toContain('resolved issue ref=ref:resolved-old');
  });

  it.each([
    { name: 'current only', statuses: ['current'], viewRef: false, expected: '- ref:case [current-basis:e0]' },
    { name: 'unknown only', statuses: ['unknown'], viewRef: false, expected: '- ref:case [unknown-basis:e0]' },
    { name: 'historical only', statuses: ['historical'], viewRef: false, expected: null },
    { name: 'unowned view', statuses: [], viewRef: true, expected: '- ref:case [unknown-view]' },
    { name: 'current and unknown', statuses: ['current', 'unknown'], viewRef: false, expected: '- ref:case [current-basis:e0, unknown-basis:e1]' },
    { name: 'current and historical', statuses: ['current', 'historical'], viewRef: false, expected: '- ref:case [current-basis:e0]' },
    { name: 'historical and view', statuses: ['historical'], viewRef: true, expected: '- ref:case [unknown-view]' },
    { name: 'current and view', statuses: ['current'], viewRef: true, expected: '- ref:case [current-basis:e0, unknown-view]' },
    { name: 'unknown and view', statuses: ['unknown'], viewRef: true, expected: '- ref:case [unknown-basis:e0, unknown-view]' },
  ] as const)('renders reference origin truth table: $name', ({ statuses, viewRef, expected }) => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const basis = statuses.map((status, index) => ({ id: `e${index}`, text: `TEXT${index}`, status, producer: 'system' as const, sourceRefs: ['ref:case'] }));
    const view = { ...cell.view, task: [], basis, upstream: [], delivery: [], revisions: { active: [], pending: [] }, issues: [], references: viewRef ? ['ref:case'] : [], recovery: { ...cell.view.recovery!, sourceRefs: [], currentIssueRefs: [] } };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('引用（按来源状态）：');
    if (expected) expect(prompt).toContain(expected); else expect(prompt).not.toContain('ref:case');
  });

  it('preserves independent current issue, recovery and unclassified view origins', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, task: [], basis: [], upstream: [], delivery: [], revisions: { active: [], pending: [] },
      issues: [{ ref: 'ref:issue', status: 'open' as const, sourceRefs: ['ref:shared-origin'] }],
      recovery: { ...cell.view.recovery!, currentIssueRefs: ['ref:issue'], sourceRefs: ['ref:shared-origin'] },
      references: ['ref:shared-origin'] };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('- ref:issue [current-issue:ref:issue]');
    expect(prompt).toContain('- ref:shared-origin [current-issue:ref:issue, current-recovery, unknown-view]');
  });

  it('retains unique unknown and resolved current issue sources with their own status', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, task: [], basis: [], upstream: [], delivery: [], revisions: { active: [], pending: [] }, references: [],
      issues: [
        { ref: 'ref:unknown-issue', status: 'unknown' as const, sourceRefs: ['ref:unknown-review'] },
        { ref: 'ref:resolved-issue', status: 'resolved' as const, sourceRefs: ['ref:resolved-review'] },
      ],
      recovery: { ...cell.view.recovery!, currentIssueRefs: ['ref:unknown-issue', 'ref:resolved-issue'], sourceRefs: [] } };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('- ref:unknown-issue [unknown-issue:ref:unknown-issue]');
    expect(prompt).toContain('- ref:unknown-review [unknown-issue:ref:unknown-issue]');
    expect(prompt).toContain('- ref:resolved-issue [resolved-issue:ref:resolved-issue]');
    expect(prompt).toContain('- ref:resolved-review [resolved-issue:ref:resolved-issue]');
  });

  it('retains a current issue reference when its issue object is missing', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, task: [], basis: [], upstream: [], delivery: [], revisions: { active: [], pending: [] }, issues: [], references: [],
      recovery: { ...cell.view.recovery!, currentIssueRefs: ['ref:missing-issue'], sourceRefs: [] } };
    const prompt = renderRoleContractDetailed(view, { resume: true }).text;
    expect(prompt).toContain('- ref:missing-issue [unknown-issue:ref:missing-issue]');
    expect(prompt).toContain('issue ref=ref:missing-issue status=unknown');
  });

  it('combines equal delivery sets while preserving distinct optional keys', () => {
    const w2 = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const w3 = promptAttentionCorpus.find(value => value.role === 'w3' && value.scenario === 'resume')!;
    expect(renderRoleContractDetailed(w2.view).text).toContain('required=declared=[page_path, kb_url, publication]');
    const differing = renderRoleContractDetailed(w3.view).text;
    expect(differing).toContain('required=[page_path, kb_url, publication]');
    expect(differing).toContain('declared=[page_path, kb_url, publication, report]');
  });

  it('keeps unknown basis explicit without replaying historical basis', () => {
    const cell = promptAttentionCorpus.find(value => value.role === 'w2' && value.scenario === 'resume')!;
    const view = { ...cell.view, basis: [
      ...cell.view.basis,
      { id: 'unknown-basis', text: 'UNKNOWN_BASIS', status: 'unknown' as const, producer: 'system' as const, sourceRefs: [] },
      { id: 'old-basis', text: 'HISTORICAL_BASIS', status: 'historical' as const, producer: 'system' as const, sourceRefs: [] },
    ] };
    const result = renderRoleContractDetailed(view, { resume: true });
    expect(result.text).toContain('UNKNOWN_BASIS');
    expect(result.text).not.toContain('HISTORICAL_BASIS');
  });
});
