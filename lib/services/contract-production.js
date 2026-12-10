import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalDigest } from '../domain/execution-contract.js';
import { canonicalExecutionSourceRefs, resolveContract } from '../domain/contract-policy.js';
import { emptyContractIndex } from '../domain/contract-projection.js';
import { runtimeAttemptKey } from '../domain/runtime-execution.js';
import { resolveDtDeliveryTask } from '../domain/dt-recheck.js';
import { resolveTargetRepoDir } from '../dispatcher/target-repo.js';
import { codeStateInputDigest, createContractExecution, } from './contract-execution.js';
import { shellExecFrom } from './shell-runner.js';
import { checkRegisteredWorktree } from './worktree-binding.js';
import { matchesTddTestPattern } from '../domain/tdd-plan.js';
function fail(kind, code, paths, nextAction) {
    return { ok: false, kind, code, paths, evidenceRefs: [], nextAction };
}
function taskAndChain(state, taskId) {
    const task = state.tasks.get(taskId);
    const chain = task ? state.chains.get(task.chainId) : undefined;
    return task && chain ? { task, chain } : null;
}
function isInside(parent, child) {
    const rel = relative(parent, child);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
async function regularFileInside(root, relativePath) {
    if (!relativePath || isAbsolute(relativePath) || relativePath.includes('\\')
        || /^[a-zA-Z]:/.test(relativePath) || relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
        return false;
    }
    const target = resolve(root, relativePath);
    if (!isInside(root, target))
        return false;
    try {
        const stat = await lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink())
            return false;
        return isInside(root, await realpath(target));
    }
    catch {
        return false;
    }
}
function runGit(cwd, args, signal) {
    return new Promise(resolveGit => {
        execFile('git', ['-C', cwd, ...args], {
            encoding: 'utf8',
            timeout: 10_000,
            maxBuffer: 32 * 1024 * 1024,
            killSignal: 'SIGKILL',
            ...(signal ? { signal } : {}),
        }, (error, stdout, stderr) => resolveGit({
            code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            stdout,
            stderr,
        }));
    });
}
function runGitBytes(cwd, args, signal) {
    return new Promise(resolveGit => {
        execFile('git', ['-C', cwd, ...args], {
            encoding: 'buffer',
            timeout: 10_000,
            maxBuffer: 32 * 1024 * 1024,
            killSignal: 'SIGKILL',
            ...(signal ? { signal } : {}),
        }, (error, stdout, stderr) => resolveGit({
            code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
            stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr),
        }));
    });
}
function sourcePath(ref, root) {
    if (!ref || ref.includes('\0') || isAbsolute(ref) || ref.includes('\\') || /^[a-zA-Z]:/.test(ref))
        return null;
    const value = ref.split('#', 1)[0].replace(/:\d+(?:-\d+)?$/, '');
    if (!value || value.split('/').some(part => !part || part === '.' || part === '..'))
        return null;
    const absolute = resolve(root, value);
    return isInside(root, absolute) ? absolute : null;
}
function sourceRelativePath(ref, root) {
    const target = sourcePath(ref, root);
    if (!target)
        return null;
    const value = ref.split('#', 1)[0].replace(/:\d+(?:-\d+)?$/, '');
    return resolve(root, value) === target ? value : null;
}
function sourceArtifactBytes(value) {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)
            || Object.getPrototypeOf(value) !== Object.prototype
            || Reflect.ownKeys(value).length !== 2
            || !Object.hasOwn(value, 'sourceRef') || !Object.hasOwn(value, 'base64'))
            return null;
        const sourceRef = value.sourceRef;
        const base64 = value.base64;
        if (typeof sourceRef !== 'string' || typeof base64 !== 'string')
            return null;
        const bytes = Buffer.from(base64, 'base64');
        if (bytes.toString('base64') !== base64)
            return null;
        return { relativePath: sourceRef, bytes };
    }
    catch {
        return null;
    }
}
async function artifactFor(path, sourceRef, store, root) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('source input is not a regular file');
    const real = await realpath(path);
    if (!isInside(root, real))
        throw new Error('source input escapes the worktree');
    const bytes = await readFile(path);
    const value = bytes.toString('base64');
    return store.putJson({ sourceRef, base64: value });
}
async function sourceArtifactFor(path, sourceRef, store, root) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('source artifact is not a regular file');
    const real = await realpath(path);
    if (!isInside(root, real))
        throw new Error('source artifact escapes the worktree');
    return readFile(path).then(bytes => store.putJson({
        sourceRef,
        base64: bytes.toString('base64'),
    }));
}
export async function createContractProductionExecution(deps, input) {
    const artifacts = deps.artifacts;
    if (!artifacts) {
        return {
            async run() {
                return fail('needs-evidence', 'artifact-store-unavailable', ['artifacts'], 'Inject a reviewed contract artifact store before running');
            },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async dispose() { },
        };
    }
    const state = deps.service.snapshotSync();
    const binding = taskAndChain(state, input.taskId);
    if (!binding) {
        return {
            async run() { return fail('needs-evidence', 'task-binding-unavailable', ['taskId'], 'Restore the authenticated task binding'); },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async dispose() { },
        };
    }
    const { task, chain } = binding;
    if (input.sessionId !== `kbn-${task.id}`) {
        return {
            async run() { return fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the actual host session for this D task'); },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async dispose() { },
        };
    }
    if (chain.executionContractVersion !== 2) {
        return {
            async run() { return fail('correctable', 'contract-v2-required', ['chainId'], 'Use this tool only on an execution-contract-v2 chain'); },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async dispose() { },
        };
    }
    let worktreeDir = null;
    let repoBinding = null;
    let plan = null;
    let branch = null;
    let commonGitDir = null;
    const matchesDeliveryAnchor = async (state, deliveryTask, workdir, actualBranch) => {
        if (state.runtime.adoptedChains.get(deliveryTask.chainId)?.deliveryAnchorVersion !== 1)
            return true;
        const anchor = state.runtime.deliveryAnchors.get(deliveryTask.id);
        if (!anchor || anchor.chainId !== deliveryTask.chainId || anchor.taskId !== deliveryTask.id
            || anchor.identity.target.kind !== 'task' || anchor.identity.target.chainId !== deliveryTask.chainId
            || anchor.identity.target.taskId !== deliveryTask.id || anchor.identity.sessionId !== deliveryTask.sessionId
            || anchor.branch !== actualBranch)
            return false;
        try {
            const common = await runGit(workdir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
            if (common.code !== 0 || !isAbsolute(common.stdout.trim()))
                return false;
            const [actualWorkdir, expectedWorkdir, actualCommon, expectedCommon] = await Promise.all([
                realpath(workdir), realpath(anchor.worktreeDir), realpath(common.stdout.trim()), realpath(anchor.commonGitDir),
            ]);
            return actualWorkdir === expectedWorkdir && actualCommon === expectedCommon;
        }
        catch {
            return false;
        }
    };
    const resolveCurrent = async (signal) => {
        const current = deps.service.snapshotSync();
        const currentTask = current.tasks.get(input.taskId);
        const currentChain = currentTask ? current.chains.get(currentTask.chainId) : undefined;
        if (!currentTask || !currentChain || currentChain.executionContractVersion !== 2
            || currentTask.chainId !== task.chainId
            || (input.action === 'dt-recheck'
                ? currentTask.assignee !== 'dt' || currentTask.mode !== 'review-impl'
                : currentTask.assignee !== 'd' || currentTask.mode !== 'execute')) {
            return { ok: false, result: fail('needs-evidence', 'task-binding-changed', ['taskId'], 'Restore the authenticated task binding') };
        }
        const deliveryTask = input.action === 'dt-recheck' ? resolveDtDeliveryTask(current, currentTask) : currentTask;
        if (!deliveryTask) {
            return { ok: false, result: fail('needs-evidence', 'review-delivery-unavailable', ['taskId'], 'Restore one completed same-chain D delivery for this DT') };
        }
        const index = current.contracts;
        const resolved = index ? resolveContract(index, task.chainId) : null;
        if (!index || !resolved?.ok || !resolved.value.plan) {
            return { ok: false, result: fail('needs-evidence', 'active-contract-unavailable', ['policyRef', 'planRef'], 'Restore the approved active policy and adopted plan') };
        }
        plan = resolved.value.plan.body;
        repoBinding = resolved.value.policy.body.repo;
        const target = resolveTargetRepoDir(deliveryTask, current);
        if (target.kind === 'rejected') {
            return { ok: false, result: fail('needs-evidence', 'target-repo-unavailable', ['taskId'], target.reason) };
        }
        const deliveryMetadata = current.handoffs.get(deliveryTask.id)?.metadata;
        const handoffWorktree = deliveryMetadata?.['worktree_dir'];
        const candidateDir = typeof handoffWorktree === 'string' && handoffWorktree.trim()
            ? handoffWorktree.trim() : input.action === 'dt-recheck' ? null : input.agentCwd;
        if (!candidateDir || !isAbsolute(candidateDir)) {
            return { ok: false, result: fail('needs-evidence', 'worktree-unavailable', ['worktreeDir'], 'Create and register the task feature worktree before running the contract') };
        }
        const checked = await checkRegisteredWorktree({
            targetRepoDir: target.repoDir,
            worktreeDir: candidateDir,
            targetBranch: resolved.value.policy.body.repo.targetBranch,
            ...(signal ? { signal } : {}),
        });
        if (checked.kind !== 'registered') {
            return { ok: false, result: fail('needs-evidence', 'worktree-binding-unverified', ['worktreeDir'], checked.reason) };
        }
        if (!await matchesDeliveryAnchor(current, deliveryTask, checked.workdir, checked.branch)) {
            return { ok: false, result: fail('needs-evidence', 'delivery-anchor-mismatch', ['worktreeDir'], 'Restore the persisted D delivery worktree and branch') };
        }
        if (input.action === 'dt-recheck') {
            const deliveredBranch = deliveryMetadata?.['branch'];
            const deliveredCommit = deliveryMetadata?.['commit_hash'];
            const [head, status] = await Promise.all([
                runGit(checked.workdir, ['rev-parse', 'HEAD'], signal),
                // The delivery commit defines the reviewed code, so only tracked changes
                // can invalidate it. Untracked files — the P checklist copy, for
                // example — are not part of the commit and carry their own verification.
                runGit(checked.workdir, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], signal),
            ]);
            if (typeof deliveredBranch !== 'string' || deliveredBranch !== checked.branch
                || typeof deliveredCommit !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(deliveredCommit)
                || head.code !== 0 || head.stdout.trim() !== deliveredCommit || status.code !== 0 || status.stdout.length !== 0) {
                return { ok: false, result: fail('needs-evidence', 'review-delivery-changed', ['worktreeDir'], 'Restore the recorded D delivery branch and commit') };
            }
        }
        const common = await runGit(checked.workdir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], signal);
        if (common.code !== 0 || !isAbsolute(common.stdout.trim())) {
            return { ok: false, result: fail('needs-evidence', 'repository-identity-unavailable', ['repo'], 'Restore a readable target repository identity') };
        }
        worktreeDir = checked.workdir;
        branch = checked.branch;
        commonGitDir = resolve(common.stdout.trim());
        repoBinding = { ...resolved.value.policy.body.repo, commonGitDir };
        return { ok: true, worktreeDir, repo: repoBinding, plan: resolved.value.plan.body, branch };
    };
    const resolveCurrentItemSources = async (currentPlan, refs) => {
        if (!worktreeDir) {
            const current = await resolveCurrent();
            if (!current.ok)
                return new Map();
        }
        const allowed = new Set(canonicalExecutionSourceRefs(currentPlan.items.flatMap(item => item.sourceRefs)));
        const result = new Map();
        for (const ref of refs) {
            const normalized = canonicalExecutionSourceRefs([ref])[0];
            if (!normalized || !allowed.has(normalized))
                return new Map();
            const root = worktreeDir;
            if (!root)
                return new Map();
            const target = sourcePath(normalized, root);
            if (!target)
                return new Map();
            try {
                result.set(normalized, await sourceArtifactFor(target, normalized, artifacts, root));
            }
            catch {
                return new Map();
            }
        }
        return result;
    };
    const snapshotCurrentInputs = async (input) => {
        const head = await runGit(input.worktreeDir, ['rev-parse', 'HEAD']);
        if (head.code !== 0 || !head.stdout.trim())
            throw new Error('HEAD unavailable');
        const files = new Set(input.selectedFiles);
        for (const item of input.plan.items)
            for (const ref of canonicalExecutionSourceRefs(item.sourceRefs))
                files.add(ref);
        for (const ref of input.policy.exactFiles)
            files.add(ref);
        if (input.request.methodSourceRef)
            files.add(input.request.methodSourceRef.split('#', 1)[0]);
        const inputsByDigest = new Map();
        for (const artifact of input.sourceArtifacts)
            inputsByDigest.set(artifact.sha256, artifact);
        let partial = false;
        for (const ref of [...files].sort()) {
            const target = sourcePath(ref, input.worktreeDir);
            if (!target) {
                partial = true;
                continue;
            }
            try {
                const stat = await lstat(target);
                if (!stat.isFile() || stat.isSymbolicLink()) {
                    partial = true;
                    continue;
                }
                const artifact = await artifactFor(target, ref, artifacts, input.worktreeDir);
                inputsByDigest.set(artifact.sha256, artifact);
            }
            catch {
                partial = true;
            }
        }
        const inputs = [...inputsByDigest.values()];
        if (inputs.length === 0)
            throw new Error('no input artifacts were collected');
        const core = {
            repo: input.policy.repo,
            worktreeDir: input.worktreeDir,
            branch: branch,
            headSha: head.stdout.trim(),
            inputs,
            inputCoverage: partial || input.sourceArtifacts.some(artifact => !artifact.complete)
                ? 'partial' : 'complete',
        };
        return {
            ...core,
            inputDigest: codeStateInputDigest(core),
        };
    };
    const execution = createContractExecution({
        getIndex: async () => deps.service.contractIndexSnapshot() ?? emptyContractIndex(),
        commit: async (event, guard) => {
            const current = deps.service.snapshotSync();
            const active = current.contracts?.active.get(guard.chainId);
            if (!active
                || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef))
                return false;
            if (guard.runtimeIdentity) {
                if (guard.runtimeIdentity.target.kind !== 'task' || guard.runtimeIdentity.target.chainId !== guard.chainId
                    || guard.runtimeIdentity.target.taskId !== guard.taskId)
                    return false;
                if (event.type === 'contract/run-requested') {
                    const identity = input.action === 'dt-recheck'
                        ? deps.service.currentDtRecheckRuntimeIdentityForTask(guard.taskId, guard.runtimeIdentity.sessionId)
                        : deps.service.currentRuntimeIdentityForTask(guard.taskId, guard.runtimeIdentity.sessionId);
                    if (!identity || runtimeAttemptKey(identity) !== runtimeAttemptKey(guard.runtimeIdentity)
                        || current.tasks.get(guard.taskId)?.status !== 'running')
                        return false;
                }
                else {
                    const binding = input.action === 'dt-recheck'
                        ? current.runtime.dtRecheckRunBindings.get(guard.requestId)
                        : current.runtime.qualityRunBindings.get(guard.requestId);
                    if (!binding || runtimeAttemptKey(binding.identity) !== runtimeAttemptKey(guard.runtimeIdentity))
                        return false;
                }
            }
            else if (current.tasks.get(guard.taskId)?.status !== 'running')
                return false;
            await deps.service.appendContractEvent(event, guard.taskId, guard.runtimeIdentity ? {
                identity: guard.runtimeIdentity,
                requestId: guard.requestId,
                ...(guard.budgetSnapshot ? { budgetSnapshot: guard.budgetSnapshot } : {}),
            } : undefined);
            return true;
        },
        trustedEntry: async () => {
            const state = deps.service.snapshotSync();
            const adopted = state.runtime.adoptedChains.has(task.chainId);
            const runtimeIdentity = adopted
                ? input.action === 'dt-recheck'
                    ? deps.service.currentDtRecheckRuntimeIdentityForTask(task.id, input.sessionId)
                    : deps.service.currentRuntimeIdentityForTask(task.id, input.sessionId)
                : null;
            if (adopted && !runtimeIdentity)
                return null;
            return {
                action: input.action,
                caller: {
                    taskId: task.id, sessionId: input.sessionId,
                    role: input.action === 'red-capture' ? 'system' : input.action === 'dt-recheck' ? 'dt' : 'd',
                    ...(runtimeIdentity ? { runtimeIdentity } : {}),
                },
            };
        },
        resolveWorktree: async () => {
            const resolved = await resolveCurrent();
            return resolved.ok ? resolved.worktreeDir : null;
        },
        verifyWorktree: async ({ repo, worktreeDir: candidate }) => {
            try {
                const checked = await checkRegisteredWorktree({
                    targetRepoDir: repo.repoDir,
                    worktreeDir: candidate,
                    targetBranch: repo.targetBranch,
                });
                if (checked.kind !== 'registered')
                    return false;
                if (input.action === 'dt-recheck') {
                    const current = await resolveCurrent();
                    if (!current.ok || current.worktreeDir !== checked.workdir || current.branch !== checked.branch)
                        return false;
                }
                const common = await runGit(checked.workdir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
                if (common.code !== 0 || !isAbsolute(common.stdout.trim()))
                    return false;
                const checkedCommon = resolve(common.stdout.trim());
                if (repo.commonGitDir === null)
                    return true;
                const [expected, actual] = await Promise.all([realpath(repo.commonGitDir), realpath(checkedCommon)]);
                return expected === actual;
            }
            catch {
                return false;
            }
        },
        resolveSelection: async (item, requested) => {
            if (!worktreeDir) {
                const current = await resolveCurrent();
                if (!current.ok)
                    return [];
            }
            const root = worktreeDir;
            if (!root || !Array.isArray(requested))
                return [];
            const selected = item.selection.kind === 'files'
                ? item.selection.values
                : requested;
            if (item.selection.kind === 'files'
                && canonicalDigest(requested) !== canonicalDigest(item.selection.values))
                return [];
            if (input.action === 'dt-recheck'
                && (item.selection.kind === 'patterns' || item.selection.kind === 'discovery')
                && item.selection.values.length === 0)
                return [];
            if ((item.selection.kind === 'patterns' || item.selection.kind === 'discovery')
                && item.selection.values.length > 0
                && selected.some(ref => !matchesTddTestPattern(ref, item.selection.values)))
                return [];
            for (const ref of selected) {
                if (!await regularFileInside(root, ref))
                    return [];
            }
            return [...selected];
        },
        resolveSources: async (refs) => {
            const currentPlan = plan;
            return currentPlan ? resolveCurrentItemSources(currentPlan, refs) : new Map();
        },
        snapshot: snapshotCurrentInputs,
        exec: shellExecFrom(deps.ctx),
        artifacts,
        timeoutMs: async () => deps.timeoutMs(),
        resolveRuntimeGreenBudget: async (_request, identity, obligationId) => {
            const budget = deps.service.runtimeGreenBudgetForTask(task.id, identity.sessionId, obligationId);
            if (!budget || runtimeAttemptKey(budget.identity) !== runtimeAttemptKey(identity))
                return null;
            return { count: budget.count, limit: budget.limit, reservedCount: budget.reservedCount };
        },
        now: () => Date.now(),
        createId: () => `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    });
    return {
        run: async (request, signal) => {
            const resolved = await resolveCurrent(signal);
            if (!resolved.ok)
                return resolved.result;
            return execution.run(request, signal);
        },
        verifyCurrentInputs: async (run) => verifyInputs(run, 'running'),
        verifyRevisionSnapshot: async (run) => verifyRevisionSnapshot(run),
        verifyCurrentDeliveryInputs: async (run) => verifyInputs(run, 'delivery'),
        verifyCompletionSnapshot: async (run) => verifyInputs(run, 'completion-snapshot'),
        async dispose() {
            await execution.dispose();
        },
    };
    async function verifyRevisionSnapshot(run) {
        try {
            const current = deps.service.snapshotSync();
            const currentTask = current.tasks.get(input.taskId);
            const active = currentTask ? current.contracts?.active.get(currentTask.chainId) : undefined;
            const stored = current.contracts?.runs.get(run.id);
            if (!currentTask || currentTask.assignee !== 'd' || currentTask.mode !== 'execute'
                || (currentTask.status !== 'running' && currentTask.status !== 'blocked')
                || !active?.planRef || !stored || canonicalDigest(stored) !== canonicalDigest(run)
                || canonicalDigest(active.policyRef) !== canonicalDigest(run.policyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(run.planRef)
                || run.taskId !== currentTask.id || run.chainId !== currentTask.chainId
                || run.after.inputCoverage !== 'complete' || run.after.inputs.length === 0
                || run.after.inputDigest !== codeStateInputDigest(run.after))
                return false;
            const resolved = await resolveCurrent();
            if (!resolved.ok || resolved.worktreeDir !== run.after.worktreeDir || resolved.branch !== run.after.branch)
                return false;
            const head = await runGit(resolved.worktreeDir, ['rev-parse', 'HEAD']);
            if (head.code !== 0 || !run.after.headSha || head.stdout.trim() !== run.after.headSha)
                return false;
            const seen = new Set();
            for (const ref of run.after.inputs) {
                if (!ref.complete || ref.mediaType !== 'application/json')
                    return false;
                const value = await artifacts.readJson(ref);
                if (canonicalDigest(value) !== ref.sha256)
                    return false;
                const source = sourceArtifactBytes(value);
                if (!source || seen.has(source.relativePath))
                    return false;
                const path = sourcePath(source.relativePath, resolved.worktreeDir);
                if (!path || !await regularFileInside(resolved.worktreeDir, source.relativePath.split('#', 1)[0]))
                    return false;
                if (!(await readFile(path)).equals(source.bytes))
                    return false;
                seen.add(source.relativePath);
            }
            return true;
        }
        catch {
            return false;
        }
    }
    async function verifyInputs(run, mode) {
        try {
            const current = deps.service.snapshotSync();
            const currentTask = current.tasks.get(input.taskId);
            const active = currentTask ? current.contracts?.active.get(currentTask.chainId) : undefined;
            if (!currentTask || !active
                || canonicalDigest(active.policyRef) !== canonicalDigest(run.policyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(run.planRef))
                return false;
            if (mode === 'running' && currentTask.status !== 'running')
                return false;
            if (mode === 'delivery' && currentTask.status !== 'done')
                return false;
            const currentPolicy = current.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`);
            if (!active.planRef)
                return false;
            const currentPlan = current.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
            const requested = current.contracts?.pendingRuns.get(run.requestId)?.request;
            const pending = requested?.request;
            if (!currentPolicy || !currentPlan || !requested || !pending
                || canonicalDigest(pending.expectedPolicyRef) !== canonicalDigest(run.policyRef)
                || canonicalDigest(pending.expectedPlanRef) !== canonicalDigest(run.planRef)
                || pending.itemId !== run.itemId)
                return false;
            const item = currentPlan.body.items.find(value => value.id === run.itemId);
            if (!item)
                return false;
            const sourceTask = currentTask;
            const currentChain = current.chains.get(sourceTask.chainId);
            const target = resolveTargetRepoDir(sourceTask, current);
            if (target.kind === 'rejected')
                return false;
            const handoffWorktree = current.handoffs.get(sourceTask.id)?.metadata?.['worktree_dir'];
            const candidateDir = mode === 'completion-snapshot'
                ? run.before.worktreeDir
                : typeof handoffWorktree === 'string' && handoffWorktree.trim()
                    ? handoffWorktree.trim() : input.agentCwd;
            if (!candidateDir || !isAbsolute(candidateDir) || currentChain.executionContractVersion !== 2)
                return false;
            const checked = await checkRegisteredWorktree({
                targetRepoDir: target.repoDir,
                worktreeDir: candidateDir,
                targetBranch: currentPolicy.body.repo.targetBranch,
            });
            if (checked.kind !== 'registered'
                || checked.workdir !== run.before.worktreeDir
                || checked.branch !== run.before.branch
                || !await matchesDeliveryAnchor(current, sourceTask, checked.workdir, checked.branch))
                return false;
            const expectedPaths = new Set([
                ...requested.selectedFiles,
                ...canonicalExecutionSourceRefs(currentPlan.body.items.flatMap(planItem => planItem.sourceRefs)),
                ...currentPolicy.body.exactFiles,
                ...(pending.methodSourceRef ? [pending.methodSourceRef.split('#', 1)[0]] : []),
            ]);
            // The delivered commit defines the reviewed code, so a tracked input must
            // equal its committed blob. An untracked input (a local skill script
            // matched by a broad lint pattern, for example) has no committed content:
            // its bytes are still bound to the archived snapshot by the input digest
            // comparison below, and the completion boundary ignores untracked changes.
            const trackedAtCommit = new Set();
            const commitSha = run.after.headSha;
            if (commitSha === null)
                return false;
            const listed = await runGitBytes(checked.workdir, ['ls-tree', '-r', '--name-only', '-z', commitSha]);
            if (listed.code !== 0)
                return false;
            for (const name of listed.stdout.toString('utf8').split('\0'))
                if (name)
                    trackedAtCommit.add(name);
            const committedInputs = new Map();
            const committedSourceRefs = new Set();
            for (const artifact of run.after.inputs) {
                let value;
                try {
                    value = await artifacts.readJson(artifact);
                }
                catch {
                    return false;
                }
                const source = sourceArtifactBytes(value);
                if (!source)
                    return false;
                const relativePath = sourceRelativePath(source.relativePath, checked.workdir);
                if (!relativePath || !expectedPaths.has(source.relativePath))
                    return false;
                const priorBytes = committedInputs.get(relativePath);
                if (priorBytes && !priorBytes.equals(source.bytes))
                    return false;
                if (trackedAtCommit.has(relativePath)) {
                    const committed = await runGitBytes(checked.workdir, ['cat-file', 'blob', `${run.after.headSha}:${relativePath}`]);
                    if (committed.code !== 0 || !committed.stdout.equals(source.bytes))
                        return false;
                }
                committedInputs.set(relativePath, source.bytes);
                committedSourceRefs.add(source.relativePath);
            }
            if ([...expectedPaths].some(ref => !committedSourceRefs.has(ref)))
                return false;
            const executionSourceRefs = canonicalExecutionSourceRefs(item.sourceRefs);
            const sources = await resolveCurrentItemSources(currentPlan.body, executionSourceRefs);
            const sourceArtifacts = executionSourceRefs.map(ref => sources.get(ref));
            if (sourceArtifacts.some(artifact => !artifact?.complete))
                return false;
            let currentState;
            try {
                currentState = await snapshotCurrentInputs({
                    request: pending,
                    policy: currentPolicy.body,
                    plan: currentPlan.body,
                    item,
                    selectedFiles: [
                        ...requested.selectedFiles,
                        ...(pending.methodSourceRef ? [pending.methodSourceRef.split('#', 1)[0]] : []),
                    ],
                    sourceArtifacts: sourceArtifacts.filter((artifact) => !!artifact),
                    worktreeDir: checked.workdir,
                });
            }
            catch {
                return false;
            }
            if (mode === 'completion-snapshot') {
                // Only tracked changes can alter the delivered code. Untracked files
                // (the P checklist copy, for example) are not part of the commit and
                // are verified separately by their own consumers.
                const status = await runGit(checked.workdir, ['status', '--porcelain=v1', '--untracked-files=no']);
                return status.code === 0 && status.stdout.length === 0
                    && !!artifacts.verifyOutput
                    && await artifacts.verifyOutput(run.id, 'stdout', run.stdout)
                    && await artifacts.verifyOutput(run.id, 'stderr', run.stderr)
                    && currentState.headSha === run.after.headSha
                    && currentState.inputDigest === run.after.inputDigest
                    && canonicalDigest(currentState.inputs) === canonicalDigest(run.after.inputs);
            }
            return currentState.inputDigest === run.before.inputDigest
                && canonicalDigest(currentState.inputs) === canonicalDigest(run.before.inputs)
                && currentState.headSha === run.after.headSha
                && currentState.inputDigest === run.after.inputDigest
                && canonicalDigest(currentState.inputs) === canonicalDigest(run.after.inputs);
        }
        catch {
            return false;
        }
    }
}
