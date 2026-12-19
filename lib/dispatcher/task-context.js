import { isV2W3Candidate } from '../domain/review-target.js';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { resolveRoleContractView, resolveW3StopContractView } from './contract-view.js';
import { renderCardFacts, renderTurnDelta } from './contract-context.js';
import { deliveryAnchorsForTask } from '../domain/runtime-execution.js';
/** A V2 contract-view refusal stops dispatch without falling back to a degraded prompt.
 *  The runner records a runtime interruption; after the persisted chain facts are
 *  repaired, the user can continue the same card with the full contract reloaded. */
export class ContractContextUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ContractContextUnavailableError';
    }
}
export function runnerContextAdditions(assignee, boundReviewTarget, ocrUnavailable) {
    let text = '';
    if (boundReviewTarget && (assignee === 'pt' || assignee === 'dt')) {
        text += '\n\n本轮评审目标由系统在执行开始时绑定；kanban_complete 的 review_evidence 无需填写 target。目标发生变化时必须重新评审。';
    }
    if (ocrUnavailable)
        text += '\n\n## OCR unavailable\nOCR 本轮不可用，不要重复调用 OCR preview/rule。根据批准的目标版本和 git diff、源码调用链及真实 TDD/测试证据独立审查；在评审交付中如实记录 OCR 未执行和实际依据。证据不足不得自动通过。';
    return text;
}
/** 组装派发上下文。仅 V2 链可执行；legacy 链为只读历史，不生成执行 prompt。 */
export function buildContext(_configProvider, task, state, resume, delivery = 'card') {
    const chain = state.chains.get(task.chainId);
    if (!chain)
        throw new Error(`missing chain binding for task ${task.id}`);
    if (isHistoricalChain(chain)) {
        throw new ContractContextUnavailableError('legacy-chain-read-only: historical chain execution is disabled; only V2 chains can be dispatched');
    }
    let resolved = resolveRoleContractView(state, task, resume);
    if (!resolved.ok && task.assignee === 'w' && task.mode === 'kb' && isV2W3Candidate(state, task)) {
        resolved = resolveW3StopContractView(state, task, resume);
    }
    if (!resolved.ok) {
        throw new ContractContextUnavailableError(`execution-contract-v2 contract context unavailable: ${resolved.code}: ${resolved.message}; refusing legacy prompt fallback`);
    }
    const anchorRequired = task.assignee === 'd' && task.mode === 'execute';
    const anchors = anchorRequired ? deliveryAnchorsForTask(state.runtime, task.id) : [];
    const anchor = anchors[0];
    if (anchorRequired && (anchors.length === 0 || anchors.some(candidate => !candidate.repoDir.trim() || !candidate.worktreeDir.trim() || !candidate.branch.trim() || !candidate.baseSha.trim()))) {
        throw new Error('delivery-anchor-unavailable: refusing V2 D prompt without a persisted worktree anchor');
    }
    const renderOptions = {
        resume,
        task: { title: task.title, body: task.body, status: task.status },
        ...(anchor ? { dAnchor: { repoDir: anchor.repoDir, worktreeDir: anchor.worktreeDir, branch: anchor.branch, baseSha: anchor.baseSha } } : {}),
    };
    // A persisted session is not proof that the first card survives in the
    // model's context. Reload current L2 facts and keep the real recovery state.
    const retained = delivery === 'retained-delta' || delivery === 'snapshot-action';
    const contract = delivery === 'card'
        ? renderCardFacts(resolved.view, renderOptions)
        : renderTurnDelta(resolved.view, {
            ...renderOptions,
            ...(delivery === 'retained-delta' ? { retainedCard: true } : {}),
            ...(delivery === 'snapshot-action' ? { snapshotCard: true } : {}),
        });
    // The exact L2 proof includes the validated persisted anchor appendix, which
    // the required Host snapshot carries when this text is not the followup.
    if (retained || !anchorRequired || !anchor)
        return contract;
    const heading = anchors.length === 1 ? '## D delivery worktree anchor' : '## D delivery worktree anchors';
    const details = anchors.map((candidate, index) => [
        ...(anchors.length > 1 ? ['### repoIndex=' + index] : []),
        `- source D task: ${candidate.sourceTaskId ?? 'initial approved baseline'}`,
        // Primary identity already appears in card evidence.
        ...(index === 0 ? [] : [
            `- repoDir=${candidate.repoDir}`,
            `- worktreeDir=${candidate.worktreeDir}`,
            `- branch=${candidate.branch}`,
            `- baseSha=${candidate.baseSha}`,
        ]),
        `- initial status sha256: ${candidate.initialStatusSha256}`,
        `- initial files: ${candidate.initialFiles.length === 0 ? 'none' : candidate.initialFiles.map(file => `${file.status} ${file.path}`).join(', ')}`,
    ].filter(Boolean).join('\n')).join('\n\n');
    return [contract, [
            heading,
            details,
        ].join('\n')].join('\n\n');
}
