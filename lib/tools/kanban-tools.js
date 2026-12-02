import { waiveReviewAndCancel } from '../services/review-waiver.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { completionPreflightRequiresAuthoritativeGate, KanbanService } from '../domain/kanban-service.js';
import { describeRoleDelivery } from '../domain/role-contract.js';
import { can } from '../domain/permissions.js';
import { resolveReviewTarget } from '../domain/review-target.js';
import { resolveApprovedRepoDir, resolveApprovedTargetBranch } from '../dispatcher/target-repo.js';
import { buildRuntimeView } from '../dispatcher/runtime-view.js';
import { computeRuntimeStatistics } from '../domain/runtime-statistics.js';
import { runtimeTargetKey } from '../domain/runtime-execution.js';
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
    const sessionId = exec.agent?.session?.header?.id;
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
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
    if (!targetBranch) {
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
    const approved = resolveApprovedRepoDir(state, args.chainId);
    if (approved.kind !== 'resolved')
        return {};
    const card = chain.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    const lines = [];
    // 正文已有 TARGET_REPO 时不重复注入（保留既有 marker，由绑定校验裁定是否匹配）；
    // 其余批准事实仍要送达：分支与 greenfield 不能因为模型自己写了路径就丢失。
    if (!/^[\t ]*TARGET_REPO[\t ]*=/m.test(args.body ?? ''))
        lines.push(`TARGET_REPO=${approved.repoDir}`);
    if (targetBranch && !bodyBranch)
        lines.push(`TARGET_BRANCH=${targetBranch}`);
    // greenfield 是已批准规格卡上的仓库事实；merge-gate 靠该标记建立首合入基线。
    if (card?.greenfield === true)
        lines.push('GREENFIELD=1');
    if (lines.length === 0)
        return {};
    return { body: [...lines, body].filter(value => value.length > 0).join('\n') };
}
/**
 * Expand the role completion descriptor into the handoff.metadata key names the
 * model must supply. The names come from the descriptor itself, so the tool
 * schema and the receiving gate cannot drift into two different lists.
 */
export function describeDeliveryKeys(role) {
    if (role === undefined) {
        return { text: 'Delivery keys follow the system-provided role completion descriptor; consult the current plan for required keys.', fallbackReason: 'role-unspecified' };
    }
    try {
        const descriptor = describeRoleDelivery(role, { phase: role, items: [], featurePushRequired: false });
        const required = descriptor.schema.required ?? [];
        const declared = Object.keys(descriptor.schema.properties ?? {});
        return {
            text: 'Delivery keys (handoff.metadata top level; derived from describeRoleDelivery for ' + role + '): required=[' + required.join(', ') + ']; declared=[' + declared.join(', ') + '].',
            fallbackReason: null,
        };
    }
    catch (error) {
        return {
            text: 'Delivery keys for ' + role + ' follow the system-provided completion descriptor and its current-plan items; the descriptor needs a live plan and cannot be expanded here.',
            fallbackReason: error instanceof Error ? error.message : String(error),
        };
    }
}
/** Tool definitions use the execution caller; task binding stays in the assembly closure. */
export function buildKanbanTools(service, getCaller, getAgents, role) {
    const deliveryKeys = describeDeliveryKeys(role).text;
    const pCompletionShapeHint = role === 'p'
        ? ' For execution-contract-v2 P, execution_plan.bootstrap must be an array (use [] when no bootstrap is planned); pt_risk.items must name each of the six risk categories exactly once; pt_risk.lowRisk must declare goalClear/localized/noSharedImpact/verificationSufficient/noImportantUnknown plus a non-empty reason; pt_decision.needed must agree with pt_risk and pt_decision.reason must be non-empty.'
        : '';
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
                return { task, handoff, comments, runtime: buildRuntimeView(state, task) };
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
                return (await service.completionDescriptor(caller.boundTaskId, caller.actor, {
                    boundTaskId: caller.boundTaskId,
                }));
            },
        }),
        defineTool({
            name: 'kanban_complete',
            description: 'Complete a task with handoff summary and metadata.',
            parameters: {
                taskId: { type: 'string', required: true },
                summary: { type: 'string', required: true, description: 'Human-readable completion summary' },
                dryRun: { type: 'boolean', description: 'Check completion fields without completing or advancing the task. A passing preflight does not run the formal quality gate or guarantee completion.' },
                // metadata 用官方 object schema（2026-09-21：{type:'json'} 不施加约束，模型双重编码字符串静默
                // 穿透到 delivery 闸才爆出误导性 "delivery required"——open object = 必须对象、键值任意，字符串
                // 由运行时 ToolArgsError "must be an object" 单轮拦截。additionalProperties 必填（DSL 硬规则）。
                metadata: { type: 'object', additionalProperties: true, description: deliveryKeys + pCompletionShapeHint + ' W3/kb may add report = { requirement, status, branch, acceptance, verification, leftovers?, todos? }; checklist task state is read from tasks.md and is not duplicated in this report. D(execute) on checklist-v1 chains also requires metadata.worktree_dir as a non-empty absolute execution-worktree path inside this object; a path in task body is not used. Pass the object itself — never a JSON-encoded string. Optional metadata.delegation (D(execute) 串行委派留痕) must be an object with packages (package boundaries), attempts (per-package child agent attempts), recovery (delegation fault recovery) and takeover (D direct takeover), and no extra keys — once provided it is strictly validated (invalid values are rejected, not ignored). For execution-contract-v2 D tasks, follow the system-provided D completion descriptor and its current-plan tdd.items; legacy v1 test_files/skipped declarations remain supported.', properties: {
                        // L1 工具层：delegation 对象形态声明（宿主 dsh-tools 运行时递归校验对象类型/必填键/未声明键）。
                        // 形状与总计划 v1.1 T12 的 `delegation: { packages, attempts, recovery, takeover }` 一致，
                        // 与 D 角色合同的 descriptor（src/domain/role-contract.ts 的 delegationSchema）同源：
                        // 工具层只挡结构错，值域与语义由 L2 接收器（kanban-service.completeTask）用同一份合同校验。
                        // v1（legacy）链仍用旧的 packages/subagents 计数形状，由 executionContractVersion 分流。
                        delegation: {
                            type: 'object', additionalProperties: false,
                            description: 'D(execute) 串行委派留痕（可选；提供即严格校验）：按实际独立边界划分的 packages、逐包子代理 attempts、委派故障恢复 recovery、以及 D 接手 takeover。不接受额外键。',
                            properties: {
                                packages: {
                                    type: 'array', required: true,
                                    description: '按实际独立实现与验证边界划分的任务包；不从任务条数猜包数。',
                                    items: {
                                        type: 'object', additionalProperties: false,
                                        properties: {
                                            id: { type: 'string', required: true, description: '包标识，唯一。' },
                                            itemIds: { type: 'array', required: true, items: { type: 'string' }, description: '本包覆盖的当前计划验证项 id。' },
                                            dependsOn: { type: 'array', required: true, items: { type: 'string' }, description: '前置包 id；按依赖顺序串行。' },
                                            basisRefs: { type: 'array', required: true, items: { type: 'string' }, description: '划包依据的引用。' },
                                        },
                                    },
                                },
                                attempts: {
                                    type: 'array', required: true,
                                    description: '逐包子代理尝试记录；sequence 从 1 连续递增，同一时刻只能有一个活动子代理。',
                                    items: {
                                        type: 'object', additionalProperties: false,
                                        properties: {
                                            sequence: { type: 'integer', required: true, description: '从 1 连续的序号。' },
                                            attemptId: { type: 'string', required: true, description: '尝试标识，唯一。' },
                                            packageId: { type: 'string', required: true, description: '本尝试所属的包 id。' },
                                            status: { type: 'string', required: true, enum: ['unsupported-effort', 'started', 'completed', 'failed', 'stopped'], description: '尝试状态。' },
                                            childTaskId: { type: 'string', description: '子代理任务 id；unsupported-effort 时不提供。' },
                                            effort: { type: 'string', description: '本次使用的推理程度。' },
                                            evidenceRefs: { type: 'array', required: true, items: { type: 'string' }, description: '本次尝试的证据引用。' },
                                            partialChangeRefs: { type: 'array', required: true, items: { type: 'string' }, description: '本次尝试留下的部分改动引用。' },
                                            selfCheckRefs: { type: 'array', required: true, items: { type: 'string' }, description: '本包自检证据引用；completed 时必填。' },
                                        },
                                    },
                                },
                                recovery: {
                                    type: 'object', required: true, additionalProperties: false,
                                    description: '委派故障恢复事实；无故障时 status=not-required 且不带证据。',
                                    properties: {
                                        status: { type: 'string', required: true, enum: ['not-required', 'recovered', 'exhausted'], description: '恢复状态。' },
                                        basisRefs: { type: 'array', required: true, items: { type: 'string' }, description: '恢复依据引用。' },
                                        evidenceRefs: { type: 'array', required: true, items: { type: 'string' }, description: '恢复证据引用。' },
                                        supportedEffort: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '恢复后支持的推理程度；未恢复时为 null。' },
                                    },
                                },
                                takeover: {
                                    type: 'object', required: true, additionalProperties: false,
                                    description: 'D 接手事实；仅在恢复耗尽且 D 直接接手时为 taken-over。',
                                    properties: {
                                        status: { type: 'string', required: true, enum: ['not-taken-over', 'taken-over'], description: '是否由 D 接手。' },
                                        packageIds: { type: 'array', required: true, items: { type: 'string' }, description: '由 D 接手完成的包 id。' },
                                        evidenceRefs: { type: 'array', required: true, items: { type: 'string' }, description: '接手证据引用。' },
                                        preservedChangeRefs: { type: 'array', required: true, items: { type: 'string' }, description: '已保留的部分改动引用。' },
                                    },
                                },
                            },
                        },
                        // L1 工具层：runner/command/source 三键全部可选，且只做结构提示。
                        // additionalProperties 必须为 true：v2 的 item shape 来自 RoleContractView descriptor；
                        // v1 legacy test_files/test_first/skipped/executed 继续兼容，不能在工具层重建第二份 schema。
                        // 键的非空校验（trim）不在此层——L1 只保证类型是 string（DSL 无 minLength）。
                        tdd: {
                            type: 'object', additionalProperties: true,
                            description: 'D(execute) TDD 声明（可选；test_files XOR skipped.reason 既有形状不变）：runner = 本轮实际使用的 runner id（自由命名，如 go-unit/vitest/web-e2e）；command = argv 形式单条命令（禁 ; | & > < 等 shell 元字符与重定向）；source = "<worktree 内相对路径>#<锚>"，命令必须出自该项目文件。缺 command/source 的 legacy 声明仍被接受（闸走 alarm-skip 留痕，不阻断）。',
                            properties: {
                                runner: { type: 'string', description: '本轮实际使用的 runner id（自由命名，如 go-unit / vitest / web-e2e）' },
                                command: { type: 'string', description: 'argv 形式单条命令（禁 shell 元字符/管道/重定向），如 go test ./...' },
                                source: { type: 'string', description: '"<worktree 内相对路径>#<锚>"，如 Makefile#test、package.json#scripts.test' },
                            },
                        },
                    } },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                // 运行时诚实检查（纵深）：schema 已强制 object，此处拦截直调/回归路径——绝不静默强转字符串
                const meta = args.metadata;
                if (meta !== undefined && (typeof meta !== 'object' || Array.isArray(meta))) {
                    throw new Error(`metadata must be a JSON object (got ${Array.isArray(meta) ? 'array' : typeof meta}) — pass the object itself, never a JSON-encoded string`);
                }
                const handoff = { summary: args.summary, metadata: (meta ?? {}), completedAt: Date.now() };
                if (args.dryRun === true) {
                    const preflight = await service.preflightCompletion(args.taskId, handoff, caller.actor, {
                        ...(caller.boundTaskId ? { boundTaskId: caller.boundTaskId } : {}),
                        recordRejection: false,
                    });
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
                    throw new Error('completion preflight failed: ' + detail.slice(0, 6000)
                        + (detail.length > 6000 ? ` | … ${preflight.errors.length} errors total; read kanban_completion_descriptor` : ''));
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
                const ev = await waiveReviewAndCancel(service, args.taskId, target.root.id, args.reason, caller.actor, getAgents?.());
                return ev;
            },
        }),
    ];
}
