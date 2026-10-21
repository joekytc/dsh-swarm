import type { TddPlanPayload } from '../domain/tdd-plan.js';
export interface BootstrapDeps {
    exec(argv: string[], opts: {
        cwd: string;
        timeoutMs?: number;
    }): Promise<{
        code: number;
        stdout: string;
        stderr: string;
    }>;
    readFile(path: string): Promise<string | null>;
    writeFile(path: string, content: string): Promise<void>;
    removeFile(path: string): Promise<void>;
    exists(path: string): Promise<boolean>;
}
export interface BootstrapResult {
    ok: boolean;
    mode: 'verified' | 'fallback' | 'noop';
    files: string[];
    deps: string[];
    installCommand?: string[];
    probeCommand?: string[];
    error?: string;
    rolledBack: boolean;
}
export interface TddBootstrap {
    run(plan: TddPlanPayload, repoDir: string, meta?: {
        stack?: string;
    }): Promise<BootstrapResult>;
}
export interface TddBootstrapOptions {
    /** spike 验证过的栈；其余栈走 fallback（只回填计划，不执行命令）。 */
    verifiedStacks?: readonly string[];
    enabled?: boolean;
    timeoutMs?: number;
}
export declare function createTddBootstrap(deps: BootstrapDeps, opts?: TddBootstrapOptions): TddBootstrap;
/** 生产装配：execFile 直连（参数数组，不经 shell）；文件操作走 fs。 */
export declare function nodeBootstrapDeps(): BootstrapDeps;
