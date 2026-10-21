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
                metadata: { type: 'object', additionalProperties: true, description: 'Machine-readable handoff: changed_files/verification/kb_url... W3/kb may add report = { requirement, status, branch, tasks: [{ ref, text, done }], acceptance, verification, leftovers?, todos? } (delivery-report fields; tasks mirrors the OpenSpec plan checklist openspec/changes/<id>/tasks.md verbatim, done = checked; ref = the dsh-task marker ref — REQUIRED on checklist-contract v1 chains, optional/legacy-compatible otherwise). D(execute) on checklist-v1 chains also requires metadata.worktree_dir as a non-empty absolute execution-worktree path inside this object; a path in task body is not used. Pass the object itself — never a JSON-encoded string. Optional metadata.delegation (D(execute) 派工留痕) must be an object with non-negative integer packages/subagents plus optional non-empty string reason, and no extra keys — once provided it is strictly validated (invalid values are rejected, not ignored). Optional metadata.tdd (D(execute) TDD 声明) may add runner (本轮实际使用的 runner id，自由命名如 go-unit/vitest), command (argv 形式单条命令，禁 shell 元字符), source (<worktree 内相对路径>#<锚>，命令必须出自该项目文件); test_files/test_first/skipped 形状不变，只有 test_files 无 command/source 的 legacy 声明照常通过。', properties: {
                        // L1 工具层：delegation 对象形态声明（宿主 dsh-tools 运行时递归校验对象类型/必填键/未声明键）。
                        // DSL 无 minimum/数值下界，非负校验只能落 L2（kanban-service.completeTask → validateDelegation）。
                        delegation: {
                            type: 'object', additionalProperties: false,
                            description: 'D(execute) 派工留痕（可选；提供即严格校验）：packages/subagents 为非负整数，reason 可选非空字符串；不接受额外键。',
                            properties: {
                                packages: { type: 'integer', required: true, description: '实现包数（≥0）' },
                                subagents: { type: 'integer', required: true, description: '实际派出的子代理数（≥0）' },
                                reason: { type: 'string', description: '可选：单包豁免或无法判定时的说明' },
                            },
                        },
                        // L1 工具层：D(execute) TDD 声明链路三键（runner/command/source），三键**全部可选**。
                        // additionalProperties 必须为 true：声明里还有 test_files/test_first/skipped/executed 等自由键
                        // （计划 §1.1），收紧会误拦合法声明；legacy 卡（只有 test_files）须照常通过 L1。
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
