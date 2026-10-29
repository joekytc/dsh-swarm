const lifecycles = new WeakMap();
const inactiveContexts = new WeakSet();
const pendingPresetCleanup = new WeakMap();
const recoveringRoots = new WeakMap();
const guardTeardowns = new WeakMap();
export function assertRoleRuntimeContextActive(ctx) {
    if (inactiveContexts.has(ctx)) {
        throw new Error('global role guard cleanup belongs to an inactive Context; retry through a fresh Context under the same root');
    }
}
export function assertNoPendingRoleRuntimeCleanup(ctx) {
    const root = (ctx.root ?? ctx);
    if (pendingPresetCleanup.get(root)?.size) {
        throw new Error('runtime preset cleanup pending; presets cannot be installed on this root');
    }
    const guardTeardown = guardTeardowns.get(root);
    if (guardTeardown && guardTeardown.owner.ctx !== ctx) {
        throw new Error('global role guard cleanup pending; presets cannot be installed on this root');
    }
}
/** Retry the previous owner's complete ordered teardown before a fresh Context installs. */
export function retryPendingRoleRuntimeCleanup(ctx) {
    assertRoleRuntimeContextActive(ctx);
    const root = (ctx.root ?? ctx);
    const recovering = recoveringRoots.get(root);
    const pending = [...(pendingPresetCleanup.get(root) ?? [])];
    if (!recovering && !pending.length)
        return;
    if (recovering?.ctx && recovering.ctx !== ctx) {
        throw new Error('runtime preset cleanup recovery pending on another Context');
    }
    if (recovering && !recovering.ctx)
        recovering.ctx = ctx;
    // Bind ownership before starting recovery or exposing any asynchronous continuation.
    // Cordis rejects disposed Contexts here even if they never owned a role lifecycle.
    ensureRoleRuntimeLifecycle(ctx);
    if (recovering)
        return recovering.promise;
    const recovery = (async () => {
        for (const lifecycle of pending) {
            if (!lifecycle.presetCleanups.length && !lifecycle.guardCleanups.length)
                continue;
            await disposeLifecycle(lifecycle.ctx, lifecycle);
        }
    })();
    let observedRecovery;
    observedRecovery = recovery.then(() => {
        if (recoveringRoots.get(root)?.promise === observedRecovery)
            recoveringRoots.delete(root);
    }, (error) => {
        recoveringRoots.delete(root);
        console.error('[dsh-swarm] role runtime recovery failed: ' + String(error));
    });
    recoveringRoots.set(root, { ctx, promise: observedRecovery });
    return observedRecovery;
}
function disposeLifecycle(ctx, lifecycle) {
    if (lifecycle.disposing)
        return lifecycle.disposing;
    inactiveContexts.add(ctx);
    const root = (ctx.root ?? ctx);
    const recovery = recoveringRoots.get(root);
    if (recovery?.ctx && recovery.ctx !== ctx) {
        return Promise.reject(new Error('runtime preset cleanup recovery pending on another Context'));
    }
    let pending = pendingPresetCleanup.get(root);
    if (!pending)
        pendingPresetCleanup.set(root, pending = new Set());
    pending.add(lifecycle);
    lifecycle.disposing = (async () => {
        await lifecycle.installation;
        const run = async (cleanups) => {
            const errors = [];
            for (let index = cleanups.length - 1; index >= 0; index--) {
                try {
                    await cleanups[index]();
                    cleanups.splice(index, 1);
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
        pending.delete(lifecycle);
        if (!pending.size)
            pendingPresetCleanup.delete(root);
        guardTeardowns.set(root, { owner: lifecycle });
        const guardErrors = await run(lifecycle.guardCleanups).finally(() => {
            guardTeardowns.delete(root);
        });
        if (guardErrors.length > 0)
            throw new Error('global role guard cleanup failed: ' + guardErrors.join('; '));
        lifecycle.disposed = true;
        lifecycles.delete(ctx);
    })();
    const observed = lifecycle.disposing.finally(() => { lifecycle.disposing = undefined; });
    lifecycle.disposing = observed;
    return observed;
}
/** Order role resource cleanup in one Cordis effect; preset registration drains before its guards. */
export function ensureRoleRuntimeLifecycle(ctx) {
    if (lifecycles.has(ctx))
        return;
    const lifecycle = { presetCleanups: [], guardCleanups: [], disposed: false, ctx };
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
