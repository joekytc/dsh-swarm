import type { Context } from '@deepseek-ai/cordis';
/** Order role resource cleanup in one Cordis effect; preset registration drains before its guards. */
export declare function ensureRoleRuntimeLifecycle(ctx: Context): void;
/** Keep the guard effect alive until asynchronous preset installation has settled. */
export declare function setRoleRuntimeInstallation(ctx: Context, installation: unknown): void;
/** Add a cleanup to the shared ordered role effect; newer preset cleanups run before older guards. */
export declare function registerRoleRuntimeCleanup(ctx: Context, cleanup: () => void | Promise<void>, phase?: 'preset' | 'guard'): void;
