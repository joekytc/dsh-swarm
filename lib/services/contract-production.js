import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonicalDigest } from '../domain/execution-contract.js';
import { approvedRepoBindings, canonicalExecutionSourceRefs, repositorySnapshotFiles, resolveContract } from '../domain/contract-policy.js';
import { emptyContractIndex } from '../domain/contract-projection.js';
import { parseProjectMethodSourceRef } from '../domain/project-method.js';
import { hostSessionId } from '../domain/session-rotation.js';
import { deliveryAnchorForRepo, runtimeAttemptKey, runtimeTargetKey } from '../domain/runtime-execution.js';
import { resolveDtDeliveryTask } from '../domain/dt-recheck.js';
import { readBoardSnapshot } from '../domain/kanban-service.js';
import { resolveApprovedRepoDirs } from '../dispatcher/target-repo.js';
import { codeStateInputDigest, createContractExecution, } from './contract-execution.js';
import { shellExecFrom } from './shell-runner.js';
import { checkRegisteredWorktree, worktreeGitEnv } from './worktree-binding.js';
import { matchesTddTestPattern } from '../domain/tdd-plan.js';
import { samePath } from '../dispatcher/merge-git.js';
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
            env: worktreeGitEnv(),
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
            env: worktreeGitEnv(),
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
async function sourceArtifactFor(path, sourceRef, store, root, stage, check) {
    const stat = await lstat(path);
    stage?.('path-boundary');
    if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('source artifact is not a regular file');
    const real = await realpath(path);
    if (!isInside(root, real))
        throw new Error('source artifact escapes the worktree');
    stage?.('read');
    const bytes = await readFile(real, { signal: check?.signal });
    const value = { sourceRef, base64: bytes.toString('base64') };
    const expected = canonicalDigest(value);
    stage?.('artifact-write');
    const artifact = check ? check.recorded.get(expected) : await store.putJson(value);
    stage?.('artifact-digest');
    if (!artifact?.complete || artifact.mediaType !== 'application/json' || artifact.sha256 !== expected) {
        throw new Error('source artifact digest mismatch');
    }
    return artifact;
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
            async reconcileInterruptedRun() { return fail('needs-evidence', 'artifact-store-unavailable', ['artifacts'], 'Inject a reviewed contract artifact store before reconciling'); },
            async closeInterruptedRun() { return fail('needs-evidence', 'artifact-store-unavailable', ['artifacts'], 'Inject a reviewed contract artifact store before closing an interrupted execution'); },
            async dispose() { },
        };
    }
    const state = readBoardSnapshot(deps.service);
    const binding = taskAndChain(state, input.taskId);
    if (!binding) {
        return {
            async run() { return fail('needs-evidence', 'task-binding-unavailable', ['taskId'], 'Restore the authenticated task binding'); },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async reconcileInterruptedRun() { return fail('needs-evidence', 'task-binding-unavailable', ['taskId'], 'Restore the authenticated task binding'); },
            async closeInterruptedRun() { return fail('needs-evidence', 'task-binding-unavailable', ['taskId'], 'Restore the authenticated task binding'); },
            async dispose() { },
        };
    }
    const { task, chain } = binding;
    if (hostSessionId(input.sessionId) !== hostSessionId(task.sessionId ?? `kbn-${task.id}`)) {
        return {
            async run() { return fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the actual host session for this D task'); },
            async verifyCurrentInputs() { return false; },
            async verifyRevisionSnapshot() { return false; },
            async verifyCurrentDeliveryInputs() { return false; },
            async verifyCompletionSnapshot() { return false; },
            async reconcileInterruptedRun() { return fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the actual host session for this D task'); },
            async closeInterruptedRun() { return fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the actual host session for this D task'); },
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
            async reconcileInterruptedRun() { return fail('correctable', 'contract-v2-required', ['chainId'], 'Use this tool only on an execution-contract-v2 chain'); },
            async closeInterruptedRun() { return fail('correctable', 'contract-v2-required', ['chainId'], 'Use this tool only on an execution-contract-v2 chain'); },
            async dispose() { },
        };
    }
    const matchesDeliveryAnchor = async (state, deliveryTask, repoDir, checked) => {
        if (state.runtime.adoptedChains.get(deliveryTask.chainId)?.deliveryAnchorVersion !== 1)
            return true;
        const anchor = deliveryAnchorForRepo(state.runtime, deliveryTask.id, repoDir, samePath);
        if (!anchor || anchor.chainId !== deliveryTask.chainId || anchor.taskId !== deliveryTask.id
            || anchor.identity.target.kind !== 'task' || anchor.identity.target.chainId !== deliveryTask.chainId
            || anchor.identity.target.taskId !== deliveryTask.id || anchor.identity.sessionId !== deliveryTask.sessionId
            || anchor.branch !== checked.branch)
            return false;
        try {
            const [expectedWorkdir, expectedCommon] = await Promise.all([
                realpath(anchor.worktreeDir), realpath(anchor.commonGitDir),
            ]);
            return checked.workdir === expectedWorkdir && checked.commonDir === expectedCommon;
        }
        catch {
            return false;
        }
    };
    const resolveCurrent = async (signal, item) => {
        const current = readBoardSnapshot(deps.service);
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
        const currentPlan = resolved.value.plan.body;
        const repoIndex = item?.repoIndex ?? 0;
        const approvedBindings = approvedRepoBindings(resolved.value.policy.body);
        const selectedBinding = approvedBindings[repoIndex];
        if (!selectedBinding) {
            return { ok: false, result: fail('correctable', 'verification-repo-index-invalid', ['repoIndex'], 'Select an approved repository index for this verification item') };
        }
        const approvedDirs = resolveApprovedRepoDirs(current, deliveryTask.chainId);
        if (approvedDirs.kind === 'rejected' || approvedDirs.repoDirs.length !== approvedBindings.length) {
            return { ok: false, result: fail('needs-evidence', 'target-repo-unavailable', ['taskId'], approvedDirs.kind === 'rejected' ? approvedDirs.reason : 'Approved repository attachments do not match the active policy') };
        }
        const targetRepoDir = approvedDirs.repoDirs[repoIndex];
        const target = { kind: 'resolved', repoDir: targetRepoDir };
        const deliveryMetadata = current.handoffs.get(deliveryTask.id)?.metadata;
        const primaryHandoffWorktree = deliveryMetadata?.['worktree_dir'];
        const additionalDeliveries = Array.isArray(deliveryMetadata?.['additional_deliveries'])
            ? deliveryMetadata['additional_deliveries'] : [];
        const selectedHandoffWorktree = repoIndex === 0 ? primaryHandoffWorktree : additionalDeliveries[repoIndex - 1]?.['worktree_dir'];
        const anchor = deliveryAnchorForRepo(current.runtime, deliveryTask.id, targetRepoDir, samePath);
        const legacyAgentCwd = repoIndex === 0 && input.action !== 'dt-recheck'
            && input.agentCwd && input.agentCwd !== currentChain.workspaceDir ? input.agentCwd : null;
        const candidateDir = typeof selectedHandoffWorktree === 'string' && selectedHandoffWorktree.trim()
            ? selectedHandoffWorktree.trim()
            : legacyAgentCwd ?? anchor?.worktreeDir ?? null;
        if (!candidateDir || !isAbsolute(candidateDir)) {
            return { ok: false, result: fail('needs-evidence', 'worktree-unavailable', ['worktreeDir'], 'Create and register the task feature worktree before running the contract') };
        }
        const checked = await checkRegisteredWorktree({
            targetRepoDir: target.repoDir,
            worktreeDir: candidateDir,
            targetBranch: selectedBinding.targetBranch,
            ...(selectedBinding.baseBranch !== undefined ? { baseBranch: selectedBinding.baseBranch } : {}),
            ...(selectedBinding.executionMode !== undefined ? { executionMode: selectedBinding.executionMode } : {}),
            ...(selectedBinding.worktreeName !== undefined ? { worktreeName: selectedBinding.worktreeName } : {}),
            ...(selectedBinding.executionDir !== undefined ? { executionDir: selectedBinding.executionDir } : {}),
            ...(signal ? { signal } : {}),
        });
        if (checked.kind !== 'registered') {
            return { ok: false, result: fail('needs-evidence', 'worktree-binding-unverified', ['worktreeDir'], checked.reason) };
        }
        if (!await matchesDeliveryAnchor(current, deliveryTask, target.repoDir, checked)) {
            return { ok: false, result: fail('needs-evidence', 'delivery-anchor-mismatch', ['worktreeDir'], 'Restore the persisted D delivery worktree and branch') };
        }
        if (input.action === 'dt-recheck') {
            const deliveredBranch = repoIndex === 0 ? deliveryMetadata?.['branch'] : additionalDeliveries[repoIndex - 1]?.['branch'];
            const deliveredCommit = repoIndex === 0 ? deliveryMetadata?.['commit_hash'] : additionalDeliveries[repoIndex - 1]?.['commit_hash'];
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
        const repo = selectedBinding;
        return { ok: true, worktreeDir: checked.workdir, repo, plan: currentPlan, branch: checked.branch, singleRepo: approvedBindings.length === 1 };
    };
    const resolveCurrentItemSources = async (currentPlan, refs, item, issue, check) => {
        const current = await resolveCurrent(check?.signal, item);
        if (!current.ok) {
            for (const ref of refs)
                issue?.(ref, current.result.code);
            return new Map();
        }
        const repoIndex = item?.repoIndex ?? 0;
        const allowed = new Set(canonicalExecutionSourceRefs(currentPlan.items
            .filter(candidate => (candidate.repoIndex ?? 0) === repoIndex)
            .flatMap(candidate => candidate.sourceRefs), current.repo.repoDir));
        const result = new Map();
        // Callers already resolved the qualifier. A second prefix can be a real directory.
        for (const ref of refs) {
            check?.signal?.throwIfAborted();
            if (!allowed.has(ref)) {
                issue?.(ref, 'not-in-plan');
                continue;
            }
            const root = current.worktreeDir;
            const target = sourcePath(ref, root);
            if (!target) {
                issue?.(ref, 'invalid-path');
                continue;
            }
            let stage = 'read';
            try {
                result.set(ref, await sourceArtifactFor(target, ref, artifacts, root, value => { stage = value; }, check));
            }
            catch (error) {
                if (stage === 'read' && error?.code === 'ENOENT') {
                    // Bootstrap writes carry no repository identity. Never infer a producer across roots.
                    const declared = current.singleRepo && current.plan.bootstrap.some(step => step.writes.includes(ref));
                    stage = declared ? 'pending-generation' : 'missing-file';
                }
                issue?.(ref, stage);
            }
        }
        return result.size === new Set(refs).size ? result : new Map();
    };
    const snapshotCurrentInputs = async (input, check) => {
        const head = await runGit(input.worktreeDir, ['rev-parse', 'HEAD'], check?.signal);
        if (head.code !== 0 || !head.stdout.trim())
            throw new Error('HEAD unavailable');
        const files = new Set(input.selectedFiles);
        const repoIndex = input.item.repoIndex ?? 0;
        for (const ref of repositorySnapshotFiles(input.plan.items, input.policy, repoIndex))
            files.add(ref);
        if (input.request.methodSourceRef)
            files.add(parseProjectMethodSourceRef(input.request.methodSourceRef)?.path ?? input.request.methodSourceRef.split('#', 1)[0]);
        const inputsByDigest = new Map();
        for (const artifact of input.sourceArtifacts)
            inputsByDigest.set(artifact.sha256, artifact);
        let partial = false;
        for (const ref of [...files].sort()) {
            check?.signal?.throwIfAborted();
            const target = sourcePath(ref, input.worktreeDir);
            if (!target) {
                partial = true;
                continue;
            }
            try {
                const artifact = await sourceArtifactFor(target, ref, artifacts, input.worktreeDir, undefined, check);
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
            repo: input.repo,
            worktreeDir: input.worktreeDir,
            branch: input.branch,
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
            const current = readBoardSnapshot(deps.service);
            const active = current.contracts?.active.get(guard.chainId);
            const pending = current.contracts?.pendingRuns.get(guard.requestId)?.request.request;
            const settlement = guard.runtimeIdentity && pending?.origin === 'd-gate'
                && pending.taskId === guard.taskId && pending.chainId === guard.chainId
                && canonicalDigest(pending.expectedPolicyRef) === canonicalDigest(guard.policyRef)
                && canonicalDigest(pending.expectedPlanRef) === canonicalDigest(guard.planRef)
                && (event.type === 'contract/run-assessed' || event.type === 'contract/run-reconciled'
                    || (event.type === 'contract/run-checkpoint' && event.pending.state === 'interrupted'));
            if (!settlement && (!active
                || canonicalDigest(active.policyRef) !== canonicalDigest(guard.policyRef)
                || canonicalDigest(active.planRef) !== canonicalDigest(guard.planRef)))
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
            const state = readBoardSnapshot(deps.service);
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
        resolveWorktree: async (_request, item) => {
            const resolved = await resolveCurrent(undefined, item);
            return resolved.ok ? { worktreeDir: resolved.worktreeDir, repo: resolved.repo, branch: resolved.branch } : null;
        },
        verifyWorktree: async ({ request, item, repo, worktreeDir: candidate }) => {
            try {
                const checked = await checkRegisteredWorktree({
                    targetRepoDir: repo.repoDir,
                    worktreeDir: candidate,
                    targetBranch: repo.targetBranch,
                    ...(repo.baseBranch !== undefined ? { baseBranch: repo.baseBranch } : {}),
                    ...(repo.executionMode !== undefined ? { executionMode: repo.executionMode } : {}),
                    ...(repo.worktreeName !== undefined ? { worktreeName: repo.worktreeName } : {}),
                    ...(repo.executionDir !== undefined ? { executionDir: repo.executionDir } : {}),
                });
                if (checked.kind !== 'registered')
                    return false;
                if (input.action === 'dt-recheck') {
                    const current = await resolveCurrent(undefined, item);
                    if (!current.ok || current.worktreeDir !== checked.workdir || current.branch !== checked.branch
                        || canonicalDigest(current.repo) !== canonicalDigest(repo))
                        return false;
                }
                if (repo.commonGitDir === null)
                    return true;
                return await realpath(repo.commonGitDir) === checked.commonDir;
            }
            catch {
                return false;
            }
        },
        resolveSelection: async (item, requested) => {
            const current = await resolveCurrent(undefined, item);
            if (!current.ok)
                return [];
            const root = current.worktreeDir;
            if (!Array.isArray(requested))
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
        resolveSources: async (refs, item, issue) => {
            const current = readBoardSnapshot(deps.service);
            const task = current.tasks.get(input.taskId);
            const contract = task ? current.contracts?.active.get(task.chainId) : undefined;
            const planRecord = contract && current.contracts?.plans.get(`${contract.planRef.id}:${contract.planRef.revision}`);
            return planRecord ? resolveCurrentItemSources(planRecord.body, refs, item, issue) : new Map();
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
        resolveReconciliationWindowIds: async (request, identity) => {
            const current = readBoardSnapshot(deps.service);
            const binding = request.origin === 'dt-recheck'
                ? current.runtime.dtRecheckRunBindings.get(request.requestId)
                : current.runtime.qualityRunBindings.get(request.requestId);
            if (!binding || runtimeAttemptKey(binding.identity) !== runtimeAttemptKey(identity))
                return null;
            return 'windowIds' in binding ? [...binding.windowIds] : [];
        },
        resolveReconciliationIdentity: async (request, callerIdentity) => {
            const current = readBoardSnapshot(deps.service);
            const binding = request.origin === 'dt-recheck'
                ? current.runtime.dtRecheckRunBindings.get(request.requestId)
                : current.runtime.qualityRunBindings.get(request.requestId);
            if (!binding || binding.identity.target.kind !== 'task'
                || binding.identity.target.chainId !== request.chainId
                || binding.identity.target.taskId !== request.taskId
                || runtimeTargetKey(binding.identity.target) !== runtimeTargetKey(callerIdentity.target))
                return null;
            return binding.identity;
        },
        now: () => Date.now(),
        createId: () => `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    });
    return {
        run: async (request, signal) => {
            const item = await (async () => {
                const current = readBoardSnapshot(deps.service);
                const task = current.tasks.get(request.taskId);
                const active = task ? current.contracts?.active.get(task.chainId) : undefined;
                const plan = active ? current.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`) : undefined;
                return plan?.body.items.find(value => value.id === request.itemId);
            })();
            const resolved = await resolveCurrent(signal, item);
            if (!resolved.ok)
                return resolved.result;
            return execution.run(request, signal);
        },
        verifyCurrentInputs: async (run) => verifyInputs(run, 'running'),
        verifyRevisionSnapshot: async (run) => verifyRevisionSnapshot(run),
        verifyCurrentDeliveryInputs: async (run) => verifyInputs(run, 'delivery'),
        verifyCompletionSnapshot: async (run, signal) => verifyInputs(run, 'completion-snapshot', signal),
        reconcileInterruptedRun: (request, observation) => execution.reconcileInterruptedRun(request, observation),
        closeInterruptedRun: request => execution.closeInterruptedRun(request),
        async dispose() {
            await execution.dispose();
        },
    };
    async function verifyRevisionSnapshot(run) {
        try {
            const current = readBoardSnapshot(deps.service);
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
            const revisionPlan = current.contracts?.plans.get(`${active.planRef.id}:${active.planRef.revision}`);
            const revisionItem = revisionPlan?.body.items.find(value => value.id === run.itemId);
            const resolved = await resolveCurrent(undefined, revisionItem);
            if (!resolved.ok || resolved.worktreeDir !== run.after.worktreeDir || resolved.branch !== run.after.branch
                || canonicalDigest(resolved.repo) !== canonicalDigest(run.after.repo))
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
    async function verifyInputs(run, mode, signal) {
        try {
            signal?.throwIfAborted();
            const current = readBoardSnapshot(deps.service);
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
            const sourceTask = input.action === 'dt-recheck' ? resolveDtDeliveryTask(current, currentTask) : currentTask;
            const currentChain = current.chains.get(currentTask.chainId);
            if (!sourceTask)
                return false;
            const repoIndex = item.repoIndex ?? 0;
            const selectedBinding = approvedRepoBindings(currentPolicy.body)[repoIndex];
            const approvedDirs = resolveApprovedRepoDirs(current, currentTask.chainId);
            if (!selectedBinding || approvedDirs.kind === 'rejected' || approvedDirs.repoDirs.length !== approvedRepoBindings(currentPolicy.body).length)
                return false;
            const targetRepoDir = approvedDirs.repoDirs[repoIndex];
            const handoff = current.handoffs.get(sourceTask.id)?.metadata;
            const handoffWorktree = handoff?.['worktree_dir'];
            const additional = Array.isArray(handoff?.['additional_deliveries'])
                ? handoff['additional_deliveries'] : [];
            const selectedHandoff = repoIndex === 0 ? handoffWorktree : additional[repoIndex - 1]?.['worktree_dir'];
            const anchor = deliveryAnchorForRepo(current.runtime, sourceTask.id, targetRepoDir, samePath);
            const legacyAgentCwd = repoIndex === 0 && input.action !== 'dt-recheck'
                && input.agentCwd && input.agentCwd !== currentChain.workspaceDir ? input.agentCwd : null;
            const candidateDir = mode === 'completion-snapshot'
                ? run.before.worktreeDir
                : typeof selectedHandoff === 'string' && selectedHandoff.trim()
                    ? selectedHandoff.trim() : legacyAgentCwd ?? anchor?.worktreeDir ?? null;
            if (!candidateDir || !isAbsolute(candidateDir) || currentChain.executionContractVersion !== 2)
                return false;
            const checked = await checkRegisteredWorktree({
                targetRepoDir,
                worktreeDir: candidateDir,
                ...(signal ? { signal } : {}),
                targetBranch: selectedBinding.targetBranch,
                ...(selectedBinding.baseBranch !== undefined ? { baseBranch: selectedBinding.baseBranch } : {}),
                ...(selectedBinding.executionMode !== undefined ? { executionMode: selectedBinding.executionMode } : {}),
                ...(selectedBinding.worktreeName !== undefined ? { worktreeName: selectedBinding.worktreeName } : {}),
                ...(selectedBinding.executionDir !== undefined ? { executionDir: selectedBinding.executionDir } : {}),
            });
            if (checked.kind !== 'registered'
                || checked.workdir !== run.before.worktreeDir
                || checked.branch !== run.before.branch
                || !await matchesDeliveryAnchor(current, sourceTask, targetRepoDir, checked))
                return false;
            const repo = selectedBinding;
            const expectedPaths = new Set([
                ...requested.selectedFiles,
                ...repositorySnapshotFiles(currentPlan.body.items, currentPolicy.body, repoIndex),
                ...(pending.methodSourceRef ? [parseProjectMethodSourceRef(pending.methodSourceRef)?.path ?? pending.methodSourceRef.split('#', 1)[0]] : []),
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
            const listed = await runGitBytes(checked.workdir, ['ls-tree', '-r', '--name-only', '-z', commitSha], signal);
            if (listed.code !== 0)
                return false;
            for (const name of listed.stdout.toString('utf8').split('\0'))
                if (name)
                    trackedAtCommit.add(name);
            const committedInputs = new Map();
            const committedSourceRefs = new Set();
            for (const artifact of run.after.inputs) {
                signal?.throwIfAborted();
                let value;
                try {
                    value = await artifacts.readJson(artifact);
                }
                catch {
                    return false;
                }
                const source = sourceArtifactBytes(value);
                if (!source || canonicalDigest(value) !== artifact.sha256)
                    return false;
                const relativePath = sourceRelativePath(source.relativePath, checked.workdir);
                if (!relativePath || !expectedPaths.has(source.relativePath))
                    return false;
                const priorBytes = committedInputs.get(relativePath);
                if (priorBytes && !priorBytes.equals(source.bytes))
                    return false;
                if (trackedAtCommit.has(relativePath)) {
                    const committed = await runGitBytes(checked.workdir, ['cat-file', 'blob', `${run.after.headSha}:${relativePath}`], signal);
                    if (committed.code !== 0 || !committed.stdout.equals(source.bytes))
                        return false;
                }
                committedInputs.set(relativePath, source.bytes);
                committedSourceRefs.add(source.relativePath);
            }
            if ([...expectedPaths].some(ref => !committedSourceRefs.has(ref)))
                return false;
            const executionSourceRefs = canonicalExecutionSourceRefs(item.sourceRefs, repo.repoDir);
            const check = { recorded: new Map(run.after.inputs.map(ref => [ref.sha256, ref])), ...(signal ? { signal } : {}) };
            const sources = await resolveCurrentItemSources(currentPlan.body, executionSourceRefs, item, undefined, check);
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
                        ...(pending.methodSourceRef ? [parseProjectMethodSourceRef(pending.methodSourceRef)?.path ?? pending.methodSourceRef.split('#', 1)[0]] : []),
                    ],
                    sourceArtifacts: sourceArtifacts.filter((artifact) => !!artifact),
                    worktreeDir: checked.workdir,
                    repo, branch: checked.branch,
                }, check);
            }
            catch {
                return false;
            }
            if (mode === 'completion-snapshot') {
                // Only tracked changes can alter the delivered code. Untracked files
                // (the P checklist copy, for example) are not part of the commit and
                // are verified separately by their own consumers.
                const status = await runGit(checked.workdir, ['status', '--porcelain=v1', '--untracked-files=no'], signal);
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
