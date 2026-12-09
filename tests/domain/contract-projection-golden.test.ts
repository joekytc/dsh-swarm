import { describe, expect, it } from 'vitest';
import { applyContractEvent, emptyContractIndex } from '../../src/domain/contract-projection.js';
import { canonicalDigest, type ContractEvent, type PendingPublicationRecord } from '../../src/domain/execution-contract.js';

const requested: PendingPublicationRecord = {
  requestId: 'publication-example', taskId: 'task-example', phase: 'w2',
  sourceRefs: [{ id: 'delivery-example', revision: 1, digest: 'a'.repeat(64) }],
  pagePath: 'example/page', contentDigest: 'b'.repeat(64), step: 'requested', result: null,
};
const result = { path: 'example/result.json', sha256: 'c'.repeat(64), mediaType: 'application/json', complete: true };
const verifiedResult = { ...result, path: 'example/verified.json', sha256: 'd'.repeat(64) };
const events: ContractEvent[] = [
  { type: 'contract/publication-checkpoint', chainId: 'chain-example', publication: requested },
  { type: 'contract/publication-checkpoint', chainId: 'chain-example', publication: { ...requested, step: 'written', result } },
  { type: 'contract/publication-checkpoint', chainId: 'chain-example', publication: { ...requested, step: 'verified', result: verifiedResult } },
];

describe('contract projection synthetic replay', () => {
  it('preserves prior revisions and projects the verified checkpoint', () => {
    const initial = emptyContractIndex();
    const requestedIndex = applyContractEvent(initial, events[0]!);
    const writtenIndex = applyContractEvent(requestedIndex, events[1]!);
    const verifiedIndex = applyContractEvent(writtenIndex, events[2]!);
    expect(initial.pendingPublications.size).toBe(0);
    expect(requestedIndex.pendingPublications.get(requested.requestId)?.step).toBe('requested');
    expect(writtenIndex.pendingPublications.get(requested.requestId)?.step).toBe('written');
    expect(verifiedIndex.pendingPublications.get(requested.requestId)?.step).toBe('verified');
    expect(canonicalDigest([...verifiedIndex.pendingPublications])).toBe('72a9760b861eef9bc4ea5d914cce685200d5dcf5b7b1dce5a2ffde60865c6b5c');
    for (const key of Object.keys(initial) as Array<keyof typeof initial>) {
      expect(verifiedIndex[key], key).not.toBe(writtenIndex[key]);
    }
  });
});
