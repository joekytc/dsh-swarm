import type { Context } from '@deepseek-ai/cordis';
export declare function assertRoleRuntimeContextActive(ctx: Context): void;
export declare function assertNoPendingRoleRuntimeCleanup(ctx: Context): void;
/** Retry the previous owner's complete ordered teardown before a fresh Context installs. */
export declare function retryPendingRoleRuntimeCleanup(ctx: Context): Promise<void> | undefined;
/** Order role resource cleanup in one Cordis effect; preset registration drains before its guards. */
export declare function ensureRoleRuntimeLifecycle(ctx: Context): void;
/** Keep the guard effect alive until asynchronous preset installation has settled. */
export declare function setRoleRuntimeInstallation(ctx: Context, installation: unknown): void;
/** Add a cleanup to the shared ordered role effect; newer preset cleanups run before older guards. */
export declare function registerRoleRuntimeCleanup(ctx: Context, cleanup: () => void | Promise<void>, phase?: 'preset' | 'guard'): void;
