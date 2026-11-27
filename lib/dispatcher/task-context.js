import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { resolveChainChecklistContract } from '../domain/openspec-checklist.js';
import { describeRoleDelivery, PT_NESTED_REVIEW_PAGE_SCHEMA, PT_REVIEW_ARTIFACT_LOCATIONS, } from '../domain/role-contract.js';
import { isAbsolute } from 'node:path';
import { isSafeBranchName, resolveDiffBase } from '../domain/gate-policy.js';
import { isV2W3Task } from '../domain/review-target.js';
import { semanticParentDeps } from '../domain/task-parents.js';
import { slimParentMetadata } from './context-dedup.js';
import { formatTddPlanCompact, formatTddPlanFull, formatTddPlanSummary } from '../domain/tdd-plan.js';
import { executionContractModeOf } from '../domain/execution-contract-version.js';
import { legacyDErrorRouting, legacyDInstructions, legacyRoleInstructions } from './legacy-role-instructions.js';
import { resolveRoleContractView, resolveW3StopContractView } from './contract-view.js';
import { describeDeliveryMount, renderRoleContract } from './contract-context.js';
import { resolveApprovedTargetBranch } from './target-repo.js';
import { requiredDeliveryKeys } from '../domain/delivery-contract.js';
import { hasDeliveryEvidence, hasTddDeclaration } from '../domain/delivery-evidence.js';
import { parseChainReport } from '../domain/im-message.js';
/** 链规格卡上冻结的 TDD 计划；无卡/旧链 → null（不投影）。 */
function tddPlanOf(state, task) {
    const chain = state.chains.get(task.chainId);
    const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    return card?.tddPlan ?? null;
}
/** D 交接里的 tdd 运行证据（red/green）；W3 摘要据此补 RED/GREEN，缺失则只给 runner。 */
function tddRuntimeOf(state, task) {
    const isD = (candidate) => Boolean(candidate && candidate.chainId === task.chainId && candidate.assignee === 'd' && candidate.mode === 'execute');
    const parents = task.parents.map(id => state.tasks.get(id)).filter(isD);
    const candidates = parents.length
        ? parents
        : [...state.tasks.values()].filter(candidate => isD(candidate)).reverse();
    for (const candidate of candidates) {
        const tdd = state.handoffs.get(candidate.id)?.metadata['tdd'];
        if (typeof tdd === 'object' && tdd !== null)
            return tdd;
    }
    return undefined;
}
/** 计划投影按角色分档：D 收到冻结范围与闸执行规则 / P·PT·DT 收到完整计划 / W3 仅摘要；旧链空投影。 */
function tddPlanSection(state, task) {
    const plan = tddPlanOf(state, task);
    if (!plan)
        return null;
    if (task.assignee === 'w') {
        return task.mode === 'kb' && checklistStageOf(task, state) === 'w3'
            ? formatTddPlanSummary(plan, tddRuntimeOf(state, task)) : null;
    }
    if (task.assignee === 'd' && task.mode === 'execute')
        return formatTddPlanCompact(plan);
    const full = formatTddPlanFull(plan);
    if (task.assignee === 'dt')
        return `${full}\n- capabilities.ocr.mode=${task.capabilities?.ocr?.mode ?? 'managed'}`;
    return full;
}
/** OpenSpec checklist contract 注入节（v1 链 → D/DT/W3）：唯一来源 = 同链最新已完成 P/openspec
 *  handoff 的 metadata.checklist_contract。任务清单按 tasksPath 读取，不投影 ref 列表。
 *  legacy 链只注入兼容提示，不伪造清单。 */
function checklistContractSection(state, chainId, stage, linkedRework = false, continuation = false, safeRework = false) {
    const chain = state.chains.get(chainId);
    if (!chain || chain.checklistContractVersion !== 1) {
        return '## OpenSpec checklist contract\n- 本链为 legacy 链（无 checklist 合同）：生命周期闸只留兼容留痕、不阻断；不得代勾任何 tasks.md。';
    }
    const resolved = resolveChainChecklistContract(state, chainId);
    if (resolved.kind === 'invalid') {
        return '## OpenSpec checklist contract\n- 合同解析失败（fail-closed：complete 会被生命周期闸拒绝）：' + resolved.errors.join('; ');
    }
    if (resolved.kind === 'legacy') {
        return '## OpenSpec checklist contract\n- 本链尚无已完成 P 交付，暂无合同可注入（闸按 legacy 兼容处理）。';
    }
    const c = resolved.contract;
    const duty = stage === 'd' && linkedRework
        ? (safeRework
            ? '- 返工纪律：先只读核对工作树中的 change 目录并保留现有文件；只按本轮未解决 issue refs 定点修复，以新的 commit_hash + changed_files 交付真实修复；已勾选项保持 [x]，禁止重置或伪造翻转。'
            : '- 返工纪律：只按本轮未解决 issue refs 定点修复，以新的 commit_hash + changed_files 交付真实修复；已勾选项保持 [x]，禁止重置或伪造翻转。')
        : stage === 'd' && continuation
            ? '- 续跑纪律：先只读核对工作树中的 change 目录和 tasks.md，保留现有文件与勾选状态；不得重复复制或覆盖，按实际证据继续未完成项。'
            : stage === 'd'
                ? (safeRework
                    ? '- 纪律：先只读检查 feature worktree 中 change 目录；仅确认目标缺失时复制 artifactsPath 到同相对路径，目标已存在则保留并核验；逐项实施并在验证通过后勾选，禁止改任务文本与 dsh-task marker。'
                    : '- 纪律：开工先把 change 目录（artifactsPath）整体复制到 feature worktree 同相对路径；逐项实施并在验证通过后勾选，禁止改任务文本与 dsh-task marker。')
                : stage === 'dt'
                    ? '- 纪律：只读核对 worktree 中 tasks.md 勾选态，逐项核对任务/实现/测试一致性；返工复审必须对关联 issue refs 给 resolved=true 才能 pass；只读不得代勾。'
                    : '- 纪律：读取 worktree 中 tasks.md 真实勾选态；只读不得代勾。';
    return [
        '## OpenSpec checklist contract',
        `- artifactsPath: ${c.artifactsPath}`,
        `- tasksPath: ${c.tasksPath}（P 主工作目录源路径；执行副本 = feature worktree 同相对路径）`,
        duty,
    ].join('\n');
}
/** D 首卡「子代理驱动」要求；任务项数不再由合同投影，统一按任务包判定。返工卡不走本段。 */
function subagentDrivenSection() {
    return [
        '- 子代理驱动：开工先做任务包判定：独立可交付、边界清晰的实现单元为 1 包。包数 ≥2，或无法判定为 1 包 → 必须用 subagent/subagent_fork 驱动，一包一子代理，串行执行（一包实现+自检通过再起下一包）；子代理提交必须落在你的 feature 分支。仅单一实现包（单文件/单模块且无独立可交付边界）可亲自实现，并在 complete 摘要写明理由。',
        '- 委派深度上限 1 层：子代理不得再派子代理（禁止孙子代理）。',
        '- 纯文档/配置变更（tdd.skipped 类）可自行判定豁免本要求，须在 complete 摘要说明。',
    ].join('\n');
}
/**
 * legacy 路径的**任务事实段**（首卡与原卡续跑共用）。
 *
 * 2026-10-29 审计 B 实测（真实持久会话原文）：
 *   - `ch_1_mvsbv33x` 的 t_7 续跑（会话 seq 92 / 139）与 t_1 续跑（seq 773）
 *     **全部缺失** `## Body`（TARGET_REPO / TARGET_BRANCH 等任务事实）、`## Environment`
 *     （父卡 branch / worktree_dir 预载）与 D 的「执行者职责」段；
 *   - 后果：续跑的 D 看不到目标仓库与目标分支正文，只能靠穷举 7 条权威源自行得出
 *     「target_branch 未解析」的同一结论，整卡预算消耗在逆向查找上。
 *
 * 这三段是**任务事实**（不是场景差异），首卡与续跑必须一致；
 * 续跑只额外增加「本次恢复」。因此由同一组函数产出，避免两处各维护一套规则（同一事实一个源）。
 */
function legacyEnvironmentSection(task, state) {
    if (!((task.assignee === 'w' && task.mode === 'kb') || task.assignee === 'd'))
        return [];
    const environment = task.parents.flatMap(id => {
        const metadata = state.handoffs.get(id)?.metadata ?? {};
        const keys = task.assignee === 'd'
            ? ['page_path', 'kb_url', 'branch', 'worktree_dir']
            : ['page_path', 'branch', 'worktree_dir'];
        return keys.flatMap(key => typeof metadata[key] === 'string' ? [`${key}=${metadata[key]}`] : []);
    });
    return environment.length ? ['## Environment\n' + environment.join('\n')] : [];
}
/** D(execute) 的「执行者职责」段（首卡与续跑共用；返工卡用定点修复变体）。 */
function legacyExecutorDutySection(task, state) {
    if (!(task.assignee === 'd' && task.mode === 'execute'))
        return [];
    const checklistRequired = state.chains.get(task.chainId)?.checklistContractVersion === 1;
    const completionFields = checklistRequired
        ? '接收端必带 changed_files、commit_hash 或 push、tdd，以及 metadata.worktree_dir（当前执行 worktree 的非空绝对路径；task body 路径不算）；下游建议填写 metadata.branch（当前执行 worktree 实际检出的 feature 分支）、verification 与 pre_existing_failures，缺失不会拒绝 legacy complete'
        : '接收端必带 changed_files、commit_hash 或 push、tdd（本链非 checklist-v1，worktree_dir 不受校验）；下游建议填写 metadata.branch（当前执行 worktree 实际检出的 feature 分支）、verification 与 pre_existing_failures，缺失不会拒绝 legacy complete';
    if (task.reworkOfTaskId) {
        return [`## 执行者职责\n按本轮 issues/refs 定点修复；保留 TDD、测试、构建、feature 分支提交和交付义务。complete 时只有 gates.enabled=true 且目标仓库绑定、command/source、test_files、分支等前置门均通过后，闸才会以规范路径执行 tdd.command；关闭开关时 gateHook 静默跳过且不产事件，legacy 缺 command/source 或其他前置问题也可能跳过或打回。闸结果不能替代你自己的测试证据；complete 本身不证明命令运行。只有 system task/gate-passed 证明闸已执行并接受 D 声明命令；task/gate-skipped 或无事件为 unverified；task/gate-failed 可能是执行前置门或命令失败。仓库身份核验不是沙箱，执行策略仍为 danger-full-access，可访问宿主其他文件与进程。裁决按结构性事实：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类；ShellExecutor 缺失/调用被拒也归环境类留痕、不计账；任何非零退出码（包括 126/127、command not found）均打回；退出码为 0 但明确失败标记也打回。输出文字不能把非零退出码改判环境类。闸只跑该命令，不额外跑 build。complete metadata：${completionFields}（tdd 代码必须 runner/command/source/test_files/test_first；仅文档配置可 skipped.reason）。`];
    }
    const sections = [`## 执行者职责\n你是链路唯一执行者（不是只读对齐/校验）：在目标仓库（见 Body 的 TARGET_REPO）内 git worktree/branch → 按规格卡 solution/testing 改代码/README → git commit → git push → 自检（跑测试/构建）。本会话为 danger-full-access，可访问宿主文件与进程；闸只核验 worktree 与 TARGET_REPO 同属一个 Git 仓库并使用规范路径，这不是沙箱。不要做只读对齐/校验交差。complete 时只有 gates.enabled=true 且目标仓库绑定、command/source、test_files、分支等前置门均通过后，闸才会执行 tdd.command；关闭开关时 gateHook 静默跳过且不产事件，legacy 缺 command/source 或其他前置问题也可能跳过或打回。闸结果不能替代你自己的测试证据；complete 本身不证明命令运行。只有 system task/gate-passed 证明闸已执行并接受 D 声明命令；task/gate-skipped 或无事件为 unverified；task/gate-failed 可能是执行前置门或命令失败。裁决按结构性事实：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类；ShellExecutor 缺失/调用被拒也归环境类留痕、不计账；任何非零退出码（包括 126/127、command not found）均打回；退出码为 0 但明确失败标记也打回。输出文字不能把非零退出码改判环境类。闸只跑该命令，不额外跑 build/打包。因此 command 必须是 argv 形式的单条命令、source 必须指向项目里真有这条命令的文件。调用 kanban_complete 时 metadata：${completionFields}。v1 链仅在 changed_files 全为文档/配置路径（可含 tasks.md）时可声明 tdd.skipped；包含代码路径必须提供 TDD 证据。`];
    const subagentDriven = subagentDrivenSection();
    if (subagentDriven)
        sections.push(subagentDriven);
    return sections;
}
/** Legacy P role guidance must use the same conditional checklist contract as the receiver. */
function legacyRoleSection(state, task, mode) {
    const text = legacyRoleInstructions(task, mode);
    if (task.assignee !== 'p')
        return text;
    const checklistRequired = state.chains.get(task.chainId)?.checklistContractVersion === 1;
    const receiverLine = checklistRequired
        ? '- 交接 metadata 带 artifacts_path 绝对路径、合法 pt_decision 与 v1 checklist_contract。needed=true/false 均写具体 reason；按实现包和实质风险判断，不以文档数量机械触发。'
        : '- 交接 metadata 带 artifacts_path 绝对路径、合法 pt_decision；本链非 checklist-v1，不要求 checklist_contract。needed=true/false 均写具体 reason；按实现包和实质风险判断，不以文档数量机械触发。';
    return text.replace(/^- 交接 metadata 带 artifacts_path.*$/m, receiverLine);
}
/** `## Body`（任务正文事实；D 卡剥离非阻断的 PT 建议）。首卡与续跑共用。 */
function legacyBodySection(task, state, resume = false) {
    if (!task.body)
        return [];
    // Resume replays only persisted task facts. Detached/synthetic task copies must not inject arbitrary body content.
    if (resume && state.tasks.get(task.id)?.body !== task.body)
        return [];
    return [`## Body
${task.assignee === 'd' ? stripNonblockingPtAdvice(task.body) : task.body}`];
}
/** 任务事实三段（Environment / 执行者职责 / Body）——首卡与续跑共用的唯一产出点。 */
function legacyTaskFactsSections(task, state, resume = false) {
    return [
        ...legacyEnvironmentSection(task, state),
        ...legacyExecutorDutySection(task, state),
        ...legacyBodySection(task, state, resume),
    ];
}
/** PT 已通过后留档的非阻塞建议不属于 D 当前交付范围，避免随任务体重复注入。 */
function stripNonblockingPtAdvice(body) {
    if (!body.includes('PT pass 留档的非阻塞建议'))
        return body;
    const lines = body.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === '## 评审遗留建议');
    if (start < 0)
        return body;
    let openFence;
    for (let index = 0; index < start; index += 1) {
        const marker = lines[index].trim().match(/^(`{3,}|~{3,})/)?.[1];
        if (!marker)
            continue;
        if (!openFence)
            openFence = { line: index, character: marker[0], length: marker.length };
        else if (marker[0] === openFence.character && marker.length >= openFence.length)
            openFence = undefined;
    }
    if (openFence) {
        const closing = lines.findIndex((line, index) => {
            const marker = line.trim().match(/^(`{3,}|~{3,})\s*$/)?.[1];
            return index > start && marker?.[0] === openFence.character && marker.length >= openFence.length;
        });
        if (closing < 0 || !lines.slice(openFence.line, closing + 1).join('\n').includes('PT pass 留档的非阻塞建议'))
            return body;
        return [...lines.slice(0, openFence.line), ...lines.slice(closing + 1)].join('\n').trim();
    }
    const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line.trim()));
    return [...lines.slice(0, start), ...(end < 0 ? [] : lines.slice(end))].join('\n').trim();
}
function checklistStageOf(task, state) {
    if (task.assignee === 'd' && task.mode === 'execute')
        return 'd';
    if (task.assignee === 'dt')
        return 'dt';
    return task.assignee === 'w' && task.mode === 'kb'
        && semanticParentDeps(state.tasks.values(), task.chainId, 'w', 'kb').some(x => x.assignee === 'd') ? 'w3' : null;
}
function legacyDescriptorRole(task, state) {
    if (task.assignee === 'p' || task.assignee === 'pt' || task.assignee === 'd' || task.assignee === 'dt' || task.assignee === 'v') {
        return task.assignee;
    }
    if (task.assignee === 'w' && task.mode === 'kb') {
        const parentTasks = task.parents.map(parentId => state.tasks.get(parentId)).filter((parent) => parent !== undefined);
        const hasPlanParent = parentTasks.some(parent => parent.assignee === 'p' && parent.mode === 'openspec');
        const hasDeliveryParent = parentTasks.some(parent => parent.assignee === 'd' && parent.mode === 'execute');
        // Match the role toolset consumer: a D parent is W3; other durable input is W2.
        if (hasDeliveryParent)
            return 'w3';
        return 'w2';
    }
    return null;
}
function legacyReceiverFacts(state, task) {
    const role = legacyDescriptorRole(task, state);
    const chain = state.chains.get(task.chainId);
    if (!chain)
        throw new Error(`missing chain binding for task ${task.id}`);
    if (!role) {
        return {
            role: null, receiverKeys: [], downstreamKeys: [], schema: null, mount: null, example: null, guidance: [],
            fallbackReason: 'current task role/mode has no legacy receiver delivery contract',
        };
    }
    const pRequired = requiredDeliveryKeys('p', 'openspec');
    const ptArtifact = PT_REVIEW_ARTIFACT_LOCATIONS
        .filter(location => location.legacySchema)
        .map(location => location.completeKey)
        .join('|');
    const dReceiverKeys = ['changed_files', 'commit_hash|push', 'tdd', ...(chain.checklistContractVersion === 1 ? ['worktree_dir'] : [])];
    const dDownstreamKeys = ['branch', 'verification', 'pre_existing_failures'];
    const wRequired = requiredDeliveryKeys('w', 'kb');
    const reportKeys = Object.keys(parseChainReport({
        requirement: 'x', status: 'x', branch: 'x', acceptance: 'x', verification: 'x', leftovers: [], todos: [],
    }) ?? {});
    let descriptorProperties = {};
    let descriptorFallbackReason = null;
    try {
        descriptorProperties = describeRoleDelivery(role, { phase: role, items: [], featurePushRequired: false }).schema.properties ?? {};
    }
    catch (error) {
        descriptorFallbackReason = error instanceof Error ? error.message : String(error);
    }
    const pDecisionLegacy = {
        anyOf: [
            { type: 'object', properties: { needed: { const: false }, reason: { type: 'string', minLength: 1 } }, required: ['needed'] },
            { type: 'object', properties: { needed: { const: true }, reason: { type: 'string', minLength: 1 } }, required: ['needed', 'reason'] },
        ],
    };
    const checklistContractLegacy = {
        type: 'object',
        properties: {
            checklistContractVersion: { const: 1 },
            artifactsPath: { type: 'string', minLength: 1 },
            tasksPath: { type: 'string', minLength: 1 },
        },
        required: ['checklistContractVersion', 'artifactsPath', 'tasksPath'],
    };
    const tddLegacy = {
        anyOf: [
            { type: 'object', properties: { test_files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }, test_first: { type: 'boolean' } }, required: ['test_files'] },
            { type: 'object', properties: { skipped: { type: 'object', properties: { reason: { type: 'string', minLength: 1 } }, required: ['reason'] } }, required: ['skipped'] },
        ],
    };
    const reviewEvidenceLegacy = {
        type: 'object',
        properties: {
            verdict: { enum: ['pass', 'fail'] },
            issues: { type: 'array', items: { type: 'object' } },
            reviewPage: PT_NESTED_REVIEW_PAGE_SCHEMA,
        },
        required: ['verdict', 'issues'],
    };
    const properties = {
        ...descriptorProperties,
        artifacts_path: { type: 'string', minLength: 1 },
        checklist_contract: checklistContractLegacy,
        pt_decision: pDecisionLegacy,
        review_evidence: reviewEvidenceLegacy,
        reviewPage: PT_REVIEW_ARTIFACT_LOCATIONS.find(location => location.completeKey === 'reviewPage').valueSchema,
        changed_files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        commit_hash: { type: 'string', minLength: 1 },
        push: { anyOf: [{ const: true }, { type: 'string', minLength: 1 }] },
        worktree_dir: { type: 'string', minLength: 1 },
        tdd: tddLegacy,
        branch: { type: 'string', minLength: 1 },
        verification: { type: 'object' },
        pre_existing_failures: { type: 'array' },
        kb_url: { type: 'string' },
        page_path: { type: 'string', minLength: 1 },
    };
    const schemaForP = () => {
        const required = [...pRequired, ...(chain.checklistContractVersion === 1 ? ['checklist_contract'] : [])];
        return { type: 'object', properties: Object.fromEntries(required.map(key => [key, properties[key]])), required };
    };
    const schemaForPt = () => {
        const reviewPageVariant = {
            ...reviewEvidenceLegacy,
            required: ['verdict', 'issues', 'reviewPage'],
        };
        const artifactsPath = PT_REVIEW_ARTIFACT_LOCATIONS.find(location => location.completeKey === 'artifacts_path');
        const topLevelAlias = PT_REVIEW_ARTIFACT_LOCATIONS.find(location => location.completeKey === 'reviewPage');
        return {
            type: 'object',
            properties: {
                review_evidence: reviewEvidenceLegacy,
                artifacts_path: properties['artifacts_path'],
                reviewPage: properties['reviewPage'],
            },
            anyOf: [
                { type: 'object', properties: { review_evidence: reviewEvidenceLegacy, artifacts_path: properties['artifacts_path'] }, required: ['review_evidence', artifactsPath.completeKey] },
                { type: 'object', properties: { review_evidence: reviewPageVariant }, required: ['review_evidence'] },
                { type: 'object', properties: { review_evidence: reviewEvidenceLegacy, reviewPage: properties['reviewPage'] }, required: ['review_evidence', topLevelAlias.completeKey] },
            ],
        };
    };
    const schemaForD = () => ({
        type: 'object',
        properties: Object.fromEntries([...dReceiverKeys, ...dDownstreamKeys]
            .filter(key => key !== 'commit_hash|push')
            .map(key => [key, properties[key]])),
        required: dReceiverKeys.filter(key => key !== 'commit_hash|push'),
        anyOf: [
            { type: 'object', properties: { changed_files: properties['changed_files'], commit_hash: properties['commit_hash'], tdd: properties['tdd'], ...(chain.checklistContractVersion === 1 ? { worktree_dir: properties['worktree_dir'] } : {}) }, required: chain.checklistContractVersion === 1 ? ['changed_files', 'commit_hash', 'tdd', 'worktree_dir'] : ['changed_files', 'commit_hash', 'tdd'] },
            { type: 'object', properties: { changed_files: properties['changed_files'], push: properties['push'], tdd: properties['tdd'], ...(chain.checklistContractVersion === 1 ? { worktree_dir: properties['worktree_dir'] } : {}) }, required: chain.checklistContractVersion === 1 ? ['changed_files', 'push', 'tdd', 'worktree_dir'] : ['changed_files', 'push', 'tdd'] },
        ],
    });
    const dtReviewVariant = (verdict) => ({
        type: 'object',
        properties: {
            verdict: { const: verdict },
            issues: { type: 'array', items: { type: 'object' } },
            test: { type: 'object', properties: { exit: verdict === 'pass' ? { const: 0 } : { type: 'number' }, runner: { const: String(tddRuntimeOf(state, task)?.['runner'] ?? 'vitest') } }, required: ['exit', 'runner'] },
            build: { type: 'object' },
            typecheck: { type: 'object' },
            lint: { type: 'object' },
            diff: { type: 'object' },
            git: { type: 'object' },
            openCodeReview: { type: 'object' },
            tdd: tddLegacy,
            tddUnavailableApproved: { const: true },
        },
        required: [
            'verdict', 'issues', 'test', 'lint', 'diff', 'git', 'openCodeReview', 'tdd',
            ...(tddPlanOf(state, task)?.mode === 'unavailable' ? ['tddUnavailableApproved'] : []),
        ],
        anyOf: [{ type: 'object', properties: { build: { type: 'object' } }, required: ['build'] }, { type: 'object', properties: { typecheck: { type: 'object' } }, required: ['typecheck'] }],
    });
    const schemaForDt = () => ({
        type: 'object',
        properties: { review_evidence: { anyOf: [dtReviewVariant('pass'), dtReviewVariant('fail')] } },
        required: ['review_evidence'],
    });
    const schemaForW = () => ({
        type: 'object',
        properties: {
            ...Object.fromEntries(wRequired.map(key => [key, properties[key]])),
            ...(role === 'w3' && properties['report'] ? { report: properties['report'] } : {}),
        },
        required: wRequired,
    });
    const schema = role === 'p' ? schemaForP()
        : role === 'pt' ? schemaForPt()
            : role === 'd' ? schemaForD()
                : role === 'dt' ? schemaForDt()
                    : schemaForW();
    const receiverKeys = role === 'p' ? schemaForP().required
        : role === 'pt' ? ['review_evidence', ptArtifact]
            : role === 'd' ? dReceiverKeys
                : role === 'dt' ? ['review_evidence']
                    : wRequired;
    const guidance = role === 'p'
        ? [`- legacy 接收端机械校验：${receiverKeys.join('、')}；pt_decision 必须含布尔 needed，needed=true 时含非空 reason。`]
        : role === 'pt'
            ? [`- legacy 接收端机械校验：review_evidence.verdict、review_evidence.issues 与 ${ptArtifact} 之一；target 等 v2 字段不受校验。verdict=fail 必须至少一条未解决的 critical/high issue。`,
                ...PT_REVIEW_ARTIFACT_LOCATIONS.filter(location => location.legacySchema).map(location => `- ${location.guidance}`)]
            : role === 'd'
                ? [chain.checklistContractVersion === 1
                        ? '- legacy 接收端机械校验：非空 changed_files、commit_hash|push 之一、tdd 声明，以及 checklist-v1 链的 worktree_dir(absolute execution path)。'
                        : '- legacy 接收端机械校验：非空 changed_files、commit_hash|push 之一、tdd 声明；本链非 checklist-v1，worktree_dir(absolute execution path) 不受校验。',
                    'legacy 下游消费但不强制：metadata.branch（消费点 task-context 的 DT 证据注入、merge-gate、kanban-service 合入请求，以及 v2 validateGitDelivery）是该 worktree 实际检出的 feature 分支；verification 与 pre_existing_failures（消费点 task-context 的 DT parent evidence 注入）分别记录自检事实与范围外既有失败。legacy complete 不因缺失而拒绝；缺少事实会使下游核验与收尾不完整。']
                : role === 'dt'
                    ? ['- legacy 接收端机械校验 review_evidence；DT 还校验 test、build|typecheck、lint、diff、git、openCodeReview、tdd，以及 test.runner 与 D 声明一致。']
                    : ['- legacy 接收端机械校验：kb_url、page_path（均为 handoff.metadata 顶层键）。',
                        ...(role === 'w3' ? [`- optional W3 report fields: ${reportKeys.join(',')}`] : [])];
    const example = role === 'p'
        ? { artifacts_path: '<absolute openspec change path>', pt_decision: { needed: false }, ...(chain.checklistContractVersion === 1 ? { checklist_contract: { checklistContractVersion: 1, artifactsPath: '<absolute openspec change path>', tasksPath: '<artifactsPath>/tasks.md' } } : {}) }
        : role === 'pt'
            ? { review_evidence: { verdict: 'pass', issues: [] }, artifacts_path: '<absolute inherited artifacts path>' }
            : role === 'd'
                ? { changed_files: ['<repo-relative path>'], commit_hash: '<commit>', branch: '<feature branch>', verification: { focused_tests: '<exit and result>' }, pre_existing_failures: [], tdd: { test_files: ['<test path>'], test_first: true }, ...(chain.checklistContractVersion === 1 ? { worktree_dir: '/repo/.worktrees/feature' } : {}) }
                : role === 'dt' ? { review_evidence: { verdict: 'pass', issues: [], test: { exit: 0, runner: String(tddRuntimeOf(state, task)?.['runner'] ?? 'vitest') }, build: { exit: 0 }, lint: { exit: 0 }, diff: { files: ['<repo-relative path>'] }, git: { branch: '<feature branch>' }, openCodeReview: { conclusion: 'pass' }, tdd: { test_files: ['<test path>'], test_first: true }, ...(tddPlanOf(state, task)?.mode === 'unavailable' ? { tddUnavailableApproved: true } : {}) } }
                    : { kb_url: '<KB url>', page_path: '<KB page path>' };
    const downstreamKeys = role === 'd' ? dDownstreamKeys : [];
    return { role, receiverKeys, downstreamKeys, schema, mount: 'metadata', guidance, example, fallbackReason: descriptorFallbackReason };
}
function legacyDeliverySection(state, task) {
    const facts = legacyReceiverFacts(state, task);
    const lines = [
        '## Delivery contract',
        `- complete metadata fields: ${facts.receiverKeys.join(', ') || 'summary'}`,
        ...(facts.downstreamKeys.length > 0
            ? [`- complete metadata downstream fields: ${facts.downstreamKeys.join(', ')}`]
            : []),
        ...facts.guidance,
    ];
    if (facts.mount)
        lines.push(describeDeliveryMount(facts.mount));
    if (facts.schema)
        lines.push(`- exact output schema: ${JSON.stringify(facts.schema)}`);
    if (facts.example)
        lines.push(`- shape example: ${JSON.stringify(facts.example)}`);
    if (facts.fallbackReason)
        lines.push(`- fallback reason: ${facts.fallbackReason}`, '- complete metadata 按既有 legacy 角色指令与接收端反馈提交；不得借用其它 phase 的 schema。');
    return lines.join('\n');
}
function completeKeys(state, task) {
    const facts = legacyReceiverFacts(state, task);
    return [...new Set([...facts.receiverKeys, ...facts.downstreamKeys])].join(',') || 'summary';
}
function executionContractMode(state, task) {
    const chain = state.chains.get(task.chainId);
    if (!chain)
        throw new Error(`missing chain binding for task ${task.id}`);
    return executionContractModeOf(chain.executionContractVersion);
}
function protocolHeader(state, task) {
    return `executionContractMode=${executionContractMode(state, task)}`;
}
function reviewTargetBranch(task, state) {
    const chain = state.chains.get(task.chainId);
    const spec = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
    const isSafe = (branch) => /^[A-Za-z0-9._/-]+$/.test(branch) && !branch.startsWith('-');
    // v2 链的评审基准与执行合同同源：已批准 policy 的 RepoBinding。规格卡字段是规划期值，
    // 不能让评审基准与实际合入目标分叉。
    const approved = resolveApprovedTargetBranch(state, task.chainId);
    if (approved && isSafe(approved)) {
        const source = chain?.executionContractVersion === 2
            ? 'approved policy RepoBinding.targetBranch'
            : 'approved SpecCard.targetBranch';
        return { branch: approved, source };
    }
    if (chain?.executionContractVersion !== 2 && spec?.status === 'approved' && typeof spec.targetBranch === 'string') {
        const branch = spec.targetBranch.trim();
        if (branch && isSafe(branch))
            return { branch, source: 'approved SpecCard.targetBranch' };
    }
    // v2 链不得回落 D 父卡 body：那是模型自报文本，不是批准事实。
    if (chain?.executionContractVersion === 2)
        return null;
    for (const parentId of task.parents) {
        const parent = state.tasks.get(parentId);
        if (!parent || parent.assignee !== 'd' || parent.mode !== 'execute')
            continue;
        const match = parent.body.match(/^[ \t]*TARGET_BRANCH=([A-Za-z0-9._/-]+)[ \t]*$/m);
        if (match && isSafe(match[1]))
            return { branch: match[1], source: `D parent task ${parent.id} TARGET_BRANCH` };
    }
    return null;
}
/** Describe existing execution fields without creating another completion contract. */
function dDeliverySourceSection(task, state) {
    const approved = resolveApprovedTargetBranch(state, task.chainId);
    const v2 = state.chains.get(task.chainId)?.executionContractVersion === 2;
    // Legacy execution accepts the current D card marker; v2 only accepts approved policy.
    const branch = v2 ? approved : resolveDiffBase(task.body, approved);
    const target = branch && isSafeBranchName(branch) ? {
        branch,
        source: approved ? v2 ? 'approved policy RepoBinding.targetBranch' : 'approved SpecCard.targetBranch'
            : `current D task ${task.id} TARGET_BRANCH (legacy fallback)`,
    } : null;
    const lines = [
        '## 交付字段来源（当前任务与返工关系）',
        '- metadata.worktree_dir = 本任务实际执行 worktree 的绝对路径；首次建立时由 D 创建并核对路径后回报。',
        '- metadata.branch = 该执行 worktree 实际检出的 feature 分支名（不是合入目标分支）。',
        '- 返工或续跑沿用本任务或关联返工源卡的执行身份；先核对仓库归属、实际路径与检出分支，不因恢复而另建 worktree。',
        '- 已有交接记录可用于核对本任务的执行身份；不得把无任务或返工关联的历史路径当作当前事实。',
    ];
    const visited = new Set();
    let source = task;
    while (source && source.chainId === task.chainId && source.assignee === 'd' && source.mode === 'execute'
        && !visited.has(source.id)) {
        visited.add(source.id);
        const metadata = state.handoffs.get(source.id)?.metadata;
        const worktree = metadata?.['worktree_dir'];
        const featureBranch = metadata?.['branch'];
        if (typeof worktree === 'string' && worktree.trim() === worktree && isAbsolute(worktree)
            && typeof featureBranch === 'string' && isSafeBranchName(featureBranch)) {
            lines.push(`- metadata.worktree_dir=${worktree}（source=D handoff ${source.id}；已有执行身份，沿用前核对磁盘）`, `- metadata.branch=${featureBranch}（source=D handoff ${source.id}；自报交接，不等于系统已验证 Git 状态）`);
            break;
        }
        source = source.reworkOfTaskId ? state.tasks.get(source.reworkOfTaskId) : undefined;
    }
    if (target) {
        lines.push(`- 合入目标分支 target_branch = ${target.branch}（source=${target.source}）。`, '  target_branch 是只读输入；交付 metadata.branch 回报 feature 分支，不另增目标分支输出字段。');
    }
    else {
        lines.push('- 合入目标分支 target_branch **未解析**：当前合同允许的来源没有可用目标分支。', '  不得猜测或用 feature 分支顶替；调用 kanban_block(reason 含 target-branch-unresolved)', '  请求补充分支绑定后由任务级恢复继续。');
    }
    return lines.join('\n');
}
function reviewEngineSection(configProvider, task, state) {
    const re = configProvider.getEffective().reviewEngine;
    const mode = re?.mode ?? 'delegate';
    const provider = re?.managed?.provider ?? '';
    const model = re?.managed?.model ?? '';
    const base = reviewTargetBranch(task, state);
    const v2 = state.chains.get(task.chainId)?.executionContractVersion === 2;
    return [
        '## DT diff base',
        base
            ? `- target_branch=${base.branch}（source=${base.source}）`
            : v2
                ? '- target_branch 未解析：已批准 policy 的 RepoBinding.targetBranch 不可用（v2 链不回落 SpecCard 字段或 D 父卡正文）。不得猜测或调用 ocr_review；调用 kanban_block(reason 含 target-branch-unresolved) 请求恢复已批准 policy 的分支绑定。'
                : '- target_branch 未解析：SpecCard 无已批准 targetBranch 且 D 父卡未提供确认值。不得猜测或调用 ocr_review；调用 kanban_block(reason 含 target-branch-unresolved) 请求补充分支。',
        '## 评审引擎（配置事实，唯一权威；禁止从历史交接推断）',
        `- reviewEngine.mode = ${mode}${provider && model ? `（managed: provider=${provider} model=${model}）` : ''}`,
        !base
            ? '- 基准分支缺失时禁止执行评审工具；先按 target-branch-unresolved 阻止并请求补充。'
            : mode === 'managed'
                ? `- 托管：优先调 ocr_review{sub:'managed', from:'${base.branch}', to:<metadata.branch>}；OCR 缺失或失败时按工具指引直接依据 git diff、源码与真实验证证据独立评审，记录 OCR 状态。`
                : `- 委托：优先 ocr_review{sub:'preview', from:'${base.branch}', to:<metadata.branch>} → ocr_review{sub:'rule'}；OCR 缺失或失败时直接依据 git diff、源码与真实验证证据独立评审，记录 OCR 状态。`,
        '- 测试验收范围以 SpecCard 冻结的 TddPlan 为准；成功的 D 闸会把实际执行的 runner/command/source 规范回 D handoff，review_evidence.test.runner 必须与该 canonical runner 一致（D 无 runner 声明时回落 vitest）。D 卡 complete 本身不证明闸已执行。下方 system gate summary 中，只有 task/gate-passed 证明系统已执行冻结 command（含按 tdd.test_files 展开的占位符）并接受结果；task/gate-skipped 或无事件为 unverified；task/gate-failed 可能是执行前置门失败或命令失败，不能单凭事件类型推断执行。系统闸判据：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类；ShellExecutor 缺失或调用被拒也归环境类；任何非零退出码（包括 126/127、command not found）都打回。summary 不含 event detail 或命令输出；不得从 D complete/handoff 推断命令已运行，不得重跑任意 D 命令或绕过 DT 只读 ToolGuard。仅使用 DT 允许的只读证据；无法独立核实命令范围或结果时如实说明缺证，并仍须独立评估验证范围与证据充分性。全量结果仅留痕不阻断，禁止以范围外基线失败否定任务相关验证。',
        '- 历史 handoff / 旧链交接里的「托管未配置 / 回落委托」等叙述属过期事实，不得当现状。',
    ].join('\n');
}
/** PT/DT 已有完整 Spec 与专用合同输入；只传下游决策需要的结构化 handoff 字段，不重放长 summary。 */
function parentMetadataForReview(assignee, metadata) {
    const keys = assignee === 'pt'
        ? ['artifacts_path', 'pt_decision', 'checklist_contract']
        : assignee === 'dt'
            ? ['artifacts_path', 'branch', 'worktree_dir', 'changed_files', 'commit_hash', 'push', 'tdd', 'verification', 'pre_existing_failures']
            : null;
    if (!keys)
        return slimParentMetadata(metadata);
    return Object.fromEntries(keys.filter(key => metadata[key] !== undefined).map(key => [key, metadata[key]]));
}
function dGateEventSummary(task, state) {
    const parents = task.parents
        .map(parentId => state.tasks.get(parentId))
        .filter((parent) => Boolean(parent && parent.chainId === task.chainId
        && parent.assignee === 'd' && parent.mode === 'execute'));
    const parentIds = new Set(parents.map(parent => parent.id));
    const gateKinds = new Set(['task/gate-passed', 'task/gate-failed', 'task/gate-skipped']);
    const events = state.events
        .filter(event => event.chainId === task.chainId && event.author === 'system'
        && event.taskId !== null && parentIds.has(event.taskId) && gateKinds.has(event.kind))
        .sort((left, right) => left.seq - right.seq);
    const latestByParent = new Map();
    for (const event of events)
        latestByParent.set(event.taskId, event);
    const lines = ['## D gate event summary (read-only)'];
    if (parents.length === 0) {
        lines.push('- unverified (no direct D(execute) parent in this chain)');
    }
    else {
        for (const parent of parents) {
            const latest = latestByParent.get(parent.id);
            if (!latest) {
                lines.push(`- unverified (no system gate event; D parent ${parent.id})`);
                continue;
            }
            const status = latest.kind === 'task/gate-passed'
                ? 'verified'
                : latest.kind === 'task/gate-failed'
                    ? 'failed; execution unverified'
                    : 'unverified';
            lines.push(`- latest ${latest.kind} seq=${latest.seq} status=${status} (D parent ${parent.id})`);
        }
    }
    lines.push('- task/gate-passed means the system gate executed the D-declared command and accepted its result; task/gate-skipped or no event means unverified; task/gate-failed may be a preflight or command failure and does not by itself prove execution.', '- This summary omits event detail and command output. DT must review verification scope independently, remain read-only, and never rerun arbitrary D commands or bypass its ToolGuard.');
    return lines.join('\n');
}
function resumeDelta(task, state, configProvider) {
    const lastClaim = state.events.filter(e => e.taskId === task.id && e.kind === 'task/claimed').at(-1)?.seq ?? 0;
    const decisions = state.events.filter(e => e.taskId === task.id && e.seq > lastClaim
        && (e.kind === 'task/unblocked' || (e.kind === 'task/commented' && (e.author === 'human' || e.author === 'system'))));
    const allTaskEvents = state.events.filter(e => e.taskId === task.id);
    const lastBlock = allTaskEvents.filter(e => e.kind === 'task/blocked').at(-1) ?? null;
    const lastUnblock = allTaskEvents.filter(e => e.kind === 'task/unblocked').at(-1) ?? null;
    const blockCount = allTaskEvents.filter(e => e.kind === 'task/blocked').length;
    const unblockCount = allTaskEvents.filter(e => e.kind === 'task/unblocked').length;
    const diagnosis = lastBlock?.payload['diagnosis'];
    const failedChecks = diagnosis && typeof diagnosis === 'object' && !Array.isArray(diagnosis)
        && Array.isArray(diagnosis['failedChecks'])
        ? diagnosis['failedChecks'].map(String) : [];
    const category = typeof lastBlock?.payload['category'] === 'string' ? String(lastBlock.payload['category']) : 'unknown';
    const owner = typeof lastBlock?.payload['owner'] === 'string' ? String(lastBlock.payload['owner']) : 'unknown';
    const disposition = typeof lastUnblock?.payload['disposition'] === 'string' ? String(lastUnblock.payload['disposition']) : 'unknown';
    const parts = [
        `# Task ${task.id}: ${task.title}`, protocolHeader(state, task), '## Resume delta',
        `## Prior attempts: ${task.attempts} (resume session)`,
        ...(lastBlock ? [
            '## 上次阻塞诊断',
            `- 分类：${category}`,
            `- 责任方：${owner}`,
            `- blocked：${blockCount} 次；已解除：${unblockCount} 次`,
            `- 阻塞原因：${String(lastBlock.payload['reason'] ?? '')}`,
            ...(failedChecks.length > 0 ? ['- 失败项：', ...failedChecks.map((check, i) => `  ${i + 1}. ${check}`)] : []),
        ] : []),
        '## Decisions',
        ...decisions.map(e => `${e.author}: ${e.kind === 'task/commented' ? String(e.payload['body'] ?? '').slice(0, 200) : String(e.payload['reason'] ?? '')}`),
        ...(lastUnblock ? [
            '## 人工处置',
            `- 处置类型：${disposition}`,
            `- 说明：${String(lastUnblock.payload['reason'] ?? '').slice(0, 200)}`,
            `- 你要做的：${disposition === 'continue' ? '仅修正上面列出的失败项，不要重跑已通过的部分。'
                : disposition === 'external-fixed' ? '外部条件已由人工修复；重新验证对应条件后继续，不得把备注当作验收证据。'
                    : disposition === 'redirect' ? '按人工说明调整方向；如触及已批准范围或验收，先走正式修订，不得仅凭本条备注改合同。'
                        : '先核对当前阻塞原因与权威合同；证据不足以继续时如实调用 kanban_block。'}`,
        ] : []),
        '## Next step', `继续未完成修复，遵守角色合同与 TDD；按验证证据调用 kanban_complete 或 kanban_block。complete metadata: ${completeKeys(state, task)}`,
    ];
    parts.push(legacyDeliverySection(state, task));
    parts.push(legacyRoleSection(state, task, configProvider.mode));
    // 原卡续跑必须保留任务事实与执行者职责（2026-10-29 审计 B 实测：真实链 t_7 续跑 seq 92/139
    // 与 t_1 续跑 seq 773 全部缺 ## Body / ## Environment / 执行者职责 —— 续跑因此看不到
    // TARGET_REPO / TARGET_BRANCH / 父卡 branch 与 worktree_dir，只能靠穷举权威源自行得出结论）。
    // 首卡与续跑共用同一组投影函数，避免两处各维护一套规则（同一事实一个源）。
    parts.push(...legacyTaskFactsSections(task, state, true));
    if (task.assignee === 'd' && task.mode === 'execute') {
        parts.push(legacyDInstructions(tddPlanOf(state, task)));
        parts.push(dDeliverySourceSection(task, state));
    }
    if (task.assignee === 'dt') {
        parts.push(reviewEngineSection(configProvider, task, state));
        parts.push(dGateEventSummary(task, state));
    }
    const tddPlan = tddPlanSection(state, task);
    if (tddPlan)
        parts.push(tddPlan);
    const lastFailure = state.events.filter(e => e.taskId === task.id && (e.kind === 'task/failed' || e.kind === 'task/blocked')).at(-1);
    if (lastFailure)
        parts.push('last failure: ' + String(lastFailure.payload['reason'] ?? ''));
    const stage = checklistStageOf(task, state);
    if (stage) {
        const resolved = resolveChainChecklistContract(state, task.chainId);
        const copy = resolved.kind === 'v1'
            ? ['## OpenSpec checklist contract', `artifactsPath=${resolved.contract.artifactsPath}`, `tasksPath=${resolved.contract.tasksPath}`,
                `complete metadata: ${completeKeys(state, task)}`,
                stage === 'd'
                    ? task.reworkReviewTaskId
                        ? '返工按本轮未解决 issue refs 定点修复并绑定新 commit_hash；已勾选项保持 [x]，禁止伪造翻转。'
                        : '逐项验证后勾选；保留任务文本与 marker；复制 change 到 feature worktree。'
                    : '只读核对 tasks.md 勾选态，不得代勾。'].join('\n')
            : checklistContractSection(state, task.chainId, stage);
        parts.push(copy);
    }
    return parts.join('\n\n');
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
/** 组装派发上下文（原 AgentRunner 私有方法拆模块函数）：方法体与全部技术注释逐字随迁，
 *  唯一差异 this.configProvider → configProvider 显式传参。 */
export function buildContext(configProvider, task, state, resume) {
    const executionMode = executionContractMode(state, task);
    if (executionMode === 'v2') {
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
        const checklistRole = resolved.view.role;
        const checklistStage = checklistRole === 'd' || checklistRole === 'dt' || checklistRole === 'w3' ? checklistRole : null;
        const checklist = checklistStage && state.chains.get(task.chainId)?.checklistContractVersion === 1
            ? (() => {
                const current = resolveChainChecklistContract(state, task.chainId);
                return current.kind === 'v1'
                    ? checklistContractSection(state, task.chainId, checklistStage, Boolean(task.reworkReviewTaskId), resume || resolved.view.scenario === 'resume', true)
                        + '\n- 来源=生命周期闸解析的最新已完成 P 交付；与当前 plan 的绑定尚未核实，不得自行认定二者一致。'
                    : '## OpenSpec checklist contract\n- checklist contract=unknown; 无法从已完成 P 交付解析当前合同；不得猜测路径或绕过完成闸门。'
                        + (current.kind === 'invalid' ? ' 原因：' + current.errors.join('; ') : '');
            })()
            : null;
        const sections = [contract, ...(checklist ? [checklist] : [])];
        if (!anchorRequired || !anchor)
            return sections.join('\n\n');
        return [...sections, [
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
    if (resume)
        return resumeDelta(task, state, configProvider);
    const parts = [`# Task ${task.id}: ${task.title}`, protocolHeader(state, task), `assignee=${task.assignee} mode=${task.mode}`];
    parts.push(legacyDeliverySection(state, task));
    parts.push(legacyRoleSection(state, task, configProvider.mode));
    if (task.assignee === 'd')
        parts.push(legacyDErrorRouting());
    parts.push(...legacyEnvironmentSection(task, state));
    // 权限提示仅对受限角色显示（v 无写、d/execute 全权、p/w 全权但受工具级写护栏约束——写边界不靠 prompt 软约束）
    if (task.assignee !== 'v' && !(task.assignee === 'd' && task.mode === 'execute') && task.assignee !== 'p' && task.assignee !== 'w') {
        parts.push('权限提示：你的权限范围固定在会话工作区（workspace-write），越权操作（如 sandbox_permissions 升级写工作区外）会被自动拒绝且不可重试。遇到拒绝不要重试被拒操作，改用工作区内可行方式记录结果，然后调用 kanban_complete。');
    }
    // D(execute) = 唯一执行者（danger-full-access，无权限提示）——目标仓库内实际写代码 + git 提交推送
    if (task.assignee === 'd' && task.mode === 'execute') {
        parts.push(...legacyExecutorDutySection(task, state));
        parts.push(legacyDInstructions(tddPlanOf(state, task)));
        parts.push(dDeliverySourceSection(task, state));
    }
    parts.push(...legacyBodySection(task, state));
    const tddPlan = tddPlanSection(state, task);
    if (tddPlan)
        parts.push(tddPlan);
    if (task.assignee === 'dt') {
        parts.push(reviewEngineSection(configProvider, task, state));
        parts.push(dGateEventSummary(task, state));
    }
    // W local KB 模式：注入本地库根 + llm-wiki 用法 + 排序原则 + 交付约定（remote 模式不注入）。
    // 库内复制/移动补句：DIRECT cp/mv/mkdir 工具永远匹配不到 KB 目标（无 path/file_path
    // 实参）会被护栏拒绝——必须显式指引 W 用 write 工具做库内复制/移动。
    if (task.assignee === 'w' && configProvider.mode === 'local') {
        const kbRoot = ensureLocalKbRoot();
        parts.push('## 知识库（本地模式）', `- 本地库根：${kbRoot}（llm-wiki 原生结构；只读仓库源码，唯一可写区域为该库根）；库内复制/移动一律用 write 工具（cp/mv 会被护栏拒绝）`, '- 经 skill 工具加载 llm-wiki 完成查写（query/ingest/crystallize）；库未初始化时先按其 init 工作流初始化（幂等）', '- 检索排序原则：相关性优先 7 : 新鲜度 3', '- 交付：page_path = 库根下 wiki/** 相对路径（如 wiki/sources/ch_<chainId>/t_<taskId>.md）；kb_url = 空串', '- 本地模式不 ingest 外部 URL；wiki_search/wiki_read/wiki_write 不可用（未注册）');
    }
    // D/DT local 库根注入（审查修订）：d:execute local 文案称「库根见运行时上下文」，
    // 此处必须真的注入，否则 D 不知道去哪读计划；DT fs 写评审页同理。
    if ((task.assignee === 'd' || task.assignee === 'dt') && configProvider.mode === 'local') {
        parts.push('## 本地知识库（local KB mode）', `- 本地库根：${ensureLocalKbRoot()}`, task.assignee === 'd'
            ? task.reworkOfTaskId ? '- 本轮仅按返工清单读取修复所需资料；不得重跑源计划流程。' : '- 实施计划原文 = 父任务交接 page_path（库根下 wiki/** 相对路径）→ 直接 fs 读 <库根>/<page_path>；KB 经验召回经 skill 工具加载 llm-wiki（本地库）'
            : '- 评审页经 fs 写 <库根>/wiki/queries/ch_<chainId>/review/<name>.md（库根外一律只读）');
    }
    // 规格卡六段 + 附件注入（经 Chain.specCardId），角色 agent 的输入契约，原汁原味
    const chain = state.chains.get(task.chainId);
    const specCard = chain?.specCardId ? state.specCards.get(chain.specCardId) : null;
    if (specCard && task.assignee === 'd') {
        parts.push([
            '## Spec card reference',
            `id=${specCard.id} status=${specCard.status}${specCard.targetBranch ? ` targetBranch=${specCard.targetBranch}` : ''}`,
            `attachments=${specCard.attachments.map((a) => `${a.kind}:${a.ref}`).join(' | ') || '(none)'}`,
            task.reworkOfTaskId
                ? '- 返工增量只按本卡未解决 issue refs；不重读源卡、KB 项目页或完整 OpenSpec 文档。定位有具体信息缺口时才通过 spec_card_view 或对应文件引用展开。'
                : '- 首轮按任务体与 tasksPath 逐项实施；只在具体语义缺口时通过 spec_card_view 或计划章节引用展开。',
        ].join('\n'));
    }
    else if (specCard && task.assignee === 'w' && task.reworkOfTaskId) {
        parts.push(`## Spec attachments\n${specCard.attachments.map(a => `${a.kind}:${a.ref}`).join(' | ')}`);
    }
    else if (specCard && task.assignee === 'w' && task.mode === 'kb') {
        parts.push(`## Spec card (approved)\nproblem: ${specCard.sections.problem.split(/[。！？\n]/, 1)[0]}\nattachments: ${specCard.attachments.map(a => `${a.kind}:${a.ref}`).join(' | ')}`);
    }
    else if (specCard) {
        parts.push('## Spec card (approved)\n' +
            `problem: ${specCard.sections.problem}\n` +
            `solution: ${specCard.sections.solution}\n` +
            `user_stories: ${specCard.sections.user_stories.join(' | ')}\n` +
            `impl_decisions: ${specCard.sections.impl_decisions.join(' | ')}\n` +
            `testing: ${specCard.sections.testing}\n` +
            `out_of_scope: ${specCard.sections.out_of_scope}\n` +
            `attachments: ${specCard.attachments.map((a) => `${a.kind}:${a.ref}`).join(' | ')}`);
    }
    const parents = task.parents.map((pid) => ({ taskId: pid, handoff: state.handoffs.get(pid) })).filter((x) => x.handoff);
    if (parents.length > 0) {
        if (task.assignee === 'd') {
            parts.push('## Parent task references');
            for (const parent of parents)
                parts.push(`- taskId=${parent.taskId}`);
            parts.push('- page_path/kb_url 已從 handoff 預載到 Environment；只有缺少其他必需字段時才调用 kanban_show 读取完整 handoff。');
        }
        else if (task.assignee === 'pt' || task.assignee === 'dt') {
            parts.push('## Parent task evidence');
            for (const { taskId, handoff } of parents) {
                const metadata = parentMetadataForReview(task.assignee, (handoff.metadata ?? {}));
                parts.push(`- taskId=${taskId}`);
                if (Object.keys(metadata).length)
                    parts.push(`  metadata=${JSON.stringify(metadata)}`);
            }
        }
        else {
            parts.push('## Parent task results');
            for (const { handoff } of parents) {
                parts.push(`- summary: ${handoff.summary}`);
                parts.push(`- metadata: ${JSON.stringify(slimParentMetadata((handoff.metadata ?? {})))}`);
            }
        }
    }
    // OpenSpec checklist contract：仅 D/DT/W3 注入（W2/P/PT 不适用）；v1 合同直接取自同链最新
    // 已完成 P handoff，不走 slimParentMetadata 数组截断通道。
    const checklistStage = checklistStageOf(task, state);
    if (checklistStage)
        parts.push(checklistContractSection(state, task.chainId, checklistStage, Boolean(task.reworkReviewTaskId)));
    if (isV2W3Task(state, task)) {
        parts.push([
            '## W3 publication fail-closed',
            '- 仅使用当前正式 D 交付及其正式接受 DT 的 contract/review-recorded 来源；旧 review/passed、旧 handoff verdict 或 W3 自报通过均不能替代 accepted contract review source。',
            '- 发布需要 requestId 绑定 task、phase、sourceRefs 与完整内容 digest 的持久 checkpoint，以及可安全读取的 ReviewResult/source artifact；缺任一来源或端口时禁止 wiki_write/本地落页，保留 W3 卡为 blocked/uncertain。',
            '- W3 归档当前正式 D+DT 及有效 sourceRefs，不修改任何既有 W2 页面；W3 页面完成不表示已合入。',
        ].join('\n'));
    }
    // 阻塞 resume 场景：注入最近阻塞原因 + 阻塞后评论（[blocked-review]/主 agent 方向）
    const blocks = state.events.filter((e) => e.taskId === task.id && e.kind === 'task/blocked');
    const lastBlock = blocks.at(-1);
    if (lastBlock) {
        const sinceBlock = state.events
            .filter((e) => e.taskId === task.id && e.kind === 'task/commented' && e.at >= lastBlock.at && (e.author === 'human' || e.author === 'system'))
            .slice(-5);
        parts.push('## Review guidance (blocked task resume)');
        parts.push('- last block reason: ' + String(lastBlock.payload['reason'] ?? ''));
        if (sinceBlock.length > 0) {
            parts.push('- guidance comments:');
            for (const c of sinceBlock) {
                parts.push(`  - ${c.author}: ${String(c.payload['body'] ?? '').slice(0, 200)}`);
            }
        }
        else {
            parts.push('- no guidance comments yet: coordinate the fix direction with the orchestrator/human, then call kanban_complete');
        }
    }
    // 返工场景（task.reworkOfTaskId 非空且 reviewStatus='pending'）：
    // 注入上一轮评审的对账状态 + 未修复项速览。完整修复清单由返工卡 body「本轮修复清单」节承载
    //（单一信息源，2026-09-15 P0-3）——避免同一份 issues 在上下文里重复两遍。
    if (task.reworkOfTaskId && task.reviewStatus === 'pending') {
        // 2026-09-15 P0-1 修正：review/failed 的 targetTaskId 恒为 root（原卡），而 reworkOfTaskId 指向
        // 上一张返工卡 —— 必须沿 reworkOfTaskId 链回溯到 root 再匹配。旧实现第 2 张返工卡起永不命中，
        // 注入 "no review/failed evidence found"，P 盲修（ch_1_mu235xfz 不收敛的直接机制 L1）。
        let rootId = task.reworkOfTaskId;
        const seenIds = new Set([rootId]);
        for (;;) {
            const up = state.tasks.get(rootId);
            if (!up?.reworkOfTaskId || seenIds.has(up.reworkOfTaskId))
                break;
            rootId = up.reworkOfTaskId;
            seenIds.add(rootId);
        }
        const reviewFailed = [...state.events]
            .reverse()
            .find((e) => e.kind === 'review/failed' && e.payload['targetTaskId'] === rootId);
        parts.push('## Review guidance (rework task)');
        parts.push('- 上游任务: ' + task.reworkOfTaskId + (rootId !== task.reworkOfTaskId ? `（root: ${rootId}）` : ''));
        if (reviewFailed) {
            const evidence = reviewFailed.payload['evidence'];
            const issues = evidence?.issues ?? [];
            const unresolved = issues.filter((i) => i.resolved !== true);
            parts.push(`- 上一轮评审 ${issues.length} 条 issue：未修复 ${unresolved.length} 条、已修复 ${issues.length - unresolved.length} 条。`);
            parts.push('- 完整修复清单（含定位、问题原文与建议改法）见任务体「本轮修复清单」节：逐条处理未修复项，只做定点修复，禁止无关联全文重写与任务编号重排。');
            // PR1 注入去重：未修复项明细不在此重复（完整清单已在 body「本轮修复清单」节，P0-3 单一信息源）
        }
        else {
            parts.push('- 事件流未找到 review/failed 记录；请先核对任务体「本轮修复清单」节，再完成返工。');
        }
    }
    return parts.join('\n\n');
}
