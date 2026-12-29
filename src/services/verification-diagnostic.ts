import type { ContractArtifactStore, RunRecord } from '../domain/execution-contract.js';
import { parseRunnerSummary } from '../domain/verification-verdict.js';

function relativeSource(file: string): boolean {
  return /^(?:[\w@.-]+\/)*[\w.-]+\.[a-z\d]+$/i.test(file)
    && file.length <= 180 && file.split('/').every(part => part !== '..' && part !== '.');
}

export async function verificationFailureDiagnostic(
  run: Pick<RunRecord, 'id' | 'stdout' | 'stderr'>,
  artifacts: ContractArtifactStore | undefined,
) {
  const outputs = await Promise.allSettled((['stdout', 'stderr'] as const).map(async stream => {
    if (!artifacts?.readOutput || !run[stream].complete) throw new Error('Unavailable bound output');
    const output = await artifacts.readOutput(run.id, stream, run[stream]);
    return output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  }));
  const streams = outputs.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const suites = new Set<string>();
  const reportedCounts = new Map<string, { passed: number; failed: number; skipped: number; total: number | null }>();
  let assertion: { file: string; line: number; column: number; kind: string } | null = null;
  for (const stream of streams) {
    for (const row of stream.matchAll(/^[\t ]*Tests\b[^\r\n]*$/gm)) {
      const cases = parseRunnerSummary(row[0]).cases;
      if (!cases || ![cases.passed, cases.failed, cases.skipped].every(Number.isSafeInteger)) continue;
      const { passed, failed, skipped, total } = cases;
      if (total !== null && (!Number.isSafeInteger(total) || total !== passed + failed + skipped)) continue;
      reportedCounts.set(JSON.stringify([passed, failed, skipped, total]), { passed, failed, skipped, total });
    }
    for (const section of stream.split(/^(?=[\t ]*FAIL[\t ]+)/m)) {
      const suite = /^[\t ]*FAIL[\t ]+(\S+)/.exec(section)?.[1];
      if (!suite || !relativeSource(suite)) continue;
      if (suites.size < 6) suites.add(suite);
      if (assertion) continue;
      const kind = /^(AssertionError|TypeError|ReferenceError|RangeError|Error):/m.exec(section)?.[1];
      const locations = section.matchAll(/^[\t ]*[❯›][\t ]+(\S+?):(\d+):(\d+)(?:\s|$)/gm);
      for (const [, file, line, column] of locations) {
        if (!kind || file !== suite || !Number.isSafeInteger(Number(line)) || !Number.isSafeInteger(Number(column))) continue;
        assertion = { file, line: Number(line), column: Number(column), kind };
        break;
      }
    }
  }
  const counts = reportedCounts.size === 1 ? reportedCounts.values().next().value ?? null : null;
  return {
    baseline: 'not-compared',
    output: streams.length === 2 ? 'complete' : streams.length === 1 ? 'partial' : 'unavailable',
    counts: counts && counts.failed > 0 ? counts : null,
    suites: [...suites],
    assertion,
  };
}
