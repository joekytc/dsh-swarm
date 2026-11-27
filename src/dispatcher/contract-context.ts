import type { Task } from '../domain/types.js';
import {
  describeRoleDelivery,
  describeDeliveryRule,
  roleKernelForContractRole,
  type ContentEntry,
  type DeliveryMount,
  type RoleDeliverySchema,
  type RoleContractView,
} from '../domain/role-contract.js';
import { heartbeatGuidanceSection } from './heartbeat-guidance.js';
import { allowedKinds, effectiveScenario, type LineKind } from './injection-template.js';
import { projectPromptFocus, promptFocusLines, type PromptFocusFact } from './prompt-focus.js';

/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export function describeDeliveryMount(mount: DeliveryMount, role?: RoleContractView['role']): string {
  const guidance = role === 'v' ? '编排上下文，不是 worker 完成 metadata' : '调用 kanban_completion_descriptor 读取当前任务的键名与格式';
  return `- 交付对象挂载位置：handoff.${mount} 的**顶层键**（${guidance}；不要放进 metadata.handoff 或其它嵌套层）`;
}

/**
 * Delivery key names are derived from the same descriptor the receiver
 * validates against. Printing the whole schema JSON into the prompt made a
 * second, drifting copy of the authority: the design puts the expected
 * format in the tool schema description and error text, not in prose.
 */
export function describeDeliveryKeys(schema: RoleDeliverySchema): string {
  return Object.keys(schema.properties ?? {}).join(', ');
}

function deliveryKeysLine(schema: RoleDeliverySchema): string {
  const required = schema.required ?? [];
  const declared = Object.keys(schema.properties ?? {});
  const matching = required.length === declared.length && required.every((key, index) => key === declared[index]);
  const keys = matching
    ? `required=declared=[${required.join(', ')}]`
    : `required=[${required.join(', ')}]; declared=[${declared.join(', ')}]`;
  return `- delivery keys (handoff.metadata; derived from describeRoleDelivery): ${keys}`;
}

/**
 * The authoritative facts the system already renders for this role.
 *
 * The task body is task-authored prose that may repeat the contract in
 * natural language (the historical V orchestrator wrote such a copy). A
 * repeat is only removable when the system rendering for this role proves
 * the same value, so the facts stay in exactly one place.
 */
interface ContractAuthorityFacts {
  readonly policyRef: string | null;
  readonly planRef: string | null;
  readonly planItems: number | null;
  readonly planArtifactRefs: number | null;
  readonly planConstraintEvidence: number | null;
}

function contractAuthorityFacts(basis: readonly ContentEntry[]): ContractAuthorityFacts {
  let policyRef: string | null = null;
  let planRef: string | null = null;
  let planItems: number | null = null;
  let planArtifactRefs: number | null = null;
  let planConstraintEvidence: number | null = null;
  for (const entry of basis) {
    const policy = /^Approved active policy ref=(\S+)@(\d+) digest=([0-9a-f]+);/.exec(entry.text);
    if (policy) {
      policyRef = `${policy[1]}@${policy[2]}:${policy[3]}`;
      continue;
    }
    const plan = /^(?:Adopted active plan|Proposed plan \(not yet adopted\)|Proposal reviewed by linked PT[^;]*) ref=(\S+)@(\d+) digest=([0-9a-f]+); items=(\d+); artifactRefs=(\d+); constraintEvidence=(\d+);/.exec(entry.text);
    if (plan) {
      planRef = `${plan[1]}@${plan[2]}:${plan[3]}`;
      planItems = Number(plan[4]);
      planArtifactRefs = Number(plan[5]);
      planConstraintEvidence = Number(plan[6]);
    }
  }
  return { policyRef, planRef, planItems, planArtifactRefs, planConstraintEvidence };
}

type BodyLineAction = 'keep' | 'drop' | 'drop-plan-block';

/**
 * Classify one body line against the authoritative facts.
 *
 * Only the contract restatements are removable. Every task-only fact —
 * paths, commands, review suggestions, user-authored risks, mixed lines —
 * stays verbatim.
 */
function contractRestatement(
  line: string,
  role: RoleContractView['role'],
  authority: ContractAuthorityFacts,
): BodyLineAction {
  const policy = /^- 生效策略 policy:(\S+?)@(\d+):([0-9a-f]+)/.exec(line);
  if (policy) {
    const ref = `${policy[1]!.replace(/^policy:/, '')}@${policy[2]}:${policy[3]}`;
    return authority.policyRef === ref ? 'drop' : 'keep';
  }
  const planAnchor = /(?:active adopted plan ref|activePlan)=(\S+?)@(\d+):([0-9a-f]+)/.exec(line);
  if (planAnchor) {
    const ref = `${planAnchor[1]}@${planAnchor[2]}:${planAnchor[3]}`;
    return authority.planRef === ref ? 'drop' : 'keep';
  }
  const planBlock = /^- 计划 (\d+) 项（/.exec(line);
  if (planBlock) {
    return authority.planRef && authority.planItems === Number(planBlock[1]) ? 'drop-plan-block' : 'keep';
  }
  const artifacts = /^- 计划产物 (\d+) 份（artifactRefs/.exec(line);
  if (artifacts) {
    return authority.planRef && authority.planArtifactRefs === Number(artifacts[1]) ? 'drop' : 'keep';
  }
  const constraint = /^- constraintEvidence\[(\d+)\]：/.exec(line);
  if (constraint) {
    return authority.planRef && authority.planConstraintEvidence !== null
      && Number(constraint[1]) < authority.planConstraintEvidence ? 'drop' : 'keep';
  }
  if (role !== 'v') {
    // The delivery contract belongs to the system rendering for this role.
    if (/^- 交付对象挂载位置：/.test(line)) return 'drop';
    if (/delivery keys /.test(line)) return 'drop';
    if (/^- delivery rules:/.test(line)) return 'drop';
  }
  return 'keep';
}

/** Keep task-authored Markdown subordinate to the system contract without
 * altering fenced examples. Unknown task text is deliberately retained. */
function projectTaskBody(
  body: string,
  role: RoleContractView['role'],
  authority: ContractAuthorityFacts,
): string {
  const copiedPDelivery = '- P 阶段交付：按本轮 P 角色合同形成计划与风险判定；goal 与 increment 按上方绑定值原样挂载。';
  let section = '';
  let planBlock = false;
  let fence: { marker: string; length: number } | null = null;
  return body.split('\n').map(line => {
    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (opening && opening[1]![0] === fence.marker && opening[1]!.length >= fence.length
        && /^\s*$/.test(opening[2]!)) fence = null;
      return line;
    }
    if (opening) {
      fence = { marker: opening[1]![0]!, length: opening[1]!.length };
      return line;
    }
    const heading = line.match(/^ {0,3}## (.+?)\s*$/);
    if (heading) section = heading[1]!;
    if (section === '依据与边界' || section === '交付与受阻处理') {
      if (planBlock) {
        // The plan item lines that belong to the dropped summary block.
        if (/^ {2,}- /.test(line)) return null;
        planBlock = false;
      }
      const action = contractRestatement(line, role, authority);
      if (action === 'drop') return null;
      if (action === 'drop-plan-block') {
        planBlock = true;
        return null;
      }
    }
    if (role === 'p' && line === copiedPDelivery) {
      return '- P 阶段交付：按本轮 P 角色合同形成计划与风险判定。';
    }
    return line.replace(/^( {0,3})(#{1,6})(?=\s|$)/, (_, indent: string, hashes: string) =>
      indent + '#'.repeat(Math.min(6, hashes.length + 3)));
  }).filter((line): line is string => line !== null).join('\n');
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(value => typeof value === 'string' && value.trim().length > 0))];
}

function entryLines(entries: readonly ContentEntry[], emptyLabel: string): string[] {
  if (entries.length === 0) return [`- ${emptyLabel}`];
  return entries.map(entry => `- [${entry.status}; producer=${entry.producer}] ${entry.text} (id=${entry.id})`);
}

function issueLines(view: RoleContractView): string[] {
  const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
  const visibleIssues = view.issues.filter(issue => view.scenario !== 'resume' || currentIssueRefs.has(issue.ref));
  const missingCurrentIssueRefs = view.scenario === 'resume'
    ? [...currentIssueRefs].filter(reference => !visibleIssues.some(issue => issue.ref === reference))
    : [];
  if (visibleIssues.length === 0 && missingCurrentIssueRefs.length === 0) {
    return ['- no current issue details in this scenario'];
  }
  const lines: string[] = [];
  for (const issue of visibleIssues) {
    if (issue.status === 'resolved') {
      lines.push(`- resolved issue ref=${issue.ref}`);
    } else if (issue.status === 'unknown') {
      lines.push(`- issue ref=${issue.ref} status=unknown`);
    } else if (view.scenario === 'initial') {
      lines.push(`- open issue ref=${issue.ref} status=open`);
    } else {
      // A rework card has to name the defect, where it is, the criterion it
      // violates and the accepted fix suggestion.
      const headline = issue.title ? `${issue.title}: ` : '';
      const location = issue.location ? `; location=${issue.location}` : '';
      lines.push(`- open issue ref=${issue.ref}; ${headline}criterion=${issue.criterion ?? 'unknown'}${location}; ${issue.text ?? 'unknown'}`);
      if (issue.suggestion) lines.push(`- suggestion ref=${issue.ref}: ${issue.suggestion}`);
    }
  }
  for (const reference of missingCurrentIssueRefs) {
    lines.push(`- issue ref=${reference} status=unknown`);
  }
  return lines;
}

/** Keep each V2 continuation reference origin independently classified. */
function continuationReferenceLines(view: RoleContractView): string[] {
  const origins = new Map<string, Set<string>>();
  const add = (reference: string, origin: string): void => {
    if (typeof reference !== 'string' || reference.trim().length === 0) return;
    const values = origins.get(reference) ?? new Set<string>();
    values.add(origin);
    origins.set(reference, values);
  };
  for (const [label, entries] of [
    ['task', view.task], ['basis', view.basis], ['delivery', view.delivery], ['upstream', view.upstream],
    ['active-revision', view.revisions.active], ['pending-revision', view.revisions.pending],
  ] as const) {
    for (const entry of entries) {
      if (entry.status === 'historical') continue;
      entry.sourceRefs.forEach(reference => add(reference, `${entry.status}-${label}:${entry.id}`));
    }
  }
  const currentIssues = new Set(view.recovery?.currentIssueRefs ?? []);
  for (const issue of view.issues) {
    if (!currentIssues.has(issue.ref)) continue;
    const issueOrigin = `${issue.status === 'open' ? 'current' : issue.status}-issue:${issue.ref}`;
    add(issue.ref, issueOrigin);
    issue.sourceRefs?.forEach(reference => add(reference, issueOrigin));
  }
  for (const reference of currentIssues) {
    if (!view.issues.some(issue => issue.ref === reference)) add(reference, `unknown-issue:${reference}`);
  }
  view.recovery?.sourceRefs.forEach(reference => add(reference, 'current-recovery'));
  view.references.forEach(reference => add(reference, 'unknown-view'));
  return origins.size === 0
    ? ['- no reference supplied']
    : [...origins].map(([reference, sources]) => `- ${reference} [${[...sources].join(', ')}]`);
}

function effectiveReferenceLines(view: RoleContractView): string[] {
  if (view.contractVersion === 'v2' && view.scenario === 'resume') return continuationReferenceLines(view);
  const origins = new Map<string, Set<string>>();
  const issueOwners = new Map<string, Set<string>>();
  const add = (reference: string, origin: string): void => {
    if (typeof reference !== 'string' || reference.trim().length === 0) return;
    const sources = origins.get(reference) ?? new Set<string>();
    sources.add(origin);
    origins.set(reference, sources);
  };
  const addIssueOwnership = (reference: string, issueRef: string): void => {
    const owners = issueOwners.get(reference) ?? new Set<string>();
    owners.add(issueRef);
    issueOwners.set(reference, owners);
  };
  for (const issue of view.issues) {
    addIssueOwnership(issue.ref, issue.ref);
    issue.sourceRefs?.forEach(reference => addIssueOwnership(reference, issue.ref));
  }
  const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
  const currentContextRefs = new Set<string>();
  for (const [label, entries] of [
    ['task', view.task], ['basis', view.basis], ['delivery', view.delivery], ['upstream', view.upstream],
    ['active-revision', view.revisions.active], ['pending-revision', view.revisions.pending],
  ] as const) {
    for (const entry of entries) {
      if (entry.status !== 'current') continue;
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
      if (!currentIssueRefs.has(issue.ref)) continue;
      currentContextRefs.add(issue.ref);
      issue.sourceRefs?.forEach(reference => currentContextRefs.add(reference));
    }
  }
  view.references.forEach(reference => {
    if (view.scenario === 'resume') {
      const owners = issueOwners.get(reference);
      if (owners && !currentContextRefs.has(reference)) return;
    }
    add(reference, 'view');
  });
  for (const issue of view.issues) {
    if (issue.status !== 'open' || (view.scenario === 'resume' && !currentIssueRefs.has(issue.ref))) continue;
    issue.sourceRefs?.forEach(reference => add(reference, `issue:${issue.ref}`));
  }
  if (view.recovery && (view.scenario === 'resume' || view.recovery.disposition === 'abandon')) {
    view.recovery.sourceRefs.forEach(reference => add(reference, 'recovery'));
  }
  if (origins.size === 0) return ['- no reference supplied'];
  return [...origins].map(([reference, sources]) => `- ${reference} [${[...sources].join(', ')}]`);
}

/**
 * Initial P/PT cards have not adopted an active plan yet. W2 must receive the
 * adopted plan, so its missing activePlan remains a fail-closed condition.
 */
/**
 * Classify an absent plan binding by its observed state, not by guessing a
 * value. P produces the plan and PT reviews the proposal; W2 adopts it and
 * must already have an active plan. Keep this renderer guard because a
 * directly-constructed view can bypass the upstream fail-closed resolver.
 */
const PLAN_EXPECTED_ABSENT_AT_INITIAL = new Set<RoleContractView['role']>(['p', 'pt']);
function isExpectedAbsentPlan(view: RoleContractView, binding: { name: string; status: string }): boolean {
  return binding.name === 'activePlan'
    && binding.status === 'missing'
    && view.scenario === 'initial'
    && PLAN_EXPECTED_ABSENT_AT_INITIAL.has(view.role);
}

function bindingLines(view: RoleContractView, movedNames: ReadonlySet<string> = new Set()): string[] {
  const bindings = [...view.bindings];
  if (view.role !== 'v' && view.taskId === null) {
    bindings.push({ name: 'taskId', status: 'missing' });
  }
  const visible = bindings.filter(binding => !movedNames.has(binding.name));
  if (visible.length === 0) return bindings.length === 0
    ? ['- bindings=unknown']
    : ['- binding states are summarized in the focus above'];
  return visible.map(binding => {
    if (binding.status === 'bound' && typeof binding.value === 'string' && binding.value.length > 0) {
      return `- ${binding.name}=${binding.value}`;
    }
    if (binding.status === 'missing') {
      return isExpectedAbsentPlan(view, binding)
        ? `- ${binding.name}=missing (expected at this phase; not a missing-binding fault)`
        : `- ${binding.name}=missing`;
    }
    return `- ${binding.name}=unknown`;
  });
}

function recoveryLines(view: RoleContractView, focusOwnsFacts = false): string[] {
  if (view.scenario !== 'resume' && !view.recovery) return [];
  const recovery = view.recovery;
  if (!recovery) return focusOwnsFacts ? [] : ['- 本次恢复：status=unknown checkpoint=unknown nextAction=unknown'];
  const lines = focusOwnsFacts ? [] : [
    `- 本次恢复：status=${recovery.status || 'unknown'} checkpoint=${recovery.checkpoint ?? 'unknown'}`,
    `- nextAction=${recovery.nextAction || 'unknown'}`,
    `- userComment=${recovery.userComment ?? 'unknown'}`,
  ];
  if (recovery.runtimeInterruption) {
    lines.push(
      `- ${recovery.runtimeInterruption.scope === 'previous' ? '上次' : '当前'}系统中断原因（运行事实，独立于人工续跑说明）：code=${recovery.runtimeInterruption.code}; `
        + `category=${recovery.runtimeInterruption.category}; detail=${recovery.runtimeInterruption.detail}`,
    );
    if (recovery.runtimeInterruption.category === 'environment-unavailable') {
      lines.push('- 环境复审由你结合本项目规范判断；插件不做自动探测，也不推断环境已恢复。');
      lines.push('- 若项目有可复查同一故障的现成方法，在当前角色权限内执行并记录实际方法、结果和证据。');
      lines.push('- 若无法核实，说明缺少的条件或证据；只继续不依赖该条件的工作，不要把推测当成恢复结论或绕过完成闸门。');
    }
  }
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
  if (!focusOwnsFacts && recovery.blockReason) lines.push(`- 阻塞原因=${recovery.blockReason}`);
  if (!focusOwnsFacts && recovery.unblockReason) lines.push(`- 解阻记录=${recovery.unblockReason}`);
  if (!focusOwnsFacts && recovery.disposition) lines.push(`- 人工处置=${recovery.disposition}`);
  if (recovery.blockDiagnosis) {
    const diagnosis = recovery.blockDiagnosis;
    lines.push(`- 阻塞分类=${diagnosis.category} 责任方=${diagnosis.owner} blocked=${diagnosis.blockCount} 次 已解除=${diagnosis.unblockCount} 次`);
    if (diagnosis.failedChecks.length > 0) lines.push(`- 失败项=${diagnosis.failedChecks.join(' | ')}`);
  }
  return lines;
}

/**
 * The current review target is the exact object the PT/DT receiver validates
 * against. It has to reach the model verbatim, otherwise the delivery it
 * produces can never satisfy `validateCurrentReviewTarget` — the model would
 * have to guess a versioned ref or a code digest.
 */
function currentTargetLines(view: RoleContractView): string[] {
  const target = view.deliveryContext.currentTarget;
  if (!target) return [];
  const lines = [
    `- currentTarget.kind=${view.role === 'pt' ? 'plan' : 'delivery'}`,
    `- currentTarget.taskId=${target.taskId}`,
    `- currentTarget.policyRef=${target.policyRef.id}@${target.policyRef.revision}:${target.policyRef.digest}`,
    `- currentTarget.planRef=${target.planRef.id}@${target.planRef.revision}:${target.planRef.digest}`,
  ];
  if (typeof target.codeDigest === 'string' && target.codeDigest.length > 0) {
    lines.push(`- currentTarget.codeDigest=${target.codeDigest}`);
  } else {
    lines.push('- currentTarget.codeDigest=none (plan review target carries no code digest)');
  }
  return lines;
}

/** Render a supplied, provenance-aware role view. This pure core does not install personas or assemble runtime services. */
const P_OPENSPEC_DELTA_GUIDANCE = [
  '### OpenSpec 变更规格（补充计划产物）',
  '- 读取当前链规格卡的 spec_card_view，按 planningChecklist 中的已批准范围、验收、设计决定、来源与现有测试事实制定文件级方案。',
  '- 有行为层面的新增/修改时，在 `proposal.md` 的 `## Capabilities` 列清楚 New Capabilities / Modified Capabilities；每个 capability 对应一个变更目录内的 `{artifacts_path}/specs/{capability-path}/spec.md`。',
  '- 新 capability 使用稳定、聚焦的 kebab-case 路径；`spec.md` 采用 `# Spec Delta`、`## Purpose`、`## ADDED Requirements` 结构。Purpose 写清能力用途；按 OpenSpec strict 校验口径保持 1–2 句且不少于 50 字符。',
  '- 修改已有 capability 时复用 `openspec/specs/` 中的准确路径，在 `## MODIFIED Requirements` 放入完整更新后的 Requirement 块；计划阶段只写当前 `openspec/changes/{change_name}/`，不得直接改全局 `openspec/specs/`。',
  '- 先读目标仓库 `openspec/config.yaml` 与相关现有 spec，按项目 `rules.specs` 执行；若没有 OpenSpec CLI/套件或配置，仍按 OpenSpec 内置 `spec-driven` Markdown 格式手写，不安装或依赖 CLI。',
  '- 每个 `### Requirement:` 用 `SHALL` / `MUST` 描述外部可观察行为，并至少有一个可验证的 `#### Scenario:`。遵循项目要求的完整 **GIVEN / WHEN / THEN**；每个 Requirement 至少覆盖一个正常场景和一个异常/边界场景，预期结果必须明确可验收。',
  '- 审查/验收要能对账：proposal capability、spec Requirement、design 决策与 tasks 验证项相互对应；保留项目已有 review 与 TDD 标准。spec 写行为 WHAT，不写实现步骤 HOW；纯实现改动不得编造行为 Requirement。',
  '- 若交付 `execution_plan.items[].targetIds`，每个 target id 必须逐字出现在 `tasks.md` 的对应章节标题或 `dsh-task` 条目正文；只出现在其他文档或非任务段落不算覆盖。',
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

export interface RoleContractRenderOptions {
  /** True for a followup round on the same card: stable blocks are not replayed. */
  resume?: boolean;
  /** Authoritative task facts supplied only by the V2 dispatcher path. */
  task?: Pick<Task, 'title' | 'body' | 'status'>;
  /** Persisted D execution anchor; required by the V2 anchor protocol. */
  dAnchor?: { repoDir: string; worktreeDir: string; branch: string; baseSha: string };
}

export interface RoleContractRenderResult {
  readonly text: string;
  readonly emittedKinds: readonly LineKind[];
  readonly droppedKinds: readonly LineKind[];
  readonly duplicates: readonly LineKind[];
  readonly focusDiagnostics: readonly PromptFocusFact[];
}

export function renderRoleContractDetailed(
  view: RoleContractView,
  options: RoleContractRenderOptions = {},
): RoleContractRenderResult {
  const effective = effectiveScenario(view.scenario, options.resume);
  const renderView = view.contractVersion === 'v2' ? { ...view, scenario: effective } : view;
  const continuation = effective === 'resume';
  const allowed = allowedKinds(view.role, effective);
  const emittedKinds: LineKind[] = [];
  const droppedKinds: LineKind[] = [];
  const duplicates: LineKind[] = [];
  const counts = new Map<LineKind, number>();
  const emit = (kind: LineKind, lines: readonly string[]): string[] => {
    if (lines.length === 0) return [];
    if (!allowed.has(kind)) {
      droppedKinds.push(kind);
      return [];
    }
    const next = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, next);
    if (next > 1) duplicates.push(kind);
    emittedKinds.push(kind);
    return [...lines];
  };

  // 以下局部变量逐字沿用原 renderRoleContract 的 :273-284，只改包裹方式。
  const deliveryContext = { ...renderView.deliveryContext, roleBindings: renderView.bindings };
  const descriptor = describeRoleDelivery(renderView.role, deliveryContext);
  const kernel = roleKernelForContractRole(renderView.role);
  const taskId = renderView.role === 'v' && renderView.taskId === null
    ? 'null (legal for V)'
    : renderView.taskId ?? 'unknown';
  const version = renderView.contractVersion ?? 'unknown';
  const focusScenario = renderView.contractVersion === 'v2' ? effective : renderView.scenario;
  const scenario = focusScenario === 'initial' ? '首卡' : focusScenario === 'rework' ? '返工' : '续跑';
  const refs = effectiveReferenceLines(renderView);
  const missingBindings = renderView.bindings.some(binding => binding.status === 'missing' && !isExpectedAbsentPlan(renderView, binding))
    || (renderView.role !== 'v' && renderView.taskId === null);

  // The task body is projected before the focus is built: the focus points at
  // the body's own content, so it must not quote a contract restatement that
  // the system rendering already states authoritatively.
  const v2Task = options.task && renderView.contractVersion === 'v2'
    ? {
      ...options.task,
      body: options.task.body
        ? projectTaskBody(options.task.body, renderView.role, contractAuthorityFacts(renderView.basis))
        : options.task.body,
    }
    : options.task;
  const focusProjection = projectPromptFocus(renderView, v2Task
    ? { task: v2Task, effectiveScenario: effective, ...(options.dAnchor ? { dAnchor: options.dAnchor } : {}) }
    : undefined);
  const movedTaskEntries = new Set(focusProjection.movedTaskEntryIds);
  const movedBindings = new Set(focusProjection.movedBindingNames);
  const remainingTaskEntries = renderView.task.filter(entry => !movedTaskEntries.has(entry.id));
  const taskDetails = remainingTaskEntries.length > 0
    ? entryLines(remainingTaskEntries, 'task=unknown')
    : options.task && renderView.contractVersion === 'v2' ? [] : entryLines([], 'task=unknown');
  if (options.task && renderView.contractVersion === 'v2') {
    taskDetails.push('- 当前任务 body（任务说明，非合同）：\n' + (v2Task?.body ? v2Task.body : 'unknown (empty in current Task snapshot)'));
  }
  const taskSection = [
    ...emit('identity', [
      '- identity: role=' + renderView.role + '; kernel=' + kernel + '; phase=' + renderView.role
        + '; chainId=' + (view.chainId || 'unknown') + '; taskId=' + taskId
        + '; contractVersion=' + version + '; scenario=' + scenario,
    ]),
    ...emit('focus', ['### 本轮焦点', ...promptFocusLines(focusProjection)]),
    ...emit('task-entries', options.task && renderView.contractVersion === 'v2'
      ? ['### 当前任务详细上下文', ...taskDetails]
      : taskDetails),
    ...emit('current-target', currentTargetLines(renderView)),
    ...emit('recovery', recoveryLines(renderView, Boolean(options.task && renderView.contractVersion === 'v2' && continuation))),
  ];

  // V2 continuations can run in a fresh host context. Keep current and
  // unknown basis visible unless access to earlier context is established.
  const v2Continuation = continuation && renderView.contractVersion === 'v2';
  const continuationEntries = (entries: readonly ContentEntry[]): ContentEntry[] =>
    entries.filter(entry => entry.status !== 'historical');
  const basisSection = [
    ...emit('basis-upstream', continuation && !v2Continuation ? [] : ['有效上游：', ...entryLines(v2Continuation ? continuationEntries(renderView.upstream) : renderView.upstream, 'upstream=unknown')]),
    ...emit('basis-entries', continuation && !v2Continuation ? [] : ['依据：', ...entryLines(v2Continuation ? continuationEntries(renderView.basis) : renderView.basis, 'basis=unknown')]),
    ...emit('basis-references', continuation && !v2Continuation ? [] : [v2Continuation ? '引用（按来源状态）：' : '有效引用（去重）：', ...refs]),
    ...emit('current-issues', ['当前问题：', ...issueLines(renderView)]),
    ...emit('bindings', ['绑定：', ...bindingLines(renderView, movedBindings)]),
    ...emit('active-revisions', ['生效修订：', ...entryLines(renderView.revisions.active, '生效修订=unknown')]),
    ...emit('pending-revisions', ['待落实修订：', ...entryLines(renderView.revisions.pending, '待落实修订=unknown')]),
  ];

  // 守卫行仍按原 :319-321 unshift 进 routeLines，保证 heading → guard → routes 的输出顺序逐字不变。
  const routeLines = renderView.errorRoutes.length > 0
    ? renderView.errorRoutes.map(route => '- 仅当命中 condition=' + route.condition + ' 时才生效：reasonCode=' + route.reasonCode + '; owner=' + route.owner + '; next=' + route.nextAction)
    : [missingBindings
      ? '- 当前无命中约束；绑定状态见上方「绑定：」，不得猜值'
      : '- 当前无命中约束；绑定完整'];
  if (missingBindings) {
    routeLines.unshift('- 缺少必要绑定时不得猜值，也不得承诺系统会补齐；如实报告当前事实，不要自行决定状态；状态由服务端判定');
  }
  const assessment = renderView.deliveryContext.packageAssessmentCheck;

  const deliverySection = [
    ...emit('delivery-entries', entryLines(renderView.delivery, 'delivery=unknown')),
    ...emit('delivery-mount', renderView.role === 'v' ? [] : [describeDeliveryMount(descriptor.mount, renderView.role)]),
    ...emit('delivery-keys', renderView.role === 'v' ? [] : [deliveryKeysLine(descriptor.schema)]),
    ...emit('shape-example', renderView.role === 'v' ? [] : [
      '- shape example: ' + (descriptor.examples[0]?._exampleStatus === 'analysis-required'
        && descriptor.examples[0]?._copyable === false
        ? 'analysis-required (not copyable as delivery): 分析骨架，不可直接提交；'
          + '调用 kanban_completion_descriptor 获取当前任务的完整约束。'
          + ' ' + JSON.stringify(descriptor.examples[0])
        : JSON.stringify(descriptor.examples[0])),
    ]),
    ...emit('delivery-rules', renderView.role === 'v' ? [] : [
      '- delivery rules: ' + (descriptor.ruleIds.length > 0 ? descriptor.ruleIds.join(', ') : 'none applicable'),
      ...descriptor.ruleIds.map(id => `- ${id}: ${describeDeliveryRule(id)}`),
    ]),
    ...emit('condition-routes', ['条件路由（仅命中时生效）：', ...routeLines]),
    ...emit('dt-package-assessment', renderView.role === 'dt' ? [
      '',
      '### DT package assessment check',
      '- declared package count=' + (assessment?.count ?? 'unknown') + '; basis=' + (assessment?.basis ?? 'unknown'),
      '- source refs=' + (assessment?.sourceRefs.join(', ') || 'unknown'),
      ...(assessment?.count === null || !assessment
        ? ['- verify package count from the current plan and implementation evidence; never infer it from task counts.']
        : []),
    ] : []),
    ...emit('stable-p', renderView.role === 'p' ? ['', P_OPENSPEC_DELTA_GUIDANCE] : []),
    ...emit('stable-pt', renderView.role === 'pt' ? ['', PT_OPENSPEC_DELTA_REVIEW] : []),
    ...emit('stable-d', renderView.role === 'd' ? ['', D_PACKAGE_DELEGATION_RULE] : []),
    ...emit('stable-w3-failclosed',
      renderView.role === 'w3' && renderView.errorRoutes.some(route => route.condition === 'publication-blocked')
        ? ['', '### W3 publication fail-closed'] : []),
    ...emit('stable-w2-w3-publication', (renderView.role === 'w2' || renderView.role === 'w3') ? [
      '',
      '### Publication tool',
      '- 使用受绑定发布工具；' + (renderView.scenario === 'initial' ? '权威 page_path 与' : '当前')
        + ' kb_url 以工具回执为准，模型不得推导版本化路径或内容 digest。',
      ...(renderView.bindings.some(binding => binding.name === 'publicationCheckpoint'
        && /^(?:written|uncertain):/.test(binding.value ?? ''))
        ? ['- 重试前先核对持久 result 和当前页面 digest；不得仅凭模型正文新写一页。'] : []),
    ] : []),
  ];

  const text = [
    '## 本轮任务',
    ...taskSection,
    '',
    '## 依据与边界',
    ...basisSection,
    '',
    '## 交付与受阻处理',
    ...deliverySection,
    '',
    ...emit('heartbeat', continuation ? [] : heartbeatGuidanceSection(view.role)),
  ].join('\n');
  return { text, emittedKinds, droppedKinds, duplicates, focusDiagnostics: focusProjection.facts };
}

export function renderRoleContract(view: RoleContractView, options: RoleContractRenderOptions = {}): string {
  return renderRoleContractDetailed(view, options).text;
}
