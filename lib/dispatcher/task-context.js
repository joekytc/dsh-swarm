import { isV2W3Task } from '../domain/review-target.js';
import { executionContractModeOf } from '../domain/execution-contract-version.js';
import { resolveRoleContractView, resolveW3StopContractView } from './contract-view.js';
import { renderRoleContract } from './contract-context.js';
function executionContractMode(state, task) {
    const chain = state.chains.get(task.chainId);
    if (!chain)
        throw new Error(`missing chain binding for task ${task.id}`);
    return executionContractModeOf(chain.executionContractVersion);
}
/** A V2 contract-view refusal stops dispatch without falling back to legacy prompts.
 *  The runner records a runtime interruption; after the persisted chain facts are
 *  repaired, the user can continue the same card with the full contract reloaded. */
export class ContractContextUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ContractContextUnavailableError';
    }
}
/** 组装派发上下文。仅 V2 链可执行；legacy 链为只读历史，不生成执行 prompt。 */
export function buildContext(_configProvider, task, state, resume) {
    if (executionContractMode(state, task) !== 'v2') {
        throw new ContractContextUnavailableError('legacy-chain-read-only: legacy chain execution is disabled; only V2 chains can be dispatched');
    }
    let resolved = resolveRoleContractView(state, task, resume);
    if (!resolved.ok && task.assignee === 'w' && task.mode === 'kb' && isV2W3Task(state, task)) {
        resolved = resolveW3StopContractView(state, task, resume);
    }
    if (!resolved.ok) {
        throw new ContractContextUnavailableError(`execution-contract-v2 contract context unavailable: ${resolved.code}: ${resolved.message}; refusing legacy prompt fallback`);
    }
    const anchorRequired = task.assignee === 'd' && task.mode === 'execute';
    const anchor = anchorRequired ? state.runtime.deliveryAnchors.get(task.id) : undefined;
    if (anchorRequired && (!anchor
        || !anchor.repoDir.trim() || !anchor.worktreeDir.trim() || !anchor.branch.trim() || !anchor.baseSha.trim())) {
        throw new Error('delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor');
    }
    const contract = renderRoleContract(resolved.view, {
        resume,
        task: { title: task.title, body: task.body, status: task.status },
        ...(anchor ? { dAnchor: { repoDir: anchor.repoDir, worktreeDir: anchor.worktreeDir, branch: anchor.branch, baseSha: anchor.baseSha } } : {}),
    });
    if (!anchorRequired || !anchor)
        return contract;
    return [contract, [
            '## D delivery worktree anchor',
            `- source D task: ${anchor.sourceTaskId ?? 'initial approved baseline'}`,
            `- repoDir=${anchor.repoDir}`,
            `- worktreeDir=${anchor.worktreeDir}`,
            `- branch=${anchor.branch}`,
            `- baseSha=${anchor.baseSha}`,
            `- initial status sha256: ${anchor.initialStatusSha256}`,
            `- initial files: ${anchor.initialFiles.length === 0 ? 'none' : anchor.initialFiles.map(file => `${file.status} ${file.path}`).join(', ')}`,
            '- execute all edits, tests, and Git operations in the bound worktree; do not create, select, or report another worktree.',
        ].join('\n')].join('\n\n');
}
