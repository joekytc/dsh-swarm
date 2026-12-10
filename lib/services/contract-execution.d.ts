import type { ArtifactRef, CodeState, ContractArtifactStore, ContractEvent, ContractExecution, ContractIndex, OperationResult, PlanBody, PolicyBody, Ref, RunRecord, RunRequest, VerificationItem } from '../domain/execution-contract.js';
import type { ShellRunExec } from './shell-runner.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
export interface ContractExecutionCaller {
    taskId: string;
    sessionId: string;
    role: 'd' | 'dt' | 'system';
    runtimeIdentity?: RuntimeIdentity;
}
export interface ContractExecutionEntry {
    action: RunRequest['origin'];
    caller: ContractExecutionCaller;
}
export interface ContractExecutionCommitGuard {
    chainId: string;
    taskId: string;
    requestId: string;
    policyRef: Ref;
    planRef: Ref;
    /** When present, run-requested must compare this admission snapshot atomically. */
    budgetSnapshot?: readonly {
        obligationId: string;
        limit: number;
        count: number;
        reservedCount: number;
    }[];
    /** Attempt that owns this run; late results may settle only its persisted run binding. */
    runtimeIdentity?: RuntimeIdentity;
}
export interface ContractExecutionDependencies {
    getIndex(): Promise<ContractIndex>;
    /** Must append atomically with active refs and any supplied budget snapshot; false means CAS failed. */
    commit(event: ContractEvent, guard: ContractExecutionCommitGuard): Promise<boolean>;
    /** Authenticated action and actor from host invocation context; receives no request/body arguments. */
    trustedEntry(): Promise<ContractExecutionEntry | null>;
    /** Return an already-canonical absolute path owned by this task. */
    resolveWorktree(request: RunRequest): Promise<string | null>;
    /** Verify repository, branch and worktree ownership against the actual task binding. */
    verifyWorktree(input: {
        request: RunRequest;
        repo: CodeState['repo'];
        worktreeDir: string;
    }): Promise<boolean>;
    /** Resolve patterns/discovery and reject paths that fail the worktree boundary checks. */
    resolveSelection(item: VerificationItem, requested: readonly string[]): Promise<readonly string[]>;
    /** Resolve every immutable plan source to the exact content-addressed artifact. */
    resolveSources(refs: readonly string[]): Promise<ReadonlyMap<string, ArtifactRef>>;
    /** Read-only input manifest snapshot; must include selected/new tests and declared source/config/lock inputs. */
    snapshot(input: {
        phase: 'before' | 'after';
        request: RunRequest;
        policy: PolicyBody;
        plan: PlanBody;
        item: VerificationItem;
        selectedFiles: readonly string[];
        sourceArtifacts: readonly ArtifactRef[];
        worktreeDir: string;
    }): Promise<CodeState>;
    exec: ShellRunExec | null;
    artifacts: ContractArtifactStore;
    timeoutMs(item: VerificationItem): Promise<number>;
    resolveRuntimeGreenBudget?(request: RunRequest, identity: RuntimeIdentity, obligationId: string): Promise<{
        count: number;
        limit: number;
        reservedCount: number;
    } | null>;
    now(): number;
    createId(): string;
}
export interface ManagedContractExecution extends ContractExecution {
    /** Abort only executions owned by this service and await their result projections. */
    cancelTask(taskId: string): Promise<void>;
    dispose(): Promise<void>;
    /** Settle a persisted interrupted pending run from trusted host result facts. */
    reconcileInterruptedRun(request: RunRequest, observation: {
        requestId: string;
        runId: string;
        source: 'host-result';
        observedAt: number;
        process: RunRecord['process'];
        stdout: {
            text: string;
            truncated: boolean;
            spillPath?: string;
        };
        stderr: {
            text: string;
            truncated: boolean;
            spillPath?: string;
        };
    }): Promise<OperationResult<RunRecord>>;
}
export declare function codeStateInputDigest(state: Omit<CodeState, 'inputDigest'>): string;
/** The argv actually executed: the declared runner followed by its arguments. */
export declare function executionArgv(runner: string | null, argv: readonly string[]): string[];
/** Serialize argv to the host's documented bash command string without exposing shell metacharacters. */
export declare function quoteShellArgv(argv: readonly string[]): string;
export declare function createContractExecution(dependencies: ContractExecutionDependencies): ManagedContractExecution;
