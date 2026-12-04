import { describe, expect, it } from 'vitest';
import { validatePolicy } from '../../src/domain/contract-policy.js';
import { describeDeliveryMount } from '../../src/dispatcher/contract-context.js';

describe('regression guards for the ch_1_mw4vowas chain pits (already fixed)', () => {
  it('reports a concrete field path instead of a bare $ for an invalid policy candidate', () => {
    const result = validatePolicy({ repo: { repoDir: '/repo', commonGitDir: null, baselineSha: null, targetBranch: 'main' } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.paths[0]).not.toBe('$');
    expect(result.paths[0]).toBe('targets');
  });

  it('keeps the delivery mount statement derived from the descriptor mount', () => {
    expect(describeDeliveryMount('metadata')).toContain('handoff.metadata');
    expect(describeDeliveryMount('handoff' as never)).toContain('handoff.handoff');
  });
});
