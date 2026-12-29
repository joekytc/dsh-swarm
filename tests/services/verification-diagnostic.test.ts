import { describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '../../src/domain/execution-contract.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { verificationFailureDiagnostic } from '../../src/services/verification-diagnostic.js';

async function outputFixture(stdout: string, stderr: string, truncated = false) {
  const artifacts = new MemoryExecutionArtifacts();
  const id = 'green-fixture';
  const run: Pick<RunRecord, 'id' | 'stdout' | 'stderr'> = {
    id,
    stdout: await artifacts.putOutput(id, 'stdout', { text: stdout, truncated }),
    stderr: await artifacts.putOutput(id, 'stderr', { text: stderr, truncated: false }),
  };
  return { artifacts, run };
}

describe('bounded failed verification diagnostics', () => {
  it('omits conflicting counts and non-project locations', async () => {
    const { artifacts, run } = await outputFixture('Tests  2 failed | 18 passed (20)',
      'Tests  1 failed | 19 passed (20)\n FAIL  /host/test.ts\n FAIL  ../test.ts\n FAIL  \u001b[31mtests/ok.test.ts\u001b[0m\nAssertionError: private-output-marker\n ❯ tests/ok.test.ts:6:5');
    const result = await verificationFailureDiagnostic(run, artifacts);
    expect(result).toEqual({ baseline: 'not-compared', output: 'complete', counts: null,
      suites: ['tests/ok.test.ts'], assertion: { file: 'tests/ok.test.ts', line: 6, column: 5, kind: 'AssertionError' } });
  });

  it('returns missing evidence when the stream is incomplete or fails integrity checks', async () => {
    const { artifacts, run } = await outputFixture('Tests  2 failed (2)', '', true);
    const read = vi.spyOn(artifacts, 'readOutput').mockRejectedValue(new Error('private-output-marker'));
    expect(await verificationFailureDiagnostic(run, artifacts)).toEqual({ baseline: 'not-compared',
      output: 'unavailable', counts: null, suites: [], assertion: null });
    expect(read).toHaveBeenCalledExactlyOnceWith(run.id, 'stderr', run.stderr);
  });
});
