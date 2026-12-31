import type { RunRecord, VerificationScope } from '../domain/execution-contract.js';
type Verdict = {
    status: 'pass' | 'fail' | 'unknown';
    count: number;
    observedFiles?: string[];
    outside?: string[];
};
export declare function scopeReport(scope: VerificationScope, run: RunRecord, output: string, modulePath?: string, requireExactFiles?: boolean): Verdict;
export {};
