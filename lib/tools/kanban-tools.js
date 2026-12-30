import { waiveReviewAndCancel } from '../services/review-waiver.js';
import { CompletionRejected, recoverablePublication, publicationAction, recoveryFor, recoveryText } from '../domain/kanban-recovery.js';
import { publicationInputErrors, recentRejections } from '../domain/role-contract.js';
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { completionPreflightRequiresAuthoritativeGate, KanbanService, readBoardSnapshot } from '../domain/kanban-service.js';
import { describeRoleDelivery } from '../domain/role-contract.js';
import { can } from '../domain/permissions.js';
import { resolveReviewTarget } from '../domain/review-target.js';
import { resolveApprovedRepoDirs, resolveApprovedTargetBranch } from '../dispatcher/target-repo.js';
import { buildRuntimeView } from '../dispatcher/runtime-view.js';
import { computeRuntimeStatistics } from '../domain/runtime-statistics.js';
import { roleForTask, resolveRoleContractView } from '../dispatcher/contract-view.js';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
import { hostSessionId } from '../domain/session-rotation.js';
import { noteToolFailure } from './tool-failure-context.js';
function guard(action, caller, task = null) {
    if (!can(action, caller.actor, task, { boundTaskId: caller.boundTaskId }))
        throw new Error('permission denied: ' + action);
}
/**
 * Assemble the D card's target bindings from the approved chain facts.
 *
 * Master plan v1.1 §T11 Step 6 requires 路径由正式绑定取，不靠 V 手抄 TARGET_*. The
 * approved repository is the single file-prefetch attachment of the approved
 * SpecCard, and the target branch is the approved policy's RepoBinding value —
 * the execution contract's only target-branch authority (the spec card field is
 * a planning-era value and must not become a second source). A body that
 * already carries a TARGET_REPO marker is left untouched so the existing marker
 * validation still decides whether it matches the binding.
 */
/**
 * Issue the phase-card admission for an adopted V2 chain.
 *
 * The phase comes from the chain's current orchestration round, not from the
 * caller's request: the server decides which stage card may be created. A
 * chain without the new protocol keeps the legacy creation path.
 */
async function phaseAdmissionFor(service, args, exec) {
    const state = await service.snapshot();
    const chain = state.chains.get(args.chainId);
    if (!chain || chain.executionContractVersion !== 2)
        return null;
    if (!state.runtime.adoptedChains.has(chain.id)) {
        throw new Error('create-task rejected: the V2 runtime has not adopted this chain; phase admission is unavailable');
    }
    // A real host call identity is required. A made-up callId would let a
    // caller replay another call's admission, so the admission is refused
    // instead of falling back to a plain create.
    if (typeof exec?.callId !== 'string' || !exec.callId.trim()) {
        throw new Error('permission denied: the current host tool call identity is unavailable; a V2 stage card needs a real callId');
    }
    const rawSessionId = exec.agent?.session?.header?.id;
    const sessionId = hostSessionId(typeof rawSessionId === 'string' ? rawSessionId : '');
    if (!sessionId) {
        throw new Error('permission denied: the host execution session identity is unavailable');
    }
    const callId = exec.callId;
    const prior = [...state.runtime.phaseCards.values()].filter(receipt => receipt.target.chainId === chain.id && receipt.callId === callId);
    if (prior.length > 1)
        throw new Error('phase card replay has conflicting receipts for the same callId');
    const phase = prior[0]?.target.phase ?? livePhaseOf(state, args.chainId, sessionId);
    if (!phase) {
        throw new Error('create-task rejected: the host session has no live orchestration round for this V2 chain');
    }
    const createRequestId = `create:${chain.id}:${phase}:${callId}`;
    const admission = await service.issuePhaseCardAdmission({
        chainId: args.chainId,
        phase,
        phaseRevision: prior[0]?.phaseRevision ?? phaseRevisionOf(state, args.chainId, phase),
        createRequestId,
        callId,
    });
    if (admission.identity.sessionId !== sessionId) {
        throw new Error('permission denied: the host execution session does not own this phase admission');
    }
    if (args.assignee !== admission.expectedAssignee || args.mode !== admission.expectedMode) {
        throw new Error('phase card request does not match the admitted assignee and mode');
    }
    if (args.parents && (args.parents.length !== admission.canonicalParentIds.length
        || new Set(args.parents).size !== args.parents.length
        || args.parents.some(parent => !admission.canonicalParentIds.includes(parent)))) {
        throw new Error('phase card request does not match the admitted parents');
    }
    return { admission, createRequestId, callId };
}
/**
 * The phase that currently has a live orchestration attempt on this chain.
 *
 * An ambiguous set of active phases cannot authorize a stage card.
 */
function livePhaseOf(state, chainId, sessionId) {
    const phases = new Set();
    for (const attempt of state.runtime.attempts.values()) {
        const { identity } = attempt;
        if (attempt.status !== 'active' || identity.target.kind !== 'orchestration'
            || identity.target.chainId !== chainId || identity.sessionId !== sessionId)
            continue;
        const current = state.runtime.currentByTarget.get(runtimeTargetKey(identity.target));
        if (!current || current.interruptionId || current.roundId !== identity.roundId
            || current.attemptId !== identity.attemptId)
            continue;
        phases.add(identity.target.phase);
    }
    if (phases.size > 1)
        throw new Error('phase card admission is ambiguous across active orchestration phases');
    return phases.values().next().value ?? null;
}
/** The revision of the current phase: how many stage cards this phase produced. */
function phaseRevisionOf(state, chainId, phase) {
    const revisions = [...state.runtime.phaseCards.values()]
        .filter(receipt => receipt.target.chainId === chainId && receipt.target.phase === phase)
        .map(receipt => receipt.phaseRevision);
    return Math.max(0, ...revisions) + 1;
}
async function assembleTargetBindings(service, args) {
    if (args.assignee !== 'd' || args.mode !== 'execute')
        return {};
    const state = await service.snapshot();
    const chain = state.chains.get(args.chainId);
    if (!chain || chain.executionContractVersion !== 2)
        return {};
    const body = (args.body ?? '').trim();
    // 单一权威：v2 执行合同的 RepoBinding。规格卡字段是规划期值，不参与裁决。
    const targetBranch = resolveApprovedTargetBranch(state, args.chainId);
    const { resolveApprovedBranchSemantics } = await import('../dispatcher/target-repo.js');
    const branches = resolveApprovedBranchSemantics(state, args.chainId);
    if (!targetBranch || !branches) {
        // v2 D 卡必须绑定到已批准 policy 的分支；权威不可得时不得建卡，
        // 更不能让正文携带模型自报的分支声明。
        throw new Error('D card target branch is unavailable: the approved policy target branch cannot be resolved');
    }
    // 正文里的分支声明是模型自报：只允许零个或一个，且必须与已批准 policy 精确相等。
    // 冲突或重复都拒绝建卡（否则 D 卡会携带第二个分支声明）。
    // 该检查必须在任何提前返回之前——仓库授权未就绪时同样不得让冲突声明落卡。
    const bodyBranches = [...(args.body ?? '').matchAll(/^[\t ]*TARGET_BRANCH[\t ]*=[\t ]*(\S+)/gm)]
        .map(match => match[1].trim());
    const emptyBranchDeclarations = [...(args.body ?? '').matchAll(/^[\t ]*TARGET_BRANCH[\t ]*=[ \t]*$/gm)].length;
    if (emptyBranchDeclarations > 0) {
        throw new Error('D card declares an empty target branch; exactly one approved declaration is allowed');
    }
    if (bodyBranches.length > 1) {
        throw new Error(`D card declares the target branch ${bodyBranches.length} times; exactly one approved declaration is allowed`);
    }
    const bodyBranch = bodyBranches[0];
    if (bodyBranch && bodyBranch !== targetBranch) {
        throw new Error(`D card target branch ${bodyBranch} conflicts with the approved target branch ${targetBranch}`);
    }
    const declaredMarkers = {};
    for (const [name, expected] of [['BASE_BRANCH', branches.baseBranch], ['MERGE_TARGET', branches.mergeTarget ?? 'none']]) {
        const declarations = [...(args.body ?? '').matchAll(new RegExp(`^[\\t ]*${name}[\\t ]*=[\\t ]*([^\\r\\n]*)$`, 'gm'))];
        if (declarations.length > 1 || (declarations.length === 1 && declarations[0][1].trim() !== expected)) {
            throw new Error(`D card ${name} conflicts with the approved policy; correct the marker and retry`);
        }
        if (declarations.length)
            declaredMarkers[name] = expected;
    }
    const approved = resolveApprovedRepoDirs(state, args.chainId);
    if (approved.kind !== 'resolved')
        return {};
    const card = chain.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    const lines = [];
    // 正文已有 TARGET_REPO 时不重复注入（保留既有 marker，由绑定校验裁定是否匹配）；
    // 其余批准事实仍要送达：分支与 greenfield 不能因为模型自己写了路径就丢失。
    if (!/^[\t ]*TARGET_REPO[\t ]*=/m.test(args.body ?? '')) {
        for (const repoDir of approved.repoDirs)
            lines.push(`TARGET_REPO=${repoDir}`);
    }
    if (branches.explicit && !declaredMarkers['BASE_BRANCH'])
        lines.push(`BASE_BRANCH=${branches.baseBranch}`);
    if (targetBranch && !bodyBranch)
        lines.push(`TARGET_BRANCH=${targetBranch}`);
    if (branches.explicit && !declaredMarkers['MERGE_TARGET'])
        lines.push(`MERGE_TARGET=${branches.mergeTarget ?? 'none'}`);
    // greenfield 是已批准规格卡上的仓库事实；merge-gate 靠该标记建立首合入基线。
    if (card?.greenfield === true)
        lines.push('GREENFIELD=1');
    if (lines.length === 0)
        return {};
    return { body: [...lines, body].filter(value => value.length > 0).join('\n') };
}
/**
 * A placeholder plan item used only to derive the descriptor's top-level key
 * names. D/DT descriptors refuse to render without current plan items, while the
 * top-level names they declare do not depend on item values (only `tdd`'s nested
 * shape does), so a placeholder keeps the key list derivable at tool-build time
 * without inventing plan facts.
 */
const KEY_DERIVATION_ITEM = {
    id: '<plan item id>', obligationIds: [], targetIds: [], method: 'docs-only', layer: '<layer>',
    runner: null, argv: [], cwd: '.', sourceRefs: [],
    selection: { kind: 'files', values: [] },
    expectedAssertions: [], evidenceRequirements: [], gapId: null,
};
export function deliveryKeyNames(role, additionalRepos) {
    try {
        const descriptor = describeRoleDelivery(role, { phase: role, items: [KEY_DERIVATION_ITEM], featurePushRequired: false, additionalRepos });
        return { names: Object.keys(descriptor.schema.properties ?? {}), fallbackReason: null };
    }
    catch (error) {
        return { names: [], fallbackReason: error instanceof Error ? error.message : String(error) };
    }
}
/**
 * L1 declaration of one D delegation value: structure only. The four T12 keys
 * and their container types are declared so a wrong container or a missing key
 * is rejected before dispatch, while everything inside them is validated by the
 * D receiver against the same descriptor (`delegationSchema` in
 * `src/domain/role-contract.ts`). Field-level prose stays in the descriptor;
 * repeating it here only duplicated the payload the model already receives.
 */
const DELEGATION_L1_SCHEMA = {
    type: 'object', additionalProperties: false,
    properties: {
        packages: { type: 'array', required: true },
        attempts: { type: 'array', required: true },
        recovery: { type: 'object', required: true, additionalProperties: true },
        takeover: { type: 'object', required: true, additionalProperties: true },
    },
};
/**
 * The `metadata` parameter.
 *
 * Key names come from the role descriptor; values stay unconstrained at L1
 * (`type: 'json'`) because the receiving gate validates them against that same
 * descriptor and reports the field path, expectation and fix. Declaring a closed
 * object is what stops the schema from inviting keys the gate then rejects.
 *
 * `delegation` is declared for `d` only: no other role delivers it, and the
 * closed object would reject it there anyway.
 *
 * A toolset built without a role binding cannot know the key set, so that object
 * stays open and the receiver stays the single authority. In production only the
 * W toolset reaches this path, and W completion derives page_path/kb_url/
 * publication from the durable publication record.
 */
function buildMetadataParameter(role, additionalRepos) {
    if (role === undefined) {
        return {
            type: 'object', additionalProperties: true,
            description: 'Handoff metadata; fields are defined by the role completion descriptor (kanban_completion_descriptor). No role binding here, so the object stays open and the receiver names any rejected field. Pass the object itself, never a JSON-encoded string.',
        };
    }
    const properties = {};
    for (const name of deliveryKeyNames(role, additionalRepos).names) {
        if (name === 'delegation')
            continue;
        properties[name] = { type: 'json' };
    }
    if (role === 'd')
        properties['delegation'] = DELEGATION_L1_SCHEMA;
    return {
        type: 'object', additionalProperties: false,
        description: 'Handoff metadata; fields are defined by the role completion descriptor (kanban_completion_descriptor). Pass the object itself, never a JSON-encoded string.',
        properties,
    };
}
class PreflightRejected extends Error {
    result;
    constructor(message, result) { super(message); this.result = result; }
}
function completionRecovery(state, task, reason, fact, preflight) {
    const recovery = recoveryFor('kanban_complete', task, reason, fact);
    if (task?.status === 'running' && task.assignee === 'w' && recovery.code === 'outcome-unknown'
        && recoverablePublication(state, task.id)) {
        return { ...recovery, nextAction: publicationAction(state, task), retryWhen: '原页可读且来源仍然有效' };
    }
    if (task?.status === 'running' && task.assignee === 'w' && state.contracts?.publications.has(task.id)) {
        return { ...recovery, nextAction: '已发布，核对来源及回执，修复交付错误后省略 content 继续完成。', doNot: '不重复发布，不覆盖正文。' };
    }
    if (task?.status === 'running' && preflight) {
        const external = preflight.errors.find(issue => issue.owner === 'system');
        if (external)
            return { ...recovery, owner: 'system', nextAction: external.fix, retryWhen: '系统绑定或依赖恢复后重新预检' };
        const pending = preflight.errors.find(issue => issue.actual === 'needs-evidence');
        if (pending)
            return { ...recovery, code: 'evidence-missing', nextAction: pending.fix, retryWhen: 'Recheck after collecting the missing evidence.' };
        const checklist = preflight.errors.find(issue => issue.layer === 'checklist-lifecycle');
        if (checklist)
            return { ...recovery, nextAction: checklist.fix + ' 核对 kanban_completion_descriptor 的其余要求。' };
    }
    if (task?.assignee !== 'w' || task.status !== 'running' || recovery.code !== 'completion-preflight-failed')
        return recovery;
    const view = resolveRoleContractView(state, task);
    const action = view.ok && view.view.bindings.find(binding => binding.name === 'publicationAction')?.value;
    return { ...recovery, nextAction: (action || '等待发布来源及合同恢复')
            + '。核对 kanban_completion_descriptor 的 systemFacts.publication，回执有效后 metadata 可传 {}。' };
}
function taskRecovery(state, task) {
    if (task.status === 'blocked' || task.status === 'interrupted' || task.status === 'failed') {
        return { recovery: recoveryFor('kanban_complete', task) };
    }
    if (task.status !== 'running')
        return {};
    const last = recentRejections(state.events, task.id, 1)[0];
    return last && !last.historical ? { recovery: completionRecovery(state, task, last.rule, last) } : {};
}
/** Keep SDK error semantics. Never infer authorization from a failed call or read another task's rejection. */
function withRecovery(def, service) {
    return { ...def, async execute(args, exec) {
            try {
                return await def.execute(args, exec);
            }
            catch (error) {
                if (error instanceof ToolArgsError || !(error instanceof Error) || exec?.signal?.aborted || error.name === 'AbortError')
                    throw error;
                const id = args?.taskId;
                let state;
                if (typeof id === 'string' && !/^permission denied/i.test(error.message)) {
                    try {
                        state = service.snapshotSync();
                    }
                    catch { /* Preserve the original failure. */ }
                }
                const task = typeof id === 'string' ? state?.tasks.get(id) : undefined;
                const fact = error instanceof CompletionRejected ? error.fact : undefined;
                const recovery = def.name === 'kanban_complete' && state
                    ? completionRecovery(state, task, error.message, fact, error instanceof PreflightRejected ? error.result : undefined)
                    : recoveryFor(def.name, task, error.message, fact);
                const message = error.message + '；' + recoveryText(recovery);
                noteToolFailure(def.name, exec?.callId, message, recovery.code);
                throw Object.assign(new Error(message, { cause: error }), { code: recovery.code, recovery });
            }
        } };
}
export function buildKanbanTools(service, getCaller, getAgents, role, additionalRepos, publish, verifyPublished, getHost) {
    const combined = !!publish && (role === 'w2' || role === 'w3');
    const metadataParameter = buildMetadataParameter(role, additionalRepos);
    return [
        defineTool({
            name: 'kanban_show',
            description: 'Show a kanban task with its handoffs and comments.',
            parameters: {
                taskId: { type: 'string', required: true, description: 'Task id (t_xxx)' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('view', caller);
                const state = await service.snapshot();
                const task = state.tasks.get(args.taskId);
                if (!task)
                    throw new Error('unknown task: ' + args.taskId);
                const handoff = state.handoffs.get(args.taskId) ?? null;
                const comments = state.events.filter((e) => e.taskId === args.taskId && e.kind === 'task/commented').map((e) => e.payload['body']);
                // The shared runtime view: the conversation and the board read the same
                // lifecycle, stop reason and available actions.
                return { task, handoff, comments, runtime: buildRuntimeView(state, task), ...taskRecovery(state, task) };
            },
        }),
        defineTool({
            name: 'kanban_chain',
            description: 'Show a chain\u2019s full status at a glance: chain + spec card + all task cards (with handoffs/comments) + audit warning. Read-only inspection for requirement-chain tracing.',
            parameters: {
                chainId: { type: 'string', required: true, description: 'Chain id (ch_xxx)' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('view', caller);
                const state = await service.snapshot();
                const chain = state.chains.get(args.chainId);
                if (!chain)
                    throw new Error('unknown chain: ' + args.chainId);
                const specCard = state.specCards.get(chain.specCardId ?? '') ?? null;
                const tasks = [...state.tasks.values()]
                    .filter((t) => t.chainId === args.chainId)
                    .sort((a, b) => a.priority - b.priority)
                    .map((t) => ({
                    id: t.id,
                    title: t.title,
                    assignee: t.assignee,
                    mode: t.mode,
                    status: t.status,
                    parents: t.parents,
                    children: t.children,
                    attempts: t.attempts,
                    blockedReason: state.events
                        .filter((e) => e.taskId === t.id && e.kind === 'task/blocked')
                        .at(-1)?.payload['reason'] ?? null,
                    comments: state.events
                        .filter((e) => e.taskId === t.id && e.kind === 'task/commented')
                        .map((e) => e.payload['body']),
                    handoff: state.handoffs.get(t.id) ?? null,
                    runtime: buildRuntimeView(state, t),
                    ...taskRecovery(state, t),
                }));
                const auditWarning = state.auditWarnings.get(args.chainId) ?? null;
                // The chain summary carries the same recovery statistics the board
                // reads, so the two surfaces cannot disagree about the numbers. A
                // malformed historical runtime event must never hide the cards and
                // their blocked reasons from this read-only surface, so the optional
                // statistics are computed fail-open while everything else stays exact.
                const statisticsResult = (() => {
                    try {
                        return { statistics: computeRuntimeStatistics(state, args.chainId), statisticsError: null };
                    }
                    catch (error) {
                        return { statistics: null, statisticsError: error instanceof Error ? error.message : String(error) };
                    }
                })();
                return { chain, specCard, tasks, auditWarning, ...statisticsResult };
            },
        }),
        defineTool({
            name: 'kanban_create',
            description: 'Create a kanban task (orchestrator V or human only).',
            parameters: {
                chainId: { type: 'string', required: true, description: 'Chain id (ch_xxx)' },
                title: { type: 'string', required: true },
                body: { type: 'string', description: 'Task body; handoffs are injected via parents, not body' },
                assignee: { type: 'string', enum: ['p', 'w', 'd', 'pt', 'dt'], required: true },
                mode: { type: 'string', enum: ['file', 'external', 'kb', 'openspec', 'align', 'execute', 'review-plan', 'review-impl'], required: true },
                parents: { type: 'array', items: { type: 'string' } },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('create-task', caller);
                // V owns no completion tool, so a card assigned to V could never be
                // closed through its own role surface. Refuse it at creation time
                // instead of producing an unclosable card.
                if (args.assignee === 'v') {
                    throw new Error('kanban_create rejected: a card assigned to v cannot be completed; use an execution role');
                }
                const bindings = await assembleTargetBindings(service, args);
                // On an adopted V2 chain the stage card is created under a
                // server-issued phase admission: the server decides the assignee, the
                // mode and the canonical parents, so a model cannot talk its way into
                // a card for another phase or with arbitrary parents.
                const admission = await phaseAdmissionFor(service, args, exec);
                if (admission) {
                    return (await service.createPhaseTask({
                        admission: admission.admission,
                        chainId: args.chainId,
                        title: args.title,
                        // The approved target bindings are injected here too: the phase
                        // admission decides the role, the mode and the parents, but the
                        // card body still has to carry the approved repository facts.
                        ...((bindings.body ?? args.body) === undefined ? {} : { body: bindings.body ?? args.body }),
                        createRequestId: admission.createRequestId,
                        callId: admission.callId,
                    }, caller.actor));
                }
                return (await service.createTask({ ...args, ...bindings }, caller.actor));
            },
        }),
        defineTool({
            name: 'kanban_completion_descriptor',
            description: 'Read the current role completion contract: required keys, full skeleton, system-bound refs, delivery rules and a preflight of the currently empty metadata. Read-only; call before kanban_complete.',
            parameters: {},
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(_args, exec) {
                const caller = getCaller(exec);
                if (!caller.boundTaskId)
                    throw new Error('kanban_completion_descriptor requires a bound task');
                const descriptor = await service.completionDescriptor(caller.boundTaskId, caller.actor, {
                    boundTaskId: caller.boundTaskId,
                });
                if (descriptor.contractError)
                    return { ...descriptor, recovery: recoveryFor('kanban_completion_descriptor', service.snapshotSync().tasks.get(caller.boundTaskId)) };
                return descriptor;
            },
        }),
        defineTool({
            name: 'kanban_complete',
            description: combined ? 'Pass content to publish and complete once. After publication omit content and reuse the verified receipt.'
                : 'Complete a task with handoff summary and metadata.',
            parameters: {
                taskId: { type: 'string', required: true },
                summary: { type: 'string', required: true, description: 'Human-readable completion summary' },
                dryRun: { type: 'boolean', description: 'Check completion fields without completing or advancing the task. A passing preflight does not run the formal quality gate or guarantee completion.' },
                // metadata 声明：键名来自角色 descriptor，值域交给接收器按同一份 descriptor 校验。
                // additionalProperties:false 让"未声明键"在 L1 就被拒，而不是先邀请再被 L2 拒绝。
                ...(combined ? { content: { type: 'string', description: 'Markdown body to publish before completion. Service binds receipt. Omit for an existing receipt.' } } : {}),
                metadata: metadataParameter,
            },
            output: { schema: { type: 'json' }, render: (args, value) => {
                    const result = value;
                    const receipt = args.dryRun !== true && result?.status === 'done' && result.id === args.taskId
                        ? `任务已完成：${args.summary}\n后续流转请查看看板。\n`
                        : '';
                    return [{ type: 'text', text: receipt + JSON.stringify(value) }];
                } },
            async execute(args, exec) {
                const caller = getCaller(exec);
                // 运行时诚实检查（纵深）：schema 已强制 object，此处拦截直调/回归路径——绝不静默强转字符串
                if (caller.boundTaskId !== args.taskId)
                    guard('complete', caller);
                const meta = args.metadata;
                if (args.content !== undefined && (!exec?.agent || !publish || !combined || caller.actor !== 'w' || caller.boundTaskId !== args.taskId)) {
                    throw new Error('permission denied: content requires the bound W publication task');
                }
                if (meta !== undefined && (meta === null || typeof meta !== 'object' || Array.isArray(meta))) {
                    throw new Error(`metadata must be a JSON object (got ${Array.isArray(meta) ? 'array' : typeof meta}) — pass the object itself, never a JSON-encoded string`);
                }
                const handoff = { summary: args.summary, metadata: (meta ?? {}), completedAt: Date.now() };
                if (args.content !== undefined) {
                    const state = readBoardSnapshot(service);
                    const task = state.tasks.get(args.taskId);
                    if (!task || task.assignee !== 'w' || task.mode !== 'kb' || !publish || (role !== 'w2' && role !== 'w3')
                        || state.chains.get(task.chainId)?.executionContractVersion !== 2 || roleForTask(state, task) !== role) {
                        throw new Error('permission denied: invalid publication binding');
                    }
                    guard('complete', caller, task);
                    if (task.status !== 'running')
                        throw new Error('publication requires a running task');
                    if (typeof args.content !== 'string' || !args.content.trim() || typeof args.summary !== 'string' || !args.summary.trim()
                        || (args.dryRun !== undefined && typeof args.dryRun !== 'boolean'))
                        throw new Error('kanban_complete input error: non-empty content and summary, boolean dryRun required');
                    const invalid = publicationInputErrors(role, handoff.metadata);
                    if (invalid.length)
                        throw new Error('kanban_complete input error: ' + invalid.join(' | '));
                    const preview = await service.preflightCompletion(args.taskId, handoff, caller.actor, { boundTaskId: caller.boundTaskId, recordRejection: false });
                    const errors = preview.errors.filter(issue => issue.path !== 'contract.publication' || issue.actual !== 'missing');
                    if (errors.length)
                        throw new PreflightRejected('completion preflight failed: ' + errors.map(issue => issue.fix).join(' | '), preview);
                    if (args.dryRun === true)
                        return { ...preview, errors, ok: true, readiness: 'requires-execution',
                            pendingChecks: ['publish-or-reconcile', ...(preview.pendingChecks ?? [])] };
                    exec?.signal?.throwIfAborted();
                    await publish(args.taskId, args.content);
                    exec?.signal?.throwIfAborted();
                }
                const reconcile = (role === 'w2' || role === 'w3') && verifyPublished && args.content === undefined
                    && caller.actor === 'w' && caller.boundTaskId === args.taskId && exec?.agent
                    && recoverablePublication(readBoardSnapshot(service), args.taskId)?.phase === role;
                let verified = false;
                if (reconcile && verifyPublished && exec) {
                    const preview = await service.preflightCompletion(args.taskId, handoff, caller.actor, {
                        boundTaskId: args.taskId, recordRejection: false,
                    });
                    if (preview.errors.length && preview.errors.every(issue => issue.path === 'contract.publication' && issue.actual === 'missing')) {
                        if (args.dryRun === true)
                            return { ...preview, ok: true, errors: [], readiness: 'requires-execution',
                                pendingChecks: ['publish-or-reconcile', ...(preview.pendingChecks ?? [])] };
                        exec.signal?.throwIfAborted();
                        await verifyPublished(args.taskId);
                        verified = true;
                        exec.signal?.throwIfAborted();
                    }
                }
                if (args.dryRun === true) {
                    const preflight = await service.preflightCompletion(args.taskId, handoff, caller.actor, {
                        ...(caller.boundTaskId ? { boundTaskId: caller.boundTaskId } : {}),
                        recordRejection: false,
                    });
                    if (!preflight.ok) {
                        // Preserve the SDK rejection for out-of-index citations, with all related fixes.
                        if (preflight.errors.some(issue => issue.actual.startsWith('invalid-review-references:'))) {
                            throw new PreflightRejected(preflight.errors.map(issue => issue.actual + ' — ' + issue.fix).join(' | ').slice(0, 6000), preflight);
                        }
                        const state = readBoardSnapshot(service);
                        const task = state.tasks.get(args.taskId);
                        const recovery = completionRecovery(state, task, 'completion preflight failed', undefined, preflight);
                        return { ...preflight, recovery };
                    }
                    return preflight;
                }
                const preflight = await service.preflightCompletion(args.taskId, handoff, caller.actor, {
                    ...(caller.boundTaskId ? { boundTaskId: caller.boundTaskId } : {}),
                    recordRejection: true,
                });
                if (!preflight.ok) {
                    if (completionPreflightRequiresAuthoritativeGate(preflight)) {
                        // The formal receiver seals these failures into `blocked`. Keep the
                        // authoritative gate instead of downgrading it to a correction loop.
                        const done = await service.completeTask(args.taskId, {
                            summary: args.summary, metadata: (meta ?? {}), completedAt: Date.now(),
                        }, caller.actor, { boundTaskId: caller.boundTaskId });
                        return done;
                    }
                    const detail = preflight.errors.map(error => `[${error.layer}] ${error.path}: expected ${error.expected}; received ${error.actual}; ${error.fix}`).join(' | ');
                    // A payload with many bad fields must stay readable: keep the structured
                    // prefix intact and bound the aggregate so one call cannot flood the model.
                    throw new PreflightRejected('completion preflight failed: ' + detail.slice(0, 6000)
                        + (detail.length > 6000 ? ' | … ' + preflight.errors.length + ' errors total; read kanban_completion_descriptor' : ''), preflight);
                }
                if (verifyPublished && args.content === undefined && !verified) {
                    if (!exec?.agent || caller.actor !== 'w' || caller.boundTaskId !== args.taskId)
                        throw new Error('permission denied: publication verification');
                    await verifyPublished(args.taskId);
                    exec.signal?.throwIfAborted();
                }
                const done = await service.completeTask(args.taskId, { summary: args.summary, metadata: (meta ?? {}), completedAt: Date.now() }, caller.actor, { boundTaskId: caller.boundTaskId });
                return done;
            },
        }),
        defineTool({
            name: 'kanban_block',
            description: 'Block a task with a reason (needs human input).',
            parameters: {
                taskId: { type: 'string', required: true },
                reason: { type: 'string', required: true },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                const blocked = await service.blockTask(args.taskId, args.reason, caller.actor, { boundTaskId: caller.boundTaskId });
                return blocked;
            },
        }),
        defineTool({
            name: 'kanban_heartbeat',
            description: 'Signal liveness during a long task.',
            parameters: { taskId: { type: 'string', required: true } },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                const beat = await service.heartbeat(args.taskId, caller.actor, { boundTaskId: caller.boundTaskId });
                return beat;
            },
        }),
        defineTool({
            name: 'kanban_comment',
            description: 'Append a persistent comment to a task thread.',
            parameters: {
                taskId: { type: 'string', required: true },
                body: { type: 'string', required: true },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                const task = (await service.snapshot()).tasks.get(args.taskId);
                if (!task)
                    throw new Error('unknown task: ' + args.taskId);
                guard('comment', caller, task);
                const ev = await service.comment(args.taskId, args.body, caller.actor, { boundTaskId: caller.boundTaskId });
                return ev;
            },
        }),
        defineTool({
            name: 'kanban_list',
            description: 'List tasks filtered by assignee/status. Returns a compact summary (id/title/assignee/status/updated) by default; pass full=true for whole task objects.',
            parameters: {
                assignee: { type: 'string', enum: ['v', 'p', 'w', 'd', 'pt', 'dt'] },
                status: { type: 'string' },
                limit: { type: 'integer', description: 'Page size (default 20)' },
                page: { type: 'integer', description: '1-based page number (default 1)' },
                full: { type: 'boolean', description: 'true returns whole task objects instead of the summary' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('view', caller);
                const state = await service.snapshot();
                const all = await service.listTasks({ assignee: args.assignee, status: args.status });
                const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 20;
                const page = typeof args.page === 'number' && args.page > 0 ? Math.floor(args.page) : 1;
                const start = (page - 1) * limit;
                const updated = new Map();
                for (const event of state.events) {
                    if (event.taskId)
                        updated.set(event.taskId, Math.max(updated.get(event.taskId) ?? 0, event.at));
                }
                const rows = all.slice(start, start + limit).map((task) => args.full
                    ? task
                    : { id: task.id, title: task.title, assignee: task.assignee, status: task.status, updated: updated.get(task.id) ?? 0 });
                return { total: all.length, page, limit, hasMore: start + limit < all.length, tasks: rows };
            },
        }),
        defineTool({
            name: 'kanban_unblock',
            description: 'Release a blocked task (human only; disposition and audited reason required).',
            parameters: {
                taskId: { type: 'string', required: true },
                disposition: { type: 'string', required: true, description: 'continue | external-fixed | redirect (abandon creates a replacement card through the board action)' },
                reason: { type: 'string', required: true },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                if (!['continue', 'external-fixed', 'redirect'].includes(args.disposition)) {
                    throw new Error('unsupported disposition; use continue, external-fixed, or redirect');
                }
                const task = await service.unblockTask(args.taskId, {
                    disposition: args.disposition, reason: args.reason,
                }, caller.actor);
                return task;
            },
        }),
        // 人工恢复能力（2026-09-15）：仅 human（caller.actor 由主会话/角色装配注入；角色工具面不暴露这两个工具）。
        defineTool({
            name: 'kanban_reopen_chain',
            description: 'Reopen a blocked chain back to executing (human only; reason required).',
            parameters: {
                chainId: { type: 'string', required: true, description: 'Chain id (ch_xxx)' },
                reason: { type: 'string', required: true, description: 'Recovery reason (audited)' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('reopen-chain', caller);
                const ev = await service.reopenChain(args.chainId, args.reason, caller.actor);
                return ev;
            },
        }),
        defineTool({
            name: 'kanban_waive_review',
            description: 'Waive a failed/gave-up review card for its target task (human only; reason required).',
            parameters: {
                taskId: { type: 'string', required: true, description: 'Review card id (pt/dt card)' },
                reason: { type: 'string', required: true, description: 'Waive reason (audited)' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('waive-review', caller);
                const state = await service.snapshot();
                const reviewTask = state.tasks.get(args.taskId);
                if (!reviewTask)
                    throw new Error('unknown review task: ' + args.taskId);
                const target = resolveReviewTarget(state, reviewTask, reviewTask.chainId);
                if (!target)
                    throw new Error('review target not resolvable for ' + args.taskId);
                const ev = await waiveReviewAndCancel(service, args.taskId, target.root.id, args.reason, caller.actor, getAgents?.(), getHost?.());
                return ev;
            },
        }),
    ].map(def => withRecovery(def, service));
}
