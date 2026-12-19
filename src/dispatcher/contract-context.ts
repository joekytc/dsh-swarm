import { reviewDeliveryTarget } from '../domain/current-review-evidence.js';
import type { Task } from '../domain/types.js';
import type { VerificationItem } from '../domain/execution-contract.js';
import {
  DELIVERY_RULE_GLOSS,
  describeRoleDelivery,
  roleKernelForContractRole,
  type ContentEntry,
  type DeliveryMount,
  type RoleContractRole,
  type RoleDeliverySchema,
  type RoleContractView,
} from '../domain/role-contract.js';
import { GOAL_BLOCK } from './role-goal-blocks.js';
import { heartbeatGuidanceSection } from './heartbeat-guidance.js';
import { allowedKinds, effectiveScenario, layerOf, type InjectionLayer, type LineKind } from './injection-template.js';
import { projectPromptFocus, promptFocusLines } from './prompt-focus.js';

/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export function describeDeliveryMount(mount: DeliveryMount): string {
  return `- 交付对象：handoff.${mount} 顶层键`;
}

/**
 * Pending-field labels for the non-copyable delivery example.
 *
 * The example object exists to say *which* fields are still missing. Rendering
 * it as JSON spent 378–1039 characters per role on a payload that itself
 * declares `_copyable: false`; the same information is one line of names.
 */
const MISSING_FIELD_LABELS: Readonly<Record<string, string>> = {
  artifacts_path: 'artifacts_path（产物后）',
  'checklist_contract.tasksPath': 'checklist_contract.tasksPath（产物后）',
  'execution_plan (P semantic output)': 'execution_plan（语义后）',
  'pt_risk (P assessment)': 'pt_risk（评估后）',
  'pt_decision (P decision)': 'pt_decision（决策后）',
  'changed_files (after implementation)': 'changed_files（实现后）',
  'commit_hash (after commit)': 'commit_hash（提交后）',
  branch: 'branch',
  worktree_dir: 'worktree_dir',
  'tdd.items[].analysisEvidenceRefs (after analysis)': 'tdd.items[].analysisEvidenceRefs（分析后）',
  'package_assessment (optional declaration; declare the implementation package count and basis)':
    'package_assessment（可选）',
  'tdd.items[].redRunRef (only when a persisted expected-RED run exists; never invent a reference)':
    'tdd.items[].redRunRef（仅有持久 RED 记录时）',
  'push receipt (when required)': 'push receipt（需要时）',
  page_path: 'page_path',
  kb_url: 'kb_url',
  'publication.contentDigest (after writing and hashing)': 'publication.contentDigest',
  'publication.resultRef (publication receipt)': 'publication.resultRef',
  'review_evidence.target (current target binding)': 'review_evidence.target（当前目标绑定后）',
  'reviewPage or artifactsPath': 'reviewPage or artifactsPath',
  'review_evidence.target.codeDigest': 'review_evidence.target.codeDigest',
  reviewMode: 'reviewMode',
  goal: 'goal',
  increment: 'increment',
};

function pendingFieldLabel(field: string): string {
  const known = MISSING_FIELD_LABELS[field];
  if (known) return known;
  const trailing = /^(.+?) \((.+)\)$/.exec(field);
  return trailing ? `${trailing[1]}（${trailing[2]}）` : field;
}

/** Field paths of a copyable example: `review_evidence{target, verdict}` style, never JSON. */
function deliveryFieldPaths(example: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(example).map(([key, child]) => {
    if (typeof child !== 'object' || child === null || Array.isArray(child)) return key;
    return key + '{' + Object.keys(child as Record<string, unknown>).join(', ') + '}';
  });
}

/**
 * The delivery shape as prose: a pending-field list when the example is not
 * copyable, otherwise the field paths the receiver accepts.
 */
const PENDING_FIELD_PREFIX = '- 待补字段：';

export function describeDeliveryShape(example: Readonly<Record<string, unknown>>): string {
  const missing = Array.isArray(example['missingFields'])
    ? (example['missingFields'] as unknown[]).filter((field): field is string => typeof field === 'string')
    : [];
  if (example['_copyable'] === false && missing.length > 0) {
    return PENDING_FIELD_PREFIX + missing.map(pendingFieldLabel).join('、');
  }
  return '- 交付字段：' + deliveryFieldPaths(example).join(', ');
}

/** Project a known copied V contract without deleting task-specific prose or code fences. */
function projectPTaskBody(body: string, role: 'p' | 'pt'): string {
  const lines = body.split('\n');
  let fence = '';
  let copiedDelivery = false;
  return lines.flatMap(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker[0]!;
      else if (marker[0] === fence) fence = '';
      return [line];
    }
    if (fence) return [line];
    if (new RegExp(`^- identity: role=${role}; kernel=v;.*scenario=`).test(line)) return [];
    if (/^- (?:v|p|pt|d|dt|w2|w3) · /.test(line)) return [];
    if (role === 'pt' && /^- \[current; producer=system\].*\(id=(?:worker-body-contract|stage-delivery|create-recovery)\)$/.test(line)) return [];
    if (/^- delivery keys（required=declared）：goal、increment。$/.test(line)) {
      copiedDelivery = true;
      return [];
    }
    if (copiedDelivery && /^- shape：\{"goal":.*"increment":.*\}$/.test(line)) return [];
    if (copiedDelivery && (line === '- delivery rules：none applicable。' || line === '- delivery rules: none applicable。')) {
      copiedDelivery = false;
      return [];
    }
    copiedDelivery = false;
    if (/^- 交付对象挂载位置：handoff\.metadata 的顶层键/.test(line)) return [];
    const projected = role === 'pt' ? line
      .replace('复核 pt_decision.needed=true 的三项实质风险后给出 pt_decision', '复核 P 的 pt_decision.needed=true 和三项实质风险后提交 review_evidence')
      .replace('创建结果不明时先查持久化任务再重试，不重复请求；', '')
      .replace('，V 不代为确认合入', '')
      .replace('需 PT 定口径。', '需 PT 记录冲突并交既定确认流程；口径变更只走该流程，本卡保持现有已批准口径。') : line;
    return [/^## (?:本轮任务|规则|交付|依据与审计|依据与边界|交付与受阻处理)$/.test(projected) ? `#### ${projected.slice(3)}` : projected];
  }).join('\n');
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

/**
 * The key set a delivery must actually carry.
 *
 * A role schema states requiredness in one of two shapes: a top-level
 * `required` array, or `anyOf` branches whose `required` arrays differ. DT is
 * the structural case — a conclusive review requires `review_evidence` plus
 * `reviewMode`, a needs-evidence review requires only `review_evidence` — so it
 * carries no top-level `required` at all.
 *
 * Reading `schema.required ?? []` therefore printed `required=[]` for DT: a
 * claim that the delivery may be empty, after which the model delivered no
 * review fields at all. Branch requiredness is **intersected**, not unioned: a
 * key is required only when every branch demands it, because a union would name
 * `reviewMode` as required while a legal needs-evidence delivery omits it.
 */
export function effectiveRequiredKeys(schema: RoleDeliverySchema): string[] {
  const top = schema.required ?? [];
  if (top.length > 0) return [...top];
  const branches = schema.anyOf ?? [];
  if (branches.length === 0) return [];
  const [first, ...rest] = branches;
  return (first?.required ?? []).filter(key => rest.every(branch => (branch.required ?? []).includes(key)));
}

function multiRepoLines(view: RoleContractView): string[] {
  const { additionalRepos, currentAdditionalDeliveries, items } = view.deliveryContext;
  if (!additionalRepos?.length || !['p', 'pt', 'd', 'dt'].includes(view.role)) return [];
  const lines = ['- repoIndex=0 主仓（默认）；附仓按批准顺序，验证项 cwd 相对各自工作树。'];
  // D already receives an authoritative appendix for each of its own anchors.
  if (view.role !== 'd') additionalRepos.forEach((repo, index) => {
    lines.push('- repoIndex=' + (index + 1) + ' ' + repo.repoDir + ' @ ' + repo.targetBranch);
    if (view.role !== 'dt') return;
    const target = reviewDeliveryTarget({ additional_deliveries: currentAdditionalDeliveries }, index + 1);
    lines.push(target ? '  ' + target.worktree + ' @ ' + target.commit : '  缺少交付绑定，先核对 D 回执。');
  });
  for (const item of items) {
    if (item.repoIndex) lines.push('- repoIndex=' + item.repoIndex + ' → ' + item.id);
  }
  return lines;
}

function deliveryKeysLine(schema: RoleDeliverySchema, continuation = false, compact = false): string[] {
  const required = effectiveRequiredKeys(schema);
  const declared = Object.keys(schema.properties ?? {});
  // The long provenance label is a first-card explanation of where the key set
  // comes from. A continuation already read it, so the delta keeps the key set
  // under a two-character label.
  const head = compact
    ? '- 交付键：'
    : '- delivery keys (handoff.metadata; derived from describeRoleDelivery): ';
  // A continuation already carries the contract from the first card: it keeps
  // the required set it has to satisfy and drops the declared tail, which is
  // the optional half of a schema it will not extend mid-run. When the schema
  // states requiredness structurally the required set can be narrower than
  // declared, so the tail is the only place the remaining names appear — the
  // continuation then falls back to the declared names instead of dropping a
  // field the receiver still accepts.
  if (continuation) {
    return [required.length > 0
      ? head + `required=[${required.join(', ')}]`
      : head + `keys=[${declared.join(', ')}]`];
  }
  // An empty effective set must never print as `required=[]`: that reads as
  // "nothing is required" and is exactly the lie DT acted on. The names are
  // still the receiver's validation set, so they print without the `required`
  // claim and the branch structure stays with the descriptor.
  if (required.length === 0) return [head + `keys=[${declared.join(', ')}]`];
  // `declared` stays: it is the single-source proof that the key names come from
  // the descriptor rather than a copied schema blob, and it is what the receiver
  // validates against when an optional field is present.
  // When every declared key is required the two lists are the same set, so the
  // line says so instead of printing the same names twice.
  if (declared.length === required.length && declared.every(name => required.includes(name))) {
    return [head + `required=[${declared.join(', ')}]`];
  }
  // A long declared tail is its own line so neither line crosses the budget.
  return [
    head + `required=[${required.join(', ')}]`,
    `  declared=[${declared.join(', ')}]`,
  ];
}

/**
 * One line per entry.
 *
 * `compact` is the continuation form: it keeps the entry text — which is the
 * fact — and drops the provenance decoration (`[status; producer=…]` and
 * `(id=…)`). Those two parts are a溯源 index, not a task fact: on the first
 * card they let a reader tie a line back to the event stream, but on a
 * continuation they cost 55–70 characters per entry to re-answer a question
 * the first card already answered (measured: dt 6 evidence entries = 876
 * characters, 330 of which were decoration).
 */
function entryLines(entries: readonly ContentEntry[], emptyLabel: string, compact = false, role?: RoleContractRole): string[] {
  if (entries.length === 0) return [`- ${emptyLabel}`];
  // One entry stays one line. Wrapping an entry would split a machine-readable
  // fact (`active policy ref=…`, `plan.items[0].argv=…`) across two lines and
  // change what the line-start parsers see, so long entries are shortened at
  // their source instead of here.
  return entries.map(entry => {
    if (compact) return `- ${entry.text}`;
    if (role === 'd' && entry.status === 'current') {
      if (/^(green|request):/.test(entry.id) && entry.producer === 'system') return `- 系统记录：${entry.text}`;
      if (/^(policy|plan):/.test(entry.id)) return `- [${entry.producer}] ${entry.text}`;
    }
    return `- [${entry.status}; producer=${entry.producer}] ${entry.text} (id=${entry.id})`;
  });
}

/**
 * A revision list as one line.
 *
 * The active/pending revision ledgers are `生效修订：` + `- 无` on a card that
 * never had a revision: two lines and a bullet to say "nothing". On a
 * continuation the ledger only has to answer "did anything change since the
 * last round", so an empty ledger is one short line and a non-empty one lists
 * the change summaries without the per-entry producer/id decoration.
 */
function revisionLine(label: string, entries: readonly ContentEntry[], compact: boolean): string[] {
  if (entries.length === 0) return [label + '无'];
  if (!compact) return [label, ...entryLines(entries, '无')];
  return [label + entries.map(entry => entry.text).join('；')];
}

/**
 * 把枚举明细降级成子项：每个字符都保留，只把「顶层 `- ` 指令条数」降下来。
 *
 * 顶层 bullet 数是 Instruction Stacking 的量化口径（设计文档 §14.2：现状
 * v42/p56/pt55/d49/dt53 → 目标 ≤22）。被降级的是**列表项**（绑定值、依据条目、
 * 条件路由、执行证据、审计条目），它们本来就挂在各自的标签行下面；降成一层
 * 缩进的子项后，模型读到的仍是同一串事实，只是顶层不再有几十条并列指令。
 * 设计文档 §14.2 允许 ≤2 层缩进，这里只加一层。
 */
function asDetails(lines: readonly string[]): string[] {
  // Only the list items are demoted to one indent level. Continuation lines of a
  // multi-line entry stay exactly where the producer put them: V's projection
  // emits machine-readable `key=value` lines (plan.items[0].argv=…) that other
  // components parse from the line start, and indenting them would change their
  // meaning without changing any word.
  //
  // A line that is already close to the 200-character ceiling keeps its
  // position: the demotion is a reading aid, and pushing a fact past the
  // ceiling would cost more than the indent buys.
  return lines.flatMap(line => line.split('\n').map(part => (
    part.startsWith('- ') && part.length + 2 <= 200 ? '  ' + part : part
  )));
}

function issueLines(view: RoleContractView): string[] {
  const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
  const visibleIssues = view.issues.filter(issue => view.scenario !== 'resume' || currentIssueRefs.has(issue.ref));
  const missingCurrentIssueRefs = view.scenario === 'resume'
    ? [...currentIssueRefs].filter(reference => !visibleIssues.some(issue => issue.ref === reference))
    : [];
  if (visibleIssues.length === 0 && missingCurrentIssueRefs.length === 0) {
    return ['- 无当前问题'];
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

/**
 * The last few completion rejections of this same card, newest first.
 *
 * Each line pairs the rule with the step that clears it, because a refusal
 * that only says "rejected" is what sends a role looking for a way around the
 * gate instead of correcting the delivery. Absent history renders nothing:
 * an empty section would invite the model to invent a rejection to explain.
 */
function recentRejectionLines(view: RoleContractView): string[] {
  const rejections = view.recentRejections ?? [];
  if (rejections.length === 0) return [];
  return rejections.flatMap(rejection => {
    const fields = rejection.fields.length > 0 ? rejection.fields.join(', ') : 'none named';
    const line = `- 第 ${rejection.attempt} 次被拒（${rejection.code}）：字段=${fields}；规则=${rejection.rule}；下一步=${rejection.nextAction}`;
    return rejection.historical ? ['历史记录（非本轮结果，旧动作仅供核对）：', line] : [line];
  });
}

function effectiveReferenceLines(view: RoleContractView): string[] {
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
  // Keep the full source references in the audit view. Prioritize explicit
  // lookups over incidental entry sources and never split an ID across lines.
  const prefix = '引用：';
  const labels = new Set<string>();
  const bareIds = new Set(view.issues.map(issue => issue.ref));
  for (const entry of view.basis) {
    if (/^(policy|plan):/.test(entry.id)) bareIds.add(entry.id.slice(entry.id.indexOf(':') + 1));
  }
  for (const reference of [...view.references, ...origins.keys()]) {
    if (!origins.has(reference)) continue;
    const label = reference.replace(/^(?:policy|plan):([^@]+)@.*$/, '$1');
    if (!bareIds.has(label) && !/^(?:task|plan|policy|run|ref|event|spec):./.test(reference)) continue;
    if (!/^[\w:-]+$/.test(label) || prefix.length + label.length > 200) continue;
    labels.add(label);
  }
  const lines: string[] = [];
  for (const label of labels) {
    if (labels.has('task:' + label) || (view.role === 'd' && label.startsWith('plan:') && labels.has(label.slice(5)))) continue;
    const last = lines.length - 1;
    if (last < 0 || lines[last]!.length + 2 + label.length > 200) lines.push(prefix + label);
    else lines[last] += ', ' + label;
  }
  return lines.length ? lines : [prefix + 'none'];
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
function isExpectedAbsentBinding(view: RoleContractView, binding: { name: string; status: string }): boolean {
  if (binding.name === 'publicationCheckpoint' && view.role === 'w3') {
    return view.bindings.some(item => item.name === 'acceptedReview' && item.status === 'bound')
      && view.bindings.some(item => item.name === 'publicationAction' && item.status === 'bound');
  }
  return binding.name === 'activePlan'
    && binding.status === 'missing'
    && ((view.scenario === 'initial' && PLAN_EXPECTED_ABSENT_AT_INITIAL.has(view.role))
      || (view.contractVersion === 'v2' && view.role === 'p'
        && view.bindings.some(item => item.name === 'activePolicy' && item.status === 'bound' && !!item.value)));
}

function bindingLines(
  view: RoleContractView,
  movedNames: ReadonlySet<string> = new Set(),
  compact = false,
  linkReviewRefs = false,
): string[] {
  const bindings = [...view.bindings];
  if (view.role !== 'v' && view.taskId === null) {
    bindings.push({ name: 'taskId', status: 'missing' });
  }
  const visible = bindings.filter(binding => !movedNames.has(binding.name));
  if (visible.length === 0) return bindings.length === 0
    ? ['- bindings=unknown']
    : ['- binding states are summarized in the focus above'];
  const target = linkReviewRefs ? view.deliveryContext.currentTarget : undefined;
  const lines = visible.map(binding => {
    if (binding.status === 'bound' && typeof binding.value === 'string' && binding.value.length > 0) {
      const targetKey = binding.name === 'activePolicy' ? 'policyRef' : binding.name === 'activePlan' ? 'planRef' : undefined;
      const targetRef = targetKey && target?.[targetKey];
      if (targetRef && binding.value === `${targetRef.id}@${targetRef.revision}:${targetRef.digest}`) {
        return `- ${binding.name}=同 currentTarget.${targetKey}`;
      }
      return `- ${binding.name}=${binding.value}`;
    }
    if (binding.status === 'missing') {
      return isExpectedAbsentBinding(view, binding)
        ? `- ${binding.name}=missing (expected at this phase; not a missing-binding fault)`
        : `- ${binding.name}=missing`;
    }
    return `- ${binding.name}=unknown`;
  });
  // Card and delta modes preserve every exact ref on its own readable line.
  // The compatibility facade retains its historical compact presentation.
  if (!compact || linkReviewRefs) return lines;
  const [head, ...rest] = lines;
  return [[head!, ...rest.map(line => line.replace(/^-\s*/, ''))].join('；')];
}

function recoveryLines(view: RoleContractView, focusOwnsFacts = false, retainedCard = false): string[] {
  if (view.scenario !== 'resume' && !view.recovery) return [];
  const recovery = view.recovery;
  if (!recovery) return focusOwnsFacts ? [] : ['- 本次恢复：status=unknown checkpoint=unknown nextAction=unknown'];
  if (retainedCard) {
    // Every recovery field remains in the independently retained current L2.
    // Repeat only the stop fact and human note that frame this turn's action.
    return [
      ...(recovery.runtimeInterruption ? [
        `- 系统中断：code=${recovery.runtimeInterruption.code}; category=${recovery.runtimeInterruption.category}`,
        `- 停因（运行事实）：${recovery.runtimeInterruption.detail}`,
      ] : []),
      ...(recovery.continuationNote ? ['- 人工续跑说明（非授权、非停因、非合同）：' + recovery.continuationNote] : []),
    ];
  }
  const lines = focusOwnsFacts ? [] : [
    `- 本次恢复：status=${recovery.status || 'unknown'} checkpoint=${recovery.checkpoint ?? 'unknown'}`,
    `- nextAction=${recovery.nextAction || 'unknown'}`,
    `- userComment=${recovery.userComment ?? 'unknown'}`,
  ];
  if (recovery.submissionAfterResume) {
    lines.push(recovery.submissionAfterResume === 'observed'
      ? '- 续跑后已发现正式提交调用，按本轮结果或持久化回执对账，调用本身不代表完成。'
      : '- 续跑后尚未观察到正式提交。上轮停因仅供复核，重启不证明已修复。核对当前证据，按本轮门禁结果判断，勿复述旧结论。');
  }
  if (recovery.runtimeInterruption) {
    lines.push(
      `- 系统中断原因（运行事实，独立于人工续跑说明）：code=${recovery.runtimeInterruption.code}; `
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
function currentTargetLines(view: RoleContractView, compact = false): string[] {
  const target = view.deliveryContext.currentTarget;
  if (!target) return [];
  // The target owns the exact refs. Identical active bindings in L2/L3 point
  // here; a binding that differs, is missing or is unknown stays independent.
  if (compact) {
    // One line instead of five, with the field names a resumed role still has to
    // quote back: the target task, the two refs it was bound to, and the digest
    // (or the reason there is none). The prose around each field — `kind=`,
    // `(plan review target carries no code digest)` — is a first-card
    // explanation of the field, not a fact the continuation acts on.
    const kind = view.role === 'pt' ? 'plan' : 'delivery';
    const digest = typeof target.codeDigest === 'string' && target.codeDigest.length > 0
      ? target.codeDigest : 'none';
    return ['- currentTarget.kind=' + kind + '; currentTarget.taskId=' + target.taskId
      + '; currentTarget.policyRef=' + target.policyRef.id + '@' + target.policyRef.revision + ':' + target.policyRef.digest
      + '; currentTarget.planRef=' + target.planRef.id + '@' + target.planRef.revision + ':' + target.planRef.digest
      + '; currentTarget.codeDigest=' + digest];
  }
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
  '- 在当前会话工作目录（即链工作区）下的 openspec/changes/变更名 目录创建 OpenSpec 变更包：artifacts_path 使用该目录绝对路径；checklist_contract.artifactsPath 使用相同路径，tasksPath 使用该目录下 tasks.md 的绝对路径。',
  '- 有行为层面的新增/修改时，在 `proposal.md` 的 `## Capabilities` 列清楚 New Capabilities / Modified Capabilities；每个 capability 对应一个变更目录内的 `{artifacts_path}/specs/{capability-path}/spec.md`。',
  '- 新 capability 使用稳定、聚焦的 kebab-case 路径；`spec.md` 采用 `# Spec Delta`、`## Purpose`、`## ADDED Requirements` 结构。Purpose 写清能力用途；按 OpenSpec strict 校验口径保持 1–2 句且不少于 50 字符。',
  '- 修改已有 capability 时复用 `openspec/specs/` 中的准确路径，在 `## MODIFIED Requirements` 放入完整更新后的 Requirement 块；计划阶段只写当前 `openspec/changes/{change_name}/`；全局 `openspec/specs/` 的同步在归档采纳阶段由项目流程完成。',
  '- 先读目标仓库 `openspec/config.yaml` 与相关现有 spec，按项目 `rules.specs` 执行；若没有 OpenSpec CLI/套件或配置，仍按 OpenSpec 内置 `spec-driven` Markdown 格式手写，不安装或依赖 CLI。',
  '- 每个 `### Requirement:` 用 `SHALL` / `MUST` 描述外部可观察行为，并至少有一个可验证的 `#### Scenario:`。遵循项目要求的完整 **GIVEN / WHEN / THEN**；每个 Requirement 至少覆盖一个正常场景和一个异常/边界场景，预期结果必须明确可验收。',
  '- 审查/验收要能对账：proposal capability、spec Requirement、design 决策与 tasks 验证项相互对应；保留项目已有 review 与 TDD 标准。spec 写行为 WHAT，实现步骤 HOW 放 design.md / tasks.md；纯实现改动只写实现步骤，行为有变化时才写 Requirement。',
  '- 若交付 `execution_plan.items[].targetIds`，每个 target id 必须逐字出现在 `tasks.md` 的对应章节标题或 `dsh-task` 条目正文；只出现在其他文档或非任务段落不算覆盖。',
  '- `execution_plan.items[].targetIds` 必须使用当前批准策略中的目标 ID；任务细分编号只用于定位，targetIds 仍填策略目标。按批准策略的 layer、method 和 gap 填写。',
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
  '- 在执行 worktree 的计划副本中勾选已完成的 tasks.md 条目并随实现提交；若该文件是新增文件，在 changed_files 中列出其仓库相对路径。',
  '- 需要委派时按交付 schema 的 `delegation` 结构给出包、归属与尝试记录；委派不改变本卡权限；需要额外权限的步骤由本卡自己执行，子代理按本卡权限运行。',
  '- 本节是稳定角色规则：续跑增量不再重复；本轮任务正文里独有的事实仍需在交付中体现。',
].join('\n');

/**
 * D 的工作树范围规则：跨卡不变（每张 D 卡都一样），属于 L1 静态层。
 *
 * 它原来挂在每张卡的交付锚点附录里，等于每轮重发一条与本卡无关的规则；
 * 移到静态层后模型照样在系统提示里拿到这条禁令，而 L2 只留本卡事实
 * （repoDir / worktreeDir / branch / baseSha 仍在锚点里）。
 */
export const D_WORKTREE_SCOPE_RULE = '- 编辑、测试、Git 操作仅限绑定工作树；不得创建、选择或报告其他工作树。逐仓使用对应 worktreeDir，命令指定 workdir 或 git -C，验证 cwd 相对该仓。';

/**
 * The identity line names the three values that actually vary per card:
 * role, taskId, scenario. `kernel` and `phase` repeat the role for six of the
 * seven roles and `contractVersion` is `v2` on every v2 chain, so they only
 * appear when they deviate from those defaults.
 */
const DEFAULT_CONTRACT_VERSION = 'v2';
function identityLine(role: string, kernel: string, taskId: string, version: string, scenario: string): string {
  const parts = [role, taskId, scenario];
  if (kernel !== role) parts.push('kernel=' + kernel);
  if (version !== DEFAULT_CONTRACT_VERSION) parts.push('contractVersion=' + version);
  return '- ' + parts.join(' · ');
}

export interface RoleContractRenderOptions {
  /** True for a followup round on the same card: stable blocks are not replayed. */
  resume?: boolean;
  /** Authoritative task facts supplied only by the V2 dispatcher path. */
  task?: Pick<Task, 'title' | 'body' | 'status'>;
  /** Persisted D execution anchor; required by the V2 anchor protocol. */
  dAnchor?: { repoDir: string; worktreeDir: string; branch: string; baseSha: string };
  /** Delta only: the complete current card is independently verified on the request surface. */
  retainedCard?: true;
  /** Required Host snapshot will provide these exact facts before request admission. */
  snapshotCard?: true;
}

export interface RoleContractRenderResult {
  readonly text: string;
  readonly emittedKinds: readonly LineKind[];
  readonly droppedKinds: readonly LineKind[];
  readonly duplicates: readonly LineKind[];
}

/**
 * 渲染模式，对应三层提示词架构（§5.2）：
 *
 * - `full`：兼容门面。逐字保持拆分前的输出与 `emittedKinds` 记账，既有调用方与
 *   测试零改动；它不是任何一条生产路径。
 * - `card`：本卡事实（L2）。只发 `layer==='card'` 的 kind——本卡的焦点、依据、
 *   绑定、交付、问题与拒绝。跨卡不变的规则不重复。
 * - `static`：跨卡规则（L1）。只发 `layer==='static'` 的 kind——角色稳定规则、
 *   条件路由与心跳。这份文本在一张卡内不变，注册进 system prompt 后每轮复用。
 *
 * 三种模式共用同一张 `LINE_RULES` 表、同一个 `emit()` 记账：模式只决定「哪些
 * kind 参与本次渲染」，不决定「某个 kind 属于哪一层」。
 */
export type ContractRenderMode = 'full' | 'card' | 'static' | 'delta';

/**
 * Whether a render mode owns a kind's layer.
 *
 * `full` is the legacy facade: it emits every layer so its output and its
 * `emittedKinds` ledger stay byte-identical to the pre-split renderer.
 */
/**
 * Kinds whose text is a function of the card, not of the role.
 *
 * The rule table classifies `condition-routes` as a cross-card rule, which is
 * true of its *nature* ("if this is hit, report the facts") but not of its
 * text: the rendered line names the reason codes this card can actually hit,
 * and its fallback branch asserts "no hit constraint". Registering that text in
 * the card-invariant layer would cache one card's route set into every card of
 * the role and, on a card with no routes, assert a global falsehood from the
 * system prompt. So this one kind renders with the card (and with the delta,
 * which needs the reason-code vocabulary) whatever the table says.
 */
const CARD_TEXT_KINDS: ReadonlySet<LineKind> = new Set<LineKind>([
  'condition-routes',
  // W3 的 fail-closed 提示只在命中 `publication-blocked` 路由时出现，而静态层
  // 拿不到本卡路由（它只按角色渲染）。放进 L1 会让它永远为空，等于删掉这条
  // 安全提示；因此按「性质跨卡、文本是本卡事实」处理，留在卡层。
  'stable-w3-failclosed',
]);

/**
 * Whether a mode renders a kind, given the layer the rule table assigns it.
 *
 * - `full` admits every layer: it is the pre-split composite, and its own
 *   `continuation ? [] : …` guards already keep cross-card rules off a
 *   continuation. Filtering by layer here would change `emittedKinds` for the
 *   existing callers that the compatibility facade must not disturb.
 * - `card` and `delta` never admit the static layer: L1 is registered in the
 *   system prompt for the whole card, so re-sending it in the turn message pays
 *   for the same text twice.
 * - `static` admits only the static layer.
 *
 * `CARD_TEXT_KINDS` overrides the table for the one kind whose *nature* is a
 * cross-card rule but whose *text* is a card fact.
 */
function modeAdmitsLayer(mode: ContractRenderMode, layer: InjectionLayer, kind: LineKind): boolean {
  if (CARD_TEXT_KINDS.has(kind)) return mode !== 'static';
  if (mode === 'full') return true;
  return mode === 'static' ? layer === 'static' : layer !== 'static';
}

function renderContract(
  view: RoleContractView,
  options: RoleContractRenderOptions,
  mode: ContractRenderMode,
): RoleContractRenderResult {
  const effective = effectiveScenario(view.scenario, options.resume);
  const renderView = view.contractVersion === 'v2' ? { ...view, scenario: effective } : view;
  // The static layer is the card-invariant half of the contract: it renders the
  // same text on the first card and on a continuation, which is what makes it
  // cacheable in the system prompt. It therefore renders in its first-card form
  // regardless of the incoming scenario. A delta is always a continuation.
  const continuation = mode === 'static' ? false : effective === 'resume' || mode === 'delta';
  // Rendering L2 again restores card facts without changing the real scenario.
  // A reopened card still needs its interruption and continuation note.
  const replayCardFacts = mode === 'card' && continuation;
  const cardDetail = !continuation || replayCardFacts;
  const allowed = replayCardFacts
    ? new Set([...allowedKinds(view.role, 'initial'), ...allowedKinds(view.role, effective)])
    : allowedKinds(view.role, effective);
  const retainedDelta = mode === 'delta' && (options.retainedCard === true || options.snapshotCard === true);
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
    // The layer filter is applied on top of the cell filter: a mode selects the
    // layer it owns, never a second copy of the table.
    if (!modeAdmitsLayer(mode, layerOf(kind) ?? 'card', kind)) {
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
  const missingBindings = renderView.bindings.some(binding => binding.status === 'missing' && !isExpectedAbsentBinding(renderView, binding))
    || (renderView.role !== 'v' && renderView.taskId === null);

  const task = options.task && renderView.contractVersion === 'v2' && (renderView.role === 'p' || renderView.role === 'pt')
    ? { ...options.task, body: projectPTaskBody(options.task.body, renderView.role) } : options.task;
  const focusProjection = projectPromptFocus(renderView, task && renderView.contractVersion === 'v2'
    ? { task, effectiveScenario: effective, ...(options.dAnchor ? { dAnchor: options.dAnchor } : {}) }
    : undefined);
  const movedTaskEntries = new Set(focusProjection.movedTaskEntryIds);
  const movedBindings = new Set(focusProjection.movedBindingNames);
  const evidenceBindings = focusProjection.evidenceBindingLines ?? [];
  const remainingTaskEntries = renderView.task.filter(entry => !movedTaskEntries.has(entry.id));
  const taskDetails = remainingTaskEntries.length > 0
    ? entryLines(remainingTaskEntries, 'task=unknown')
    : options.task && renderView.contractVersion === 'v2' ? [] : entryLines([], 'task=unknown');
  // The task body is quoted verbatim: it is the card author's own text and it
  // may contain fenced blocks whose exact shape is part of the request. It is
  // therefore never re-indented or re-wrapped.
  const bodyLine = options.task && renderView.contractVersion === 'v2'
    ? [`- 当前任务 body（${renderView.role === 'p' || renderView.role === 'pt' ? '建卡时任务说明；当前状态和合同以系统信息为准' : '权威快照'}）：` + (task?.body || 'unknown (empty in current Task snapshot)')]
    : [];
  const taskSection = [
    // The identity line stays on a continuation: it names the role and the card
    // this turn is about, which is a business fact the resumed role needs, not
    // machine bookkeeping.
    //
    // Retained deltas are the exception: that shape is only legal when the
    // request independently carries the complete current card (the retained
    // snapshot / the required Host snapshot), which already names role, card and
    // scenario. Repeating it in the delta would state one fact twice in the same
    // request and inflate the machine-transcription share, so the authoritative
    // snapshot owns identity there instead.
    ...emit('identity', retainedDelta ? [] : [identityLine(renderView.role, kernel, taskId, version, scenario)]),
    // The focus heading is a first-card landmark: a delta is one flat block whose
    // first four bullets already are the focus, and re-announcing it costs a line
    // per card while adding nothing a resumed role has to act on.
    ...emit('focus', retainedDelta
      ? [
        '- 状态：Task.status=' + (task?.status || 'unknown'),
        ...promptFocusLines({ ...focusProjection, facts: focusProjection.facts.filter(fact => fact.label === '下一步') }),
        options.snapshotCard
          ? '- 本轮只做：先读本请求中最后一条系统卡事实快照（dsh-swarm:retained-card-context），按其目标、绑定、边界与交付要求行动；更早的快照已过期，事实缺失则停止并报告。'
          : '- 已知：当前完整卡事实已核验留存；按其目标、绑定、边界和交付要求行动。',
      ]
      : mode === 'delta' ? promptFocusLines(focusProjection) : ['### 本轮焦点', ...promptFocusLines(focusProjection)]),
    // The subsection heading is a first-card convenience: on a continuation the
    // focus already states the objective, so the heading only re-announces the
    // section. The authoritative body line itself stays — a resumed role whose
    // context was compacted cannot re-read the card body from anywhere else.
    ...emit('task-entries', retainedDelta ? [] : options.task && renderView.contractVersion === 'v2'
      ? [...(continuation ? [] : ['### 当前任务详细上下文']), ...asDetails(taskDetails), ...bodyLine]
      : asDetails(taskDetails)),
    ...emit('recovery', recoveryLines(renderView, Boolean(options.task && renderView.contractVersion === 'v2' && continuation), retainedDelta)),
    ...(renderView.role === 'p' && continuation && effective === 'resume' && renderView.contractVersion === 'v2'
      ? ['- 续跑：先核对现有产物和当前批准目标，再按 completion descriptor 与最近预检结果修正候选并 dryRun；预检通过不等于已交付。'] : []),
  ];

  // A continuation names the issue state in one line instead of a heading plus a
  // bullet: `当前问题：无当前问题` is two lines and a repeated word to say "nothing".
  const issueBody = issueLines(renderView);
  const basisSection = [
    // The review target is the pair of versioned refs (policy/plan) plus the code
    // digest the receiver validates against. Those are the evidence this delivery
    // is judged by, so they print here, under `## 依据与审计`, not among the work
    // this card asks for. One line: the five `currentTarget.*=` lines spent four
    // extra lines re-printing field names the values already identify.
    // Field-per-line on purpose: the compact form would put two 64-hex digests on
    // one line and break the 200-character ceiling. Only the section moves.
    ...emit('current-target', retainedDelta ? [] : currentTargetLines(renderView)),
    ...emit('basis-upstream', cardDetail ? ['有效上游：', ...asDetails(entryLines(renderView.upstream, 'upstream=unknown'))] : []),
    ...emit('basis-entries', cardDetail ? ['依据：', ...asDetails(entryLines(renderView.basis, 'basis=unknown', false, renderView.role))] : []),
    ...emit('basis-references', cardDetail ? refs : []),
    ...emit('current-issues', continuation
      ? [issueBody.length === 1 && issueBody[0] === '- 无当前问题'
        ? '当前问题：无'
        : '当前问题：' + issueBody.map(line => line.replace(/^-\s*/, '')).join('；')]
      : (issueBody.length === 1 && issueBody[0] === '- 无当前问题'
        ? ['当前问题：无']
        : ['当前问题：', ...issueBody])),
    // Rejection history is a card fact, so it survives on a continuation: a
    // resumed role that cannot see why it was refused repeats the same
    // delivery. It costs nothing when the card was never rejected.
    ...emit('recent-rejections', (renderView.recentRejections ?? []).length > 0
      ? ['最近被拒：', ...recentRejectionLines(renderView)]
      : []),
    ...emit('bindings', retainedDelta ? [] : continuation
      ? asDetails([...bindingLines(renderView, movedBindings, true, mode !== 'full'), ...evidenceBindings])
      : ['绑定：', ...asDetails([...bindingLines(renderView, movedBindings, false, mode !== 'full'), ...evidenceBindings])]),
    // An unchanged revision ledger answers "did anything change since the last
    // round" in one line; a heading plus `- 无` twice spends four lines on it.
    ...emit('active-revisions', retainedDelta ? [] : revisionLine('生效修订：', renderView.revisions.active, continuation)),
    ...emit('pending-revisions', retainedDelta ? [] : revisionLine('待落实修订：', renderView.revisions.pending, continuation)),
  ];

  // 守卫行仍按原 :319-321 unshift 进 routeLines，保证 heading → guard → routes 的输出顺序逐字不变。
  // A route names its condition once. When the reason code repeats the
  // condition verbatim, printing both spent ~45 characters per route on the
  // same token; the shared reporting rule lives in the section heading.
  // A continuation delta carries the machine vocabulary of the hit routes, not
  // the full next-action prose: the first card already stated it, and every
  // route repeats the same "report the facts, the service decides" instruction.
  // A continuation names the hit-route vocabulary only: the next-action prose
  // is a first-card rule, and `owner=` is the one machine field a resumed role
  // still needs to know who resolves it.
  const routeOwners = [...new Set(renderView.errorRoutes.map(route => route.owner))];
  // The route vocabulary is `reasonCode`; `condition` is the internal trigger
  // name and repeated it on every line for ~45 characters that carried no
  // decision. The owner is stated once in the heading and only repeated on a
  // route whose owner differs from the rest.
  const sharedOwner = routeOwners.length === 1 ? routeOwners[0]! : '';
  const routeHeading = '条件路由（仅命中时生效' + (sharedOwner ? '；owner=' + sharedOwner : '') + '）：';
  // Each route stays framed as conditional ("only when hit"), because a route is
  // a trigger, never a statement about the current state. `reasonCode` is the
  // machine field both the first card and the continuation delta must carry.
  const routeLines = renderView.errorRoutes.length > 0
    ? !cardDetail
      // A delta states the hit-route vocabulary in one line. `owner=` and the
      // "report the facts, the service decides" rule are first-card prose: the
      // resumed role read them one round earlier and re-reading them costs a
      // line per card without changing a single decision.
      // One `reasonCode=` names the whole vocabulary: repeating the field name
      // per route cost 11 characters per route and carried no extra decision.
      ? ['- 命中即如实报告（服务端判定）：reasonCode='
        + renderView.errorRoutes.map(route => route.reasonCode).join(', ')]
      : renderView.errorRoutes.map(route => {
        const code = mode === 'full' ? '仅当命中 reasonCode=' + route.reasonCode + ' 时才生效' : 'reasonCode=' + route.reasonCode;
        return '- ' + code + (route.owner === sharedOwner ? '' : '（owner=' + route.owner + '）') + '：' + route.nextAction;
      })
    : [missingBindings
      ? '- 当前无命中约束；绑定状态见上方「绑定：」，缺失项按该状态如实报告'
      : '- 当前无命中约束；绑定完整'];
  if (missingBindings) {
    // The prohibition alone gave the role nowhere to go: keep it, and name the
    // one action that is allowed (report the state, let a human or the service
    // supply the binding).
    routeLines.unshift('- 缺少必要绑定时不得猜值；按「绑定：」里的状态如实报告缺失项，缺的绑定由人工或系统补齐');
  }
  const assessment = renderView.deliveryContext.packageAssessmentCheck;

  // Stable role rules and the heartbeat are cross-card rules, not delivery
  // instructions: their text belongs to `## 规则`. `ruleLine()` keeps each
  // emit() call at its original position in the sequence, so `emittedKinds`
  // and the duplicate ledger are identical to the pre-rename renderer.
  const ruleSection: string[] = [];
  const ruleLine = (kind: LineKind, lines: readonly string[]): string[] => {
    ruleSection.push(...emit(kind, lines));
    return [];
  };

  if (renderView.role !== 'v' && !continuation) {
    ruleLine('role-goal', [GOAL_BLOCK[renderView.role]]);
  }

  const shapeLine = describeDeliveryShape(descriptor.examples[0] ?? {});
  // D always checks plan coverage. Its long, invariant gloss fits alongside
  // the static delivery guidance. Conditional rules stay with the card.
  const { ruleIds } = descriptor;
  const staticCoverage = renderView.role === 'd' && ruleIds.includes('plan-coverage');
  const deliverySection = [
    ...emit('delivery-entries', !retainedDelta && renderView.delivery.length > 0
      ? asDetails(entryLines(renderView.delivery, 'delivery=unknown', continuation, renderView.role))
      : []),
    ...emit('delivery-mount', cardDetail ? [renderView.contractVersion === 'v2' && (renderView.role === 'p' || renderView.role === 'pt')
      ? `- 交付对象挂载位置：handoff.${descriptor.mount} 的**顶层键**（格式以 kanban_completion_descriptor 为准）`
      : describeDeliveryMount(descriptor.mount)] : []),
    // The key list stays: it is the receiver's validation set, and a role whose
    // optional keys differ from its required ones needs both halves. It renders
    // in one line when the two sets are identical instead of printing the same
    // names twice (v/p/w2 lost 100–145 chars each that way).
    ...emit('delivery-keys', retainedDelta ? [] : deliveryKeysLine(descriptor.schema, !cardDetail,
      replayCardFacts || mode === 'delta' || (mode === 'card' && (renderView.role === 'd' || renderView.role === 'pt')))),
    ...(renderView.contractVersion === 'v2' && renderView.role === 'pt' && cardDetail
      ? ['- PT 必须提交 review_evidence，以及 artifacts_path 或 reviewPage 其中一项。评审开始时已绑定的目标由系统提供；目标变化必须重新评审。'] : []),
    ...emit('delivery-entries', cardDetail && !retainedDelta ? multiRepoLines(renderView) : []),
    ...emit('shape-example', cardDetail ? [shapeLine] : []),
    ...emit('delivery-rules', cardDetail ? [
      '- delivery rules: ' + (ruleIds.length === 0 ? 'none applicable' : mode === 'full'
        ? ruleIds.map(id => id + '（' + DELIVERY_RULE_GLOSS[id] + '）').join('；')
        : ruleIds.join(', ')),
      // Match the order of the ID list even when the first gloss is cached.
      ...(mode === 'card' ? ruleIds.flatMap((id, index) => staticCoverage && id === 'plan-coverage'
        ? [] : [(index + 1) + '. ' + DELIVERY_RULE_GLOSS[id]]) : []),
    ] : []),
    ...(mode === 'static' && staticCoverage ? ['1. plan-coverage：' + DELIVERY_RULE_GLOSS['plan-coverage']] : []),
    ...(mode !== 'card' && renderView.contractVersion === 'v2' && renderView.role !== 'v' && !continuation
      ? ['- 正式完成成功后，在当前对话自然说明结果、证据和下一步，使用中学生能理解的语言；后续问题可继续回答，完成任务卡不结束对话。'] : []),
    // Routes are cross-card rules ("if X is hit, report it and stop"), not
    // delivery instructions: they belong to `## 规则`. They stay on a
    // continuation too — `reasonCode` is the only machine vocabulary the role
    // has for a hit route, so dropping it would leave a resume without it.
    ...ruleLine('condition-routes', retainedDelta ? [] : [routeHeading, ...asDetails(routeLines)]),
    ...emit('dt-package-assessment', renderView.role === 'dt' && cardDetail ? [
      '',
      '### DT package assessment check',
      ...asDetails([
        '- declared package count=' + (assessment?.count ?? 'unknown') + '; basis=' + (assessment?.basis ?? 'unknown'),
        ...(assessment && assessment.sourceRefs.length > 0
          ? assessment.sourceRefs.map(reference => '- source ref=' + reference)
          : ['- source refs=unknown']),
        ...(assessment?.count === null || !assessment
          ? ['- verify package count from the current plan and implementation evidence; never infer it from task counts.']
          : []),
      ]),
    ] : []),
    // Stable role rules are not part of a delta: the module's own rule says a
    // continuation does not repeat them, and repeating them cost p 1377 chars
    // (its resume was 97% of the first card).
    ...ruleLine('stable-p', renderView.role === 'p' && !continuation ? ['', P_OPENSPEC_DELTA_GUIDANCE] : []),
    ...ruleLine('stable-pt', renderView.role === 'pt' && !continuation ? ['', PT_OPENSPEC_DELTA_REVIEW] : []),
    ...ruleLine('stable-d', renderView.role === 'd' && !continuation ? ['', D_PACKAGE_DELEGATION_RULE, D_WORKTREE_SCOPE_RULE] : []),
    ...emit('stable-w3-failclosed',
      !retainedDelta && renderView.role === 'w3' && renderView.errorRoutes.some(route => route.condition === 'publication-blocked')
        ? ['', '### W3 publication fail-closed'] : []),
    ...emit('stable-w2-w3-publication', (renderView.role === 'w2' || renderView.role === 'w3') && !continuation ? [
      '',
      '### Publication tool',
      '- 首发可用 kanban_complete 带 content 和空 metadata 一次发布并完成。已发布则省略 content。独立发布仍用受绑定发布工具；page_path、kb_url、digest 只取工具回执值。',
    ] : []),
  ];

  // Heartbeat is emitted last, exactly where it used to be.
  ruleLine('heartbeat', continuation ? [] : heartbeatGuidanceSection(view.role));

  if (mode === 'delta') {
    const lines = [...taskSection, ...ruleSection, ...deliverySection, ...basisSection];
    const text = [options.snapshotCard && effective !== 'resume' ? '## 本轮行动' : '## 续跑', ...lines.filter(line => line.trim().length > 0)].join('\n');
    return { text, emittedKinds, droppedKinds, duplicates };
  }

  // Keep the full card landmarks, but omit sections with no content.
  const text = ([
    ['## 本轮任务', taskSection],
    ['## 规则', ruleSection],
    ['## 交付', deliverySection],
    ['## 依据与审计', basisSection],
  ] as const)
    .filter(([, lines]) => lines.some(line => line.trim().length > 0))
    .map(([heading, lines]) => [heading, ...lines, ''].join('\n'))
    .join('\n')
    .trimEnd();
  return { text, emittedKinds, droppedKinds, duplicates };
}

/**
 * The card-independent view the static layer renders from.
 *
 * A static layer may not read a card: if it did, the text would differ per card
 * and could no longer be registered once in the system prompt. So the static
 * render gets a view whose card-scoped collections are empty and whose only
 * meaningful field is the role. `describeRoleDelivery` still needs a
 * well-formed delivery context (D/DT reject an empty item list), so one
 * placeholder item satisfies the descriptor's shape; no card fact reaches the
 * rendered text because every kind that reads one is filtered out by layer.
 */
const STATIC_PLACEHOLDER_ITEM: VerificationItem = {
  id: 'static-placeholder',
  obligationIds: [],
  targetIds: [],
  method: 'automated',
  layer: 'unit',
  runner: null,
  argv: [],
  cwd: '.',
  sourceRefs: [],
  selection: { kind: 'patterns', values: [] },
  expectedAssertions: [],
  evidenceRequirements: [],
  gapId: null,
};

function staticViewFor(role: RoleContractRole): RoleContractView {
  return {
    role,
    scenario: 'initial',
    chainId: 'static',
    taskId: null,
    contractVersion: 'v2',
    task: [],
    basis: [],
    delivery: [],
    upstream: [],
    references: [],
    issues: [],
    bindings: [],
    errorRoutes: [],
    recovery: null,
    revisions: { active: [], pending: [] },
    deliveryContext: { phase: role, items: [STATIC_PLACEHOLDER_ITEM], featurePushRequired: false },
    recentRejections: [],
  };
}

/** 兼容门面：拆分前的单入口渲染，逐字保持既有输出与 `emittedKinds` 记账。 */
export function renderRoleContractDetailed(
  view: RoleContractView,
  options: RoleContractRenderOptions = {},
): RoleContractRenderResult {
  return renderContract(view, options, 'full');
}

/**
 * L1：跨卡规则（static 层）。
 *
 * 输入只有角色名，因此同一角色在一张卡的每一轮都渲染出逐字相同的文本——
 * 这正是它能注册进 system prompt 并被前缀缓存复用的前提。它不含任何卡事实：
 * 目标、状态、交付键、绑定、修订、条件路由的**具体** reasonCode 都不在这里。
 */
export function renderRoleContractStatic(role: RoleContractRole): string {
  return renderContract(staticViewFor(role), {}, 'static').text;
}

/**
 * L2：本卡事实（card 层）。
 *
 * 首轮投递：身份、焦点、任务正文、评审目标、交付键、绑定、修订与拒绝历史。
 * 跨卡规则不重复——它们在 L1 里。
 */
export function renderCardFacts(view: RoleContractView, options: RoleContractRenderOptions = {}): string {
  return renderContract(view, options, 'card').text;
}

/**
 * L3：续跑增量（delta 层）。
 *
 * 只发「本卡这次变了、或必须重述才能行动」的最小充分事实：身份、焦点
 * （目标/状态/下一步/边界）、评审目标、交付键、当前问题、最近被拒、绑定、
 * 修订变更、条件路由的 reasonCode 词汇。不发首卡已发的跨卡规则，也不发
 * 溯源装饰（entry id / producer 标记）。
 */
export function renderTurnDelta(view: RoleContractView, options: RoleContractRenderOptions = {}): string {
  if (options.snapshotCard) return renderSnapshotAction(view, options);
  return renderContract(view, { ...options, resume: true }, 'delta').text;
}

/** Action only; the required Host snapshot is checked on the frozen request. */
export function renderSnapshotAction(view: RoleContractView, options: RoleContractRenderOptions = {}): string {
  return renderContract(view, { ...options, snapshotCard: true }, 'delta').text;
}

export function renderRoleContract(view: RoleContractView, options: RoleContractRenderOptions = {}): string {
  return renderRoleContractDetailed(view, options).text;
}
