import type { Context } from '@deepseek-ai/cordis';

interface RoleRuntimeLifecycle {
  presetCleanups: Array<() => void | Promise<void>>;
  guardCleanups: Array<() => void | Promise<void>>;
  installation?: Promise<void>;
  disposing?: Promise<void>;
  disposed: boolean;
}

const lifecycles = new WeakMap<object, RoleRuntimeLifecycle>();

function disposeLifecycle(ctx: Context, lifecycle: RoleRuntimeLifecycle): Promise<void> {
  if (lifecycle.disposing) return lifecycle.disposing;
  lifecycle.disposing = (async () => {
    await lifecycle.installation;
    const run = async (cleanups: Array<() => void | Promise<void>>): Promise<string[]> => {
      const errors: string[] = [];
      while (cleanups.length > 0) {
        const cleanup = cleanups.pop()!;
        try { await cleanup(); }
        catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
      }
      return errors;
    };
    const presetErrors = await run(lifecycle.presetCleanups);
    if (presetErrors.length > 0) {
      throw new Error('runtime preset cleanup failed; global role guards retained: ' + presetErrors.join('; '));
    }
    const guardErrors = await run(lifecycle.guardCleanups);
    lifecycle.disposed = true;
    lifecycles.delete(ctx as object);
    if (guardErrors.length > 0) throw new Error('global role guard cleanup failed: ' + guardErrors.join('; '));
  })();
  return lifecycle.disposing;
}

/** Order role resource cleanup in one Cordis effect; preset registration drains before its guards. */
export function ensureRoleRuntimeLifecycle(ctx: Context): void {
  if (lifecycles.has(ctx as object)) return;
  const lifecycle: RoleRuntimeLifecycle = { presetCleanups: [], guardCleanups: [], disposed: false };
  lifecycles.set(ctx as object, lifecycle);
  try {
    ctx.effect(() => async () => disposeLifecycle(ctx, lifecycle), 'dsh-swarm role runtime');
  } catch (error) {
    lifecycles.delete(ctx as object);
    throw error;
  }
}

/** Keep the guard effect alive until asynchronous preset installation has settled. */
export function setRoleRuntimeInstallation(ctx: Context, installation: unknown): void {
  ensureRoleRuntimeLifecycle(ctx);
  const lifecycle = lifecycles.get(ctx as object)!;
  const next = Promise.resolve(installation).then(() => undefined, () => undefined);
  lifecycle.installation = lifecycle.installation
    ? Promise.all([lifecycle.installation, next]).then(() => undefined)
    : next;
}

/** Add a cleanup to the shared ordered role effect; newer preset cleanups run before older guards. */
export function registerRoleRuntimeCleanup(
  ctx: Context,
  cleanup: () => void | Promise<void>,
  phase: 'preset' | 'guard' = 'preset',
): void {
  ensureRoleRuntimeLifecycle(ctx);
  const lifecycle = lifecycles.get(ctx as object)!;
  if (lifecycle.disposed) {
    void Promise.resolve().then(cleanup).catch((error: unknown) => {
      console.warn('[dsh-swarm] late role runtime cleanup failed: ' + String(error));
    });
    return;
  }
  (phase === 'preset' ? lifecycle.presetCleanups : lifecycle.guardCleanups).push(cleanup);
}
