import type { ContractArtifactStore, RunRecord } from '../domain/execution-contract.js';
export declare function verificationFailureDiagnostic(run: Pick<RunRecord, 'id' | 'stdout' | 'stderr'>, artifacts: ContractArtifactStore | undefined): Promise<{
    baseline: string;
    output: string;
    counts: {
        passed: number;
        failed: number;
        skipped: number;
        total: number | null;
    } | null;
    suites: string[];
    assertion: {
        file: string;
        line: number;
        column: number;
        kind: string;
    } | null;
}>;
