import { describeRoleDelivery, roleKernelForContractRole, } from '../domain/role-contract.js';
import { heartbeatGuidanceSection } from './heartbeat-guidance.js';
/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export function describeDeliveryMount(mount) {
    return `- 交付对象挂载位置：handoff.${mount} 的**顶层键**（键名见下方 schema；不要放进 metadata.handoff 或其它嵌套层）`;
}
function unique(values) {
    return [...new Set(values.filter(value => typeof value === 'string' && value.trim().length > 0))];
}
function entryLines(entries, emptyLabel) {
    if (entries.length === 0)
        return [`- ${emptyLabel}`];
    return entries.map(entry => `- [${entry.status}; producer=${entry.producer}] ${entry.text} (id=${entry.id})`);
}
function issueLines(view) {
    const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
    const visibleIssues = view.issues.filter(issue => view.scenario !== 'resume' || currentIssueRefs.has(issue.ref));
    const missingCurrentIssueRefs = view.scenario === 'resume'
        ? [...currentIssueRefs].filter(reference => !visibleIssues.some(issue => issue.ref === reference))
        : [];
    if (visibleIssues.length === 0 && missingCurrentIssueRefs.length === 0) {
        return ['- no current issue details in this scenario'];
    }
    const lines = [];
    for (const issue of visibleIssues) {
        if (issue.status === 'resolved') {
            lines.push(`- resolved issue ref=${issue.ref}`);
        }
        else if (issue.status === 'unknown') {
            lines.push(`- issue ref=${issue.ref} status=unknown`);
        }
        else if (view.scenario === 'initial') {
            lines.push(`- open issue ref=${issue.ref} status=open`);
        }
        else {
            // A rework card has to name the defect, where it is, the criterion it
            // violates and the accepted fix suggestion.
            const headline = issue.title ? `${issue.title}: ` : '';
            const location = issue.location ? `; location=${issue.location}` : '';
            lines.push(`- open issue ref=${issue.ref}; ${headline}criterion=${issue.criterion ?? 'unknown'}${location}; ${issue.text ?? 'unknown'}`);
            if (issue.suggestion)
                lines.push(`- suggestion ref=${issue.ref}: ${issue.suggestion}`);
        }
    }
    for (const reference of missingCurrentIssueRefs) {
        lines.push(`- issue ref=${reference} status=unknown`);
    }
    return lines;
}
function effectiveReferenceLines(view) {
    const origins = new Map();
    const issueOwners = new Map();
    const add = (reference, origin) => {
        if (typeof reference !== 'string' || reference.trim().length === 0)
            return;
        const sources = origins.get(reference) ?? new Set();
        sources.add(origin);
        origins.set(reference, sources);
    };
    const addIssueOwnership = (reference, issueRef) => {
        const owners = issueOwners.get(reference) ?? new Set();
        owners.add(issueRef);
        issueOwners.set(reference, owners);
    };
    for (const issue of view.issues) {
        addIssueOwnership(issue.ref, issue.ref);
        issue.sourceRefs?.forEach(reference => addIssueOwnership(reference, issue.ref));
    }
    const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
    const currentContextRefs = new Set();
    for (const [label, entries] of [
        ['task', view.task], ['basis', view.basis], ['delivery', view.delivery], ['upstream', view.upstream],
        ['active-revision', view.revisions.active], ['pending-revision', view.revisions.pending],
    ]) {
        for (const entry of entries) {
            if (entry.status !== 'current')
                continue;
            entry.sourceRefs.forEach(reference => {
                currentContextRefs.add(reference);
                add(reference, `${label}:${entry.id}`);
            });
        }
    }
    if (view.recovery && (view.scenario === 'resume' || view.recovery.disposition === 'abandon')) {
        currentIssueRefs.forEach(reference => currentContextRefs.add(reference));
        view.recovery.sourceRefs.forEach(reference => currentContextRefs.add(reference));
        for (const issue of view.issues) {
            if (!currentIssueRefs.has(issue.ref))
                continue;
            currentContextRefs.add(issue.ref);
            issue.sourceRefs?.forEach(reference => currentContextRefs.add(reference));
        }
    }
    view.references.forEach(reference => {
        if (view.scenario === 'resume') {
            const owners = issueOwners.get(reference);
            if (owners && !currentContextRefs.has(reference))
                return;
        }
        add(reference, 'view');
    });
    for (const issue of view.issues) {
        if (issue.status !== 'open' || (view.scenario === 'resume' && !currentIssueRefs.has(issue.ref)))
            continue;
        issue.sourceRefs?.forEach(reference => add(reference, `issue:${issue.ref}`));
    }
    if (view.recovery && (view.scenario === 'resume' || view.recovery.disposition === 'abandon')) {
        view.recovery.sourceRefs.forEach(reference => add(reference, 'recovery'));
    }
    if (origins.size === 0)
        return ['- no reference supplied'];
    return [...origins].map(([reference, sources]) => `- ${reference} [${[...sources].join(', ')}]`);
}
function bindingLines(view) {
    const bindings = [...view.bindings];
    if (view.role !== 'v' && view.taskId === null) {
        bindings.push({ name: 'taskId', status: 'missing' });
    }
    if (bindings.length === 0)
        return ['- bindings=unknown'];
    return bindings.map(binding => {
        if (binding.status === 'bound' && typeof binding.value === 'string' && binding.value.length > 0) {
            return `- ${binding.name}=${binding.value}`;
        }
        if (binding.status === 'missing')
            return `- ${binding.name}=missing`;
        return `- ${binding.name}=unknown`;
    });
}
function recoveryLines(view) {
    if (view.scenario !== 'resume' && !view.recovery)
        return [];
    const recovery = view.recovery;
    if (!recovery)
        return ['- 本次恢复：status=unknown checkpoint=unknown nextAction=unknown'];
    const lines = [
        `- 本次恢复：status=${recovery.status || 'unknown'} checkpoint=${recovery.checkpoint ?? 'unknown'}`,
        `- nextAction=${recovery.nextAction || 'unknown'}`,
        `- userComment=${recovery.userComment ?? 'unknown'}`,
    ];
    // The human continuation note is a note, not an authorization. It is
    // rendered in its own labelled line so it can never be read as the system
    // stop reason, the checkpoint or the approved contract, and it never
    // replaces any of them.
    if (recovery.continuationNote) {
        lines.push('- human continuation note（人工续跑说明，非授权、非停因、非合同）：' + recovery.continuationNote);
    }
    // The block reason, the user direction and the unblock decision are three
    // separate persisted facts. An unblock record does not mean the task is
    // running, and it does not mean a new policy is in effect.
    if (recovery.blockReason)
        lines.push(`- 阻塞原因=${recovery.blockReason}`);
    if (recovery.unblockReason)
        lines.push(`- 解阻记录=${recovery.unblockReason}`);
    if (recovery.disposition)
        lines.push(`- 人工处置=${recovery.disposition}`);
    if (recovery.blockDiagnosis) {
        const diagnosis = recovery.blockDiagnosis;
        lines.push(`- 阻塞分类=${diagnosis.category} 责任方=${diagnosis.owner} blocked=${diagnosis.blockCount} 次 已解除=${diagnosis.unblockCount} 次`);
        if (diagnosis.failedChecks.length > 0)
            lines.push(`- 失败项=${diagnosis.failedChecks.join(' | ')}`);
    }
    return lines;
}
/**
 * The current review target is the exact object the PT/DT receiver validates
 * against. It has to reach the model verbatim, otherwise the delivery it
 * produces can never satisfy `validateCurrentReviewTarget` — the model would
 * have to guess a versioned ref or a code digest.
 */
function currentTargetLines(view) {
    const target = view.deliveryContext.currentTarget;
    if (!target)
        return [];
    const lines = [
        `- currentTarget.kind=${view.role === 'pt' ? 'plan' : 'delivery'}`,
        `- currentTarget.taskId=${target.taskId}`,
        `- currentTarget.policyRef=${target.policyRef.id}@${target.policyRef.revision}:${target.policyRef.digest}`,
        `- currentTarget.planRef=${target.planRef.id}@${target.planRef.revision}:${target.planRef.digest}`,
    ];
    if (typeof target.codeDigest === 'string' && target.codeDigest.length > 0) {
        lines.push(`- currentTarget.codeDigest=${target.codeDigest}`);
    }
    else {
        lines.push('- currentTarget.codeDigest=none (plan review target carries no code digest)');
    }
    return lines;
}
/** Render a supplied, provenance-aware role view. This pure core does not install personas or assemble runtime services. */
const P_OPENSPEC_DELTA_GUIDANCE = [
    '### OpenSpec 变更规格（补充计划产物）',
    '- 有行为层面的新增/修改时，在 `proposal.md` 的 `## Capabilities` 列清楚 New Capabilities / Modified Capabilities；每个 capability 对应一个变更目录内的 `{artifacts_path}/specs/{capability-path}/spec.md`。',
    '- 新 capability 使用稳定、聚焦的 kebab-case 路径；`spec.md` 采用 `# Spec Delta`、`## Purpose`、`## ADDED Requirements` 结构。Purpose 写清能力用途；按 OpenSpec strict 校验口径保持 1–2 句且不少于 50 字符。',
    '- 修改已有 capability 时复用 `openspec/specs/` 中的准确路径，在 `## MODIFIED Requirements` 放入完整更新后的 Requirement 块；计划阶段只写当前 `openspec/changes/{change_name}/`，不得直接改全局 `openspec/specs/`。',
    '- 先读目标仓库 `openspec/config.yaml` 与相关现有 spec，按项目 `rules.specs` 执行；若没有 OpenSpec CLI/套件或配置，仍按 OpenSpec 内置 `spec-driven` Markdown 格式手写，不安装或依赖 CLI。',
    '- 每个 `### Requirement:` 用 `SHALL` / `MUST` 描述外部可观察行为，并至少有一个可验证的 `#### Scenario:`。遵循项目要求的完整 **GIVEN / WHEN / THEN**；每个 Requirement 至少覆盖一个正常场景和一个异常/边界场景，预期结果必须明确可验收。',
    '- 审查/验收要能对账：proposal capability、spec Requirement、design 决策与 tasks 验证项相互对应；保留项目已有 review 与 TDD 标准。spec 写行为 WHAT，不写实现步骤 HOW；纯实现改动不得编造行为 Requirement。',
    '- 这是 OpenSpec 变更包里的补充规范产物，不新增 DSH handoff 字段或机器完成门禁；现有 P 交付 schema 和 required metadata 保持不变。',
].join('\n');
const PT_OPENSPEC_DELTA_REVIEW = [
    '### OpenSpec 变更规格审查（补充计划审查）',
    '- 使用 P 父卡的准确 `artifacts_path`，核对 `proposal.md` Capabilities 与 change 下 `specs/{capability-path}/spec.md` 一一对应；不猜路径、不写全局 `openspec/specs/`。',
    '- 依据项目 `openspec/config.yaml` 审查 OpenSpec 结构。每个新增/修改 capability 要有正确的 ADDED/MODIFIED delta；Requirement 用 SHALL/MUST 描述可观察行为，每个都有可测试的 GIVEN/WHEN/THEN，包含正常及异常/边界场景。',
    '- 检查验收场景是否明确，以及 `design.md` / `tasks.md` 是否保留项目 review、TDD 和验证标准，并覆盖 spec 场景；spec 描述行为，不写实现步骤。',
    '- 将缺项或矛盾写入现有 `review_evidence`。不新增 P handoff 字段，也不增加独立的 spec.md 机器完成门禁。',
].join('\n');
/**
 * The D package-splitting and delegation threshold.
 *
 * This rule belongs to the stable V2 D role contract: it is part of the role
 * itself, not of one round, so a continuation delta must not repeat it.
 */
const D_PACKAGE_DELEGATION_RULE = [
    '### 包拆分与委派门槛',
    '- 按当前计划里每个验证项的实际边界拆分实现包：一个包对应一组独立可部署/可验证的实现，不要按任务条数猜包数。',
    '- 声明 `package_count` 时同时给出计数依据（basis）；DT 按当前计划与实现证据核对，声明与事实不符会被打回。',
    '- 需要委派时按交付 schema 的 `delegation` 结构给出包、归属与尝试记录；委派不改变本卡权限，子代理不得获得额外权限。',
    '- 本节是稳定角色规则：续跑增量不再重复；本轮任务正文里独有的事实仍需在交付中体现。',
].join('\n');
export function renderRoleContract(view) {
    const deliveryContext = { ...view.deliveryContext, roleBindings: view.bindings };
    const descriptor = describeRoleDelivery(view.role, deliveryContext);
    const kernel = roleKernelForContractRole(view.role);
    const taskId = view.role === 'v' && view.taskId === null
        ? 'null (legal for V)'
        : view.taskId ?? 'unknown';
    const version = view.contractVersion ?? 'unknown';
    const scenario = view.scenario === 'initial' ? '首卡' : view.scenario === 'rework' ? '返工' : '续跑';
    const refs = effectiveReferenceLines(view);
    const missingBindings = view.bindings.some(binding => binding.status === 'missing')
        || (view.role !== 'v' && view.taskId === null);
    const missingRoute = view.errorRoutes.find(route => route.condition === 'missing-binding')?.action
        ?? 'kanban_block(reason=contract-context-unavailable)';
    const taskSection = [
        `- identity: role=${view.role}; kernel=${kernel}; phase=${view.role}; chainId=${view.chainId || 'unknown'}; taskId=${taskId}; contractVersion=${version}; scenario=${scenario}`,
        ...entryLines(view.task, 'task=unknown'),
        ...currentTargetLines(view),
        ...recoveryLines(view),
    ];
    const basisSection = [
        '有效上游：',
        ...entryLines(view.upstream, 'upstream=unknown'),
        '依据：',
        ...entryLines(view.basis, 'basis=unknown'),
        '有效引用（去重）：',
        ...refs,
        '当前问题：',
        ...issueLines(view),
        '绑定：',
        ...bindingLines(view),
        '生效修订：',
        ...entryLines(view.revisions.active, '生效修订=unknown'),
        '待落实修订：',
        ...entryLines(view.revisions.pending, '待落实修订=unknown'),
    ];
    const routeLines = view.errorRoutes.length > 0
        ? view.errorRoutes.map(route => `- ${route.condition} -> ${route.action}`)
        : ['- error route=unknown; stop and request coordinator review'];
    if (missingBindings) {
        routeLines.unshift(`- 缺少必要绑定时不得猜值，也不得承诺系统会补齐；按错误路由阻塞：${missingRoute}`);
    }
    const deliverySection = [
        ...entryLines(view.delivery, 'delivery=unknown'),
        // 挂载位置由 descriptor.mount 渲染（不写死字符串）：挂载层级是接收端已有的系统事实，
        // 写死会造出第二套权威 —— 改了 descriptor 而没改这里，提示词就会与接收端静默分叉，
        // 模型只能猜层级（2026-10-29 t_7_mvsg59r7 实测事故的根因形态）。
        describeDeliveryMount(descriptor.mount),
        `- exact output schema: ${JSON.stringify(descriptor.schema)}`,
        `- shape example: ${descriptor.examples[0]?._exampleStatus === 'analysis-required' && descriptor.examples[0]?._copyable === false
            ? `analysis-required (not copyable as delivery): ${JSON.stringify(descriptor.examples[0])}`
            : JSON.stringify(descriptor.examples[0])}`,
        `- delivery rules: ${descriptor.ruleIds.length > 0 ? descriptor.ruleIds.join(', ') : 'none applicable'}`,
        '错误路由：',
        ...routeLines,
    ];
    if (view.role === 'dt') {
        const assessment = view.deliveryContext.packageAssessmentCheck;
        deliverySection.push('', '### DT package assessment check', `- declared package count=${assessment?.count ?? 'unknown'}; basis=${assessment?.basis ?? 'unknown'}`, `- source refs=${assessment?.sourceRefs.join(', ') || 'unknown'}`, ...(assessment?.count === null || !assessment ? ['- verify package count from the current plan and implementation evidence; never infer it from task counts.'] : []));
    }
    if (view.role === 'p')
        deliverySection.push('', P_OPENSPEC_DELTA_GUIDANCE);
    if (view.role === 'pt')
        deliverySection.push('', PT_OPENSPEC_DELTA_REVIEW);
    if (view.role === 'd')
        deliverySection.push('', D_PACKAGE_DELEGATION_RULE);
    if (view.role === 'w3' && view.errorRoutes.some(route => route.condition === 'publication-blocked')) {
        deliverySection.push('', '### W3 publication fail-closed');
    }
    if (view.role === 'w2' || view.role === 'w3') {
        deliverySection.push('', '### Publication tool', `- 使用受绑定发布工具；${view.scenario === 'initial' ? '权威 page_path 与' : '当前'} kb_url 以工具回执为准，模型不得推导版本化路径或内容 digest。`);
    }
    return [
        '## 本轮任务',
        ...taskSection,
        '',
        '## 依据与边界',
        ...basisSection,
        '',
        '## 交付与受阻处理',
        ...deliverySection,
        '',
        ...heartbeatGuidanceSection(view.role),
    ].join('\n');
}
