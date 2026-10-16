const lifecycles = new WeakMap();
function disposeLifecycle(ctx, lifecycle) {
    if (lifecycle.disposing)
        return lifecycle.disposing;
    lifecycle.disposing = (async () => {
        await lifecycle.installation;
        const run = async (cleanups) => {
            const errors = [];
            while (cleanups.length > 0) {
                const cleanup = cleanups.pop();
                try {
                    await cleanup();
                }
                catch (error) {
                    errors.push(error instanceof Error ? error.message : String(error));
                }
            }
            return errors;
        };
        const presetErrors = await run(lifecycle.presetCleanups);
        if (presetErrors.length > 0) {
            throw new Error('runtime preset cleanup failed; global role guards retained: ' + presetErrors.join('; '));
        }
        const guardErrors = await run(lifecycle.guardCleanups);
        lifecycle.disposed = true;
        lifecycles.delete(ctx);
        if (guardErrors.length > 0)
            throw new Error('global role guard cleanup failed: ' + guardErrors.join('; '));
    })();
    return lifecycle.disposing;
}
/** Order role resource cleanup in one Cordis effect; preset registration drains before its guards. */
export function ensureRoleRuntimeLifecycle(ctx) {
    if (lifecycles.has(ctx))
        return;
    const lifecycle = { presetCleanups: [], guardCleanups: [], disposed: false };
    lifecycles.set(ctx, lifecycle);
    try {
        ctx.effect(() => async () => disposeLifecycle(ctx, lifecycle), 'dsh-swarm role runtime');
    }
    catch (error) {
        lifecycles.delete(ctx);
        throw error;
    }
}
/** Keep the guard effect alive until asynchronous preset installation has settled. */
export function setRoleRuntimeInstallation(ctx, installation) {
    ensureRoleRuntimeLifecycle(ctx);
    const lifecycle = lifecycles.get(ctx);
    const next = Promise.resolve(installation).then(() => undefined, () => undefined);
    lifecycle.installation = lifecycle.installation
        ? Promise.all([lifecycle.installation, next]).then(() => undefined)
        : next;
}
/** Add a cleanup to the shared ordered role effect; newer preset cleanups run before older guards. */
export function registerRoleRuntimeCleanup(ctx, cleanup, phase = 'preset') {
    ensureRoleRuntimeLifecycle(ctx);
    const lifecycle = lifecycles.get(ctx);
    if (lifecycle.disposed) {
        void Promise.resolve().then(cleanup).catch((error) => {
            console.warn('[dsh-swarm] late role runtime cleanup failed: ' + String(error));
        });
        return;
    }
    (phase === 'preset' ? lifecycle.presetCleanups : lifecycle.guardCleanups).push(cleanup);
}
