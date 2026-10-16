import { waiveReviewAndCancel } from '../services/review-waiver.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { KanbanService } from '../domain/kanban-service.js';
import { can } from '../domain/permissions.js';
import { resolveReviewTarget } from '../domain/review-target.js';
function guard(action, caller, task = null) {
    if (!can(action, caller.actor, task, { boundTaskId: caller.boundTaskId }))
        throw new Error('permission denied: ' + action);
}
/** Tool definitions use the execution caller; task binding stays in the assembly closure. */
export function buildKanbanTools(service, getCaller, getAgents) {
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
                return { task, handoff, comments };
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
                }));
                const auditWarning = state.auditWarnings.get(args.chainId) ?? null;
                return { chain, specCard, tasks, auditWarning };
            },
        }),
        defineTool({
            name: 'kanban_create',
            description: 'Create a kanban task (orchestrator V or human only).',
            parameters: {
                chainId: { type: 'string', required: true, description: 'Chain id (ch_xxx)' },
                title: { type: 'string', required: true },
                body: { type: 'string', description: 'Task body; handoffs are injected via parents, not body' },
                assignee: { type: 'string', enum: ['v', 'p', 'w', 'd', 'pt', 'dt'], required: true },
                mode: { type: 'string', enum: ['file', 'external', 'kb', 'openspec', 'align', 'execute', 'review-plan', 'review-impl'], required: true },
                parents: { type: 'array', items: { type: 'string' } },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('create-task', caller);
                return (await service.createTask(args, caller.actor));
            },
        }),
        defineTool({
            name: 'kanban_complete',
            description: 'Complete a task with handoff summary and metadata.',
            parameters: {
                taskId: { type: 'string', required: true },
                summary: { type: 'string', required: true, description: 'Human-readable completion summary' },
                // metadata 用官方 object schema（2026-09-21：{type:'json'} 不施加约束，模型双重编码字符串静默
                // 穿透到 delivery 闸才爆出误导性 "delivery required"——open object = 必须对象、键值任意，字符串
                // 由运行时 ToolArgsError "must be an object" 单轮拦截。additionalProperties 必填（DSL 硬规则）。
                metadata: { type: 'object', additionalProperties: true, description: 'Machine-readable handoff: changed_files/verification/kb_url... W3/kb may add report = { requirement, status, branch, tasks: [{ ref, text, done }], acceptance, verification, leftovers?, todos? } (delivery-report fields; tasks mirrors the OpenSpec plan checklist openspec/changes/<id>/tasks.md verbatim, done = checked; ref = the dsh-task marker ref — REQUIRED on checklist-contract v1 chains, optional/legacy-compatible otherwise). D(execute) on checklist-v1 chains also requires metadata.worktree_dir as a non-empty absolute execution-worktree path inside this object; a path in task body is not used. Pass the object itself — never a JSON-encoded string.' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                // 运行时诚实检查（纵深）：schema 已强制 object，此处拦截直调/回归路径——绝不静默强转字符串
                const meta = args.metadata;
                if (meta !== undefined && (typeof meta !== 'object' || Array.isArray(meta))) {
                    throw new Error(`metadata must be a JSON object (got ${Array.isArray(meta) ? 'array' : typeof meta}) — pass the object itself, never a JSON-encoded string`);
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
            description: 'List tasks filtered by assignee/status.',
            parameters: {
                assignee: { type: 'string', enum: ['v', 'p', 'w', 'd', 'pt', 'dt'] },
                status: { type: 'string' },
            },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('view', caller);
                const list = await service.listTasks(args);
                return list;
            },
        }),
        defineTool({
            name: 'kanban_unblock',
            description: 'Unblock a task (human only; audited reason required).',
            parameters: { taskId: { type: 'string', required: true }, reason: { type: 'string', required: true } },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                const task = await service.unblockTask(args.taskId, args.reason, caller.actor);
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
