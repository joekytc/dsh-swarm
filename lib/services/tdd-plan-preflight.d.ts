import { type TddTestScope } from '../domain/tdd-plan.js';
import { type ArtifactRef, type ContractArtifactStore } from '../domain/execution-contract.js';
export type TddPlanPreflightResult = {
    ok: true;
    baseline: {
        ref: string;
        sha: string;
    } | null;
    scope: TddTestScope | null;
    source: {
        ok: true;
        path: string | null;
        anchor: string | null;
    };
} | {
    ok: false;
    code: 'tdd-baseline-unresolved' | 'tdd-source-unverified' | 'tdd-runner-already-available' | 'tdd-plan-invalid' | 'tdd-runner-undetermined' | 'tdd-test-pattern-ambiguous' | 'tdd-scan-incomplete';
    reason: string;
    baseline?: {
        ref: string;
        sha: string;
    } | null;
    evidence?: string[];
    scan?: RunnerScan;
    customScriptFacts?: CustomScriptFact[];
    recommendation?: {
        runner: string;
        command: string[];
        source: string;
        testPattern: string[];
        evidence: string[];
    };
};
export interface RunnerScan {
    complete: boolean;
    outcomes: Array<{
        path: string;
        status: 'observed' | 'absent' | 'unreadable' | 'unexamined';
    }>;
    errors: Array<{
        operation: 'enumerate' | 'read';
        path: string;
        code: string;
    }>;
}
export interface CustomScriptFact {
    source: string;
    command: string;
    localTargets: string[];
}
export interface RunnerScanArtifactRecord {
    version: 1;
    kind: 'tdd-runner-scan';
    context: {
        repoDir: string;
        targetBranch: string | null;
        baseline: {
            ref: string;
            sha: string;
        } | null;
    };
    scan: RunnerScan;
    evidence: string[];
    customScriptFacts: CustomScriptFact[];
    recommendation: RunnerRecommendation | null;
    sourceRefs: string[];
}
export declare function createRunnerScanArtifactRecord(input: {
    repoDir: string;
    targetBranch: string | null;
    baseline: {
        ref: string;
        sha: string;
    } | null;
    scan: RunnerScan;
    evidence?: readonly string[];
    customScriptFacts?: readonly CustomScriptFact[];
    recommendation?: RunnerRecommendation;
}): RunnerScanArtifactRecord | null;
export declare function persistRunnerScanArtifact(store: ContractArtifactStore | undefined, record: RunnerScanArtifactRecord): Promise<{
    ok: true;
    ref: ArtifactRef;
    record: RunnerScanArtifactRecord;
} | {
    ok: false;
    reason: 'store-unavailable' | 'record-invalid' | 'store-failed';
}>;
export declare function readRunnerScanArtifact(store: ContractArtifactStore | undefined, rawRef: unknown, expected: {
    repoDir: string;
    targetBranch?: string | null;
    baselineSha?: string | null;
}): Promise<{
    ok: true;
    ref: ArtifactRef;
    record: RunnerScanArtifactRecord;
} | {
    ok: false;
    reason: 'store-unavailable' | 'invalid-ref' | 'artifact-unavailable' | 'artifact-invalid' | 'context-mismatch';
}>;
/** Read-only clarification preflight. It checks the selected plan against the captured repo baseline;
 * it never installs packages, writes files, or executes the proposed test command. */
export declare function preflightTddPlan(repoDir: string, targetBranch: string | null, rawPlan: unknown, baselineOverride?: {
    ref: string;
    sha: string;
} | null): Promise<TddPlanPreflightResult>;
type RunnerRecommendation = NonNullable<Extract<TddPlanPreflightResult, {
    ok: false;
}>['recommendation']>;
export {};
