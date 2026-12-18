import type { Task } from '../domain/types.js';
import type { RoleContractView } from '../domain/role-contract.js';

export interface PromptFocusFact {
  readonly label: '目标' | '状态' | '下一步' | '边界';
  readonly text: string;
  readonly sourceRefs: readonly string[];
  readonly sourceFields?: readonly string[];
  readonly lineParts?: readonly string[];
}

export interface PromptFocusProjection {
  readonly facts: readonly PromptFocusFact[];
  readonly movedTaskEntryIds: readonly string[];
  readonly movedBindingNames: readonly string[];
  /**
   * Evidence bindings that are not focus facts: the persisted D execution
   * anchor. They render under `## 依据与审计` beside `绑定：`, because a worktree
   * path and a base sha are what the delivery is judged against, not work the
   * card asks for. Names already bound with the same value are dropped here so
   * one fact never prints twice.
   */
  readonly evidenceBindingLines?: readonly string[];
}

export interface PromptFocusContext {
  readonly task: Pick<Task, 'title' | 'body' | 'status'>;
  readonly effectiveScenario: RoleContractView['scenario'];
  readonly dAnchor?: { repoDir: string; worktreeDir: string; branch: string; baseSha: string };
}

const FOCUS_BINDINGS = new Set([
  'targetBranch', 'branch', 'worktreeDir', 'environment', 'pagePath', 'kbUrl', 'publicationAction',
  'currentPhase', 'nextAssignee', 'nextMode', 'reviewMode',
]);

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(value => typeof value === 'string' && value.trim().length > 0))];
}

function issueState(view: RoleContractView, scenario: RoleContractView['scenario'] = view.scenario): { text: string; refs: string[] } {
  const currentRefs = new Set(view.recovery?.currentIssueRefs ?? []);
  const issues = scenario === 'resume'
    ? view.issues.filter(issue => currentRefs.has(issue.ref))
    : view.issues;
  const missingCurrentRefs = scenario === 'resume'
    ? [...currentRefs].filter(ref => !issues.some(issue => issue.ref === ref))
    : [];
  const counts = {
    open: issues.filter(issue => issue.status === 'open').length,
    resolved: issues.filter(issue => issue.status === 'resolved').length,
    unknown: issues.filter(issue => issue.status === 'unknown').length + missingCurrentRefs.length,
  };
  const issueText = counts.open === 0 && counts.resolved === 0 && counts.unknown === 0
    ? ''
    : '; issues open=' + counts.open + '; resolved=' + counts.resolved + '; unknown=' + counts.unknown;
  return {
    text: issueText,
    refs: unique([
      ...issues.flatMap(issue => [issue.ref, ...(issue.sourceRefs ?? [])]),
      ...missingCurrentRefs,
    ]),
  };
}

function bindingFactLines(view: RoleContractView): { lines: string[]; names: string[] } {
  const bindings = [...view.bindings];
  if (view.role !== 'v' && view.taskId === null) bindings.push({ name: 'taskId', status: 'missing' });
  const focused = bindings.filter(binding => FOCUS_BINDINGS.has(binding.name) || binding.status !== 'bound');
  const lines = focused.map(binding => {
    if (binding.status === 'bound' && typeof binding.value === 'string' && binding.value.length > 0) {
      return binding.name + '=' + binding.value;
    }
    return binding.name + '=' + binding.status;
  });
  // 边界行只放本卡事实：条件路由清单与 d 的执行锚点。三句通用约束
  // （unknown 保持显式 / PT-DT 按 currentTarget 复核 / d 不切换 worktree）
  // 是稳定角色规则，已经各自在「规则」与「条件路由」里有一条可执行版本；
  // 在这里再抄一遍，等于让每条事实行都背一段 200+ 字符的样板。
  return { lines, names: focused.map(binding => binding.name) };
}


function currentTaskRef(view: RoleContractView): string[] {
  return view.taskId ? [`task:${view.taskId}`] : [];
}

function firstTaskBodyContent(body: string): string | null {
  const line = body.split(/\r?\n/)
    .map(value => value.trim())
    .find(value => value.length > 0
      && !/^#{1,6}\s/.test(value)
      && !value.startsWith('<!--')
      && !/^TARGET_(?:REPO|BRANCH)=/.test(value));
  if (!line) return null;
  const characters = [...line];
  return characters.length > 240 ? characters.slice(0, 240).join('') + '…' : line;
}

function contextBindingFactLines(
  view: RoleContractView,
  context: PromptFocusContext,
): { lines: string[]; names: string[]; evidence: string[] } {
  const bindings = [...view.bindings];
  if (view.role !== 'v' && view.taskId === null) bindings.push({ name: 'taskId', status: 'missing' });
  const anchor = context.dAnchor;
  const anchorPairs = view.role === 'd' ? ([
    ['repoDir', anchor?.repoDir ?? 'unknown'], ['worktreeDir', anchor?.worktreeDir ?? 'unknown'],
    ['branch', anchor?.branch ?? 'unknown'], ['baseSha', anchor?.baseSha ?? 'unknown'],
  ] as const) : [];
  const focused = bindings.filter(binding =>
    FOCUS_BINDINGS.has(binding.name) || binding.status !== 'bound');
  const expectedPlan = (context.effectiveScenario === 'initial' && (view.role === 'p' || view.role === 'pt'))
    || (view.contractVersion === 'v2' && view.role === 'p'
      && view.bindings.some(binding => binding.name === 'activePolicy' && binding.status === 'bound' && !!binding.value));
  const lines = focused.map(binding => {
    if (binding.status === 'bound' && typeof binding.value === 'string' && binding.value.trim().length > 0) {
      return binding.name + '=' + binding.value;
    }
    if (binding.name === 'activePlan' && binding.status === 'missing' && expectedPlan) {
      return 'activePlan=missing (expected at this phase; not a missing-binding fault)';
    }
    return binding.name + '=' + (binding.status === 'bound' ? 'unknown' : binding.status);
  });
  // The D execution anchor is evidence for this delivery, not work this card
  // asks for: it renders under `## 依据与审计` beside `绑定：`. Keeping it here
  // spent four of the six bullets `## 本轮任务` is allowed to have on facts a
  // resumed D already read one round earlier. A binding that already carries the
  // same name and value owns the fact, so the anchor does not repeat it.
  const evidence = anchorPairs
    .filter(([name, value]) => !bindings.some(binding =>
      binding.name === name && binding.status === 'bound' && binding.value === value))
    .map(([name, value]) => '- ' + name + '=' + (value.trim() || 'unknown'));
  const nonExactPresentationNames = new Set(bindings.filter(binding => binding.status === 'bound'
    && typeof binding.value === 'string' && binding.value.length > 0 && binding.value.trim().length === 0)
    .map(binding => binding.name));
  const nameCounts = new Map<string, number>();
  for (const binding of bindings) nameCounts.set(binding.name, (nameCounts.get(binding.name) ?? 0) + 1);
  const movedNames = unique(focused.map(binding => binding.name))
    .filter(name => nameCounts.get(name) === 1 && !nonExactPresentationNames.has(name));
  return { lines, names: movedNames, evidence };
}

/**
 * One state line for a partial record: known fields as `name=value`, and every
 * field the record does not carry named once as a group. A per-field `unknown`
 * spent a token per missing key on the same fact.
 */
function compactState(prefix: string, fields: ReadonlyArray<readonly [string, unknown]>): string {
  const known = fields.filter(([, value]) => value !== null && value !== undefined && value !== '');
  const unknown = fields.filter(([, value]) => value === null || value === undefined || value === '');
  // 整组字段都缺时逐个点名一次：模型要能区分「这条恢复事实不存在」和
  // 「存在但每个字段都空」，字段名是后者的唯一证据（prompt-attention 用例锁定）。
  if (known.length === 0) return prefix + '=unknown（' + fields.map(([name]) => name).join('/') + '）';
  const head = known.map(([name, value]) => prefix + '.' + name + '=' + String(value)).join('; ');
  return unknown.length > 0
    ? head + '; ' + prefix + '.' + unknown.map(([name]) => name).join('/' + prefix + '.') + '=unknown'
    : head;
}

export function projectPromptFocus(view: RoleContractView, context?: PromptFocusContext): PromptFocusProjection {
  if (context) {
    const currentRef = currentTaskRef(view);
    const title = context.task.title.trim() || 'unknown';
    const objectiveRefs = currentRef;
    const issues = issueState(view, context.effectiveScenario);
    const recovery = context.effectiveScenario === 'resume' ? view.recovery : null;
    const stateRefs = unique([
      ...currentRef, ...(recovery?.sourceRefs ?? []), ...issues.refs,
    ]);
    // Fields the recovery state does not carry are named once as a group
    // instead of printed one by one as `unknown` (that cost 219 characters).
    const recoveryState = context.effectiveScenario === 'resume'
      ? compactState('recovery', [
          ['status', recovery?.status],
          ['checkpoint', recovery?.checkpoint],
          ['blockReason', recovery?.blockReason],
          ['unblockReason', recovery?.unblockReason],
          ['disposition', recovery?.disposition],
        ]) + '; userComment=' + (recovery?.userComment ?? 'unknown') + '（非授权）'
      : '';
    const bindings = contextBindingFactLines(view, context);
    const vAction = view.role === 'v' ? view.task.find(entry => entry.id === 'allowed-action') : undefined;
    const bodyContent = firstTaskBodyContent(context.task.body);
    const actionText = vAction?.text?.trim()
      || (context.effectiveScenario === 'resume'
        ? 'recovery.nextAction=' + (recovery?.nextAction?.trim() || 'unknown')
        : '正文首条内容（原文）=' + (bodyContent ?? 'unknown (current Task body has no non-heading content)'));
    const nextText = actionText;
    const nextRefs = vAction?.sourceRefs ?? (context.effectiveScenario === 'resume' ? (recovery?.sourceRefs ?? []) : currentRef);
    const nextSourceFields = unique([
      ...(vAction ? ['RoleContractView.task[id=allowed-action].text'] : context.effectiveScenario === 'resume' ? ['RoleContractView.recovery.nextAction'] : ['Task.body']),
    ]);
    const taskTitleEntry = view.task.find(entry =>
      entry.id === `task:${view.taskId}:title`
      && entry.text === context.task.title
      && entry.sourceRefs.includes(`task:${view.taskId}`));
    return {
      facts: [
        { label: '目标', text: title, sourceRefs: objectiveRefs, sourceFields: ['Task.title'] },
        {
          label: '状态',
          text: ['Task.status=' + (context.task.status || 'unknown'), recoveryState, issues.text.replace(/^;\s*/, '')]
            .filter(part => part.trim().length > 0).join('; '),
          sourceRefs: stateRefs,
          sourceFields: [
            'Task.status',
            ...(context.effectiveScenario === 'resume' ? [
              'RoleContractView.recovery.status', 'RoleContractView.recovery.checkpoint',
              'RoleContractView.recovery.blockReason', 'RoleContractView.recovery.unblockReason',
              'RoleContractView.recovery.disposition', 'RoleContractView.recovery.userComment',
              'RoleContractView.recovery.currentIssueRefs',
            ] : []),
            'RoleContractView.issues[].{ref,status,sourceRefs}',
          ],
        },
        {
          label: '下一步', text: nextText, sourceRefs: nextRefs,
          sourceFields: nextSourceFields,
        },
        {
          label: '边界', text: bindings.lines.join('; '), sourceRefs: [],
          sourceFields: [
            'RoleContractView.bindings[].{name,status,value}', 'RoleContractView.errorRoutes[].condition', 'RoleDeliveryContext.currentTarget',
          ],
          lineParts: bindings.lines,
        },
      ],
      movedTaskEntryIds: taskTitleEntry ? [taskTitleEntry.id] : [],
      movedBindingNames: bindings.names,
      ...(bindings.evidence.length > 0 ? { evidenceBindingLines: bindings.evidence } : {}),
    };
  }
  const objective = view.role === 'v'
    ? view.task.find(entry => entry.id === 'current-task')
    : view.task.find(entry => entry.status === 'current');
  const fallbackObjective = objective ?? view.task[0];
  const action = view.role === 'v'
    ? view.task.find(entry => entry.id === 'allowed-action')
    : undefined;
  const recovery = view.recovery;
  const issues = issueState(view);
  const bindings = bindingFactLines(view);
  const recoveryState = recovery
    ? compactState('recovery', [
        ['status', recovery.status],
        ['checkpoint', recovery.checkpoint],
        ['blockReason', recovery.blockReason],
        ['unblockReason', recovery.unblockReason],
        ['disposition', recovery.disposition],
      ])
    : 'scenario=' + view.scenario;
  const stateRefs = unique([
    ...(recovery?.sourceRefs ?? []),
    ...issues.refs,
  ]);
  const v2V = view.contractVersion === 'v2' && view.role === 'v';
  const hasVAction = Boolean(action?.text?.trim());
  const actionText = v2V
    ? hasVAction ? action!.text : 'unknown (V2 allowed-action unavailable)'
    : action?.text ?? recovery?.nextAction ?? '按当前目标完成本角色交付';
  const actionRefs = v2V
    ? hasVAction ? action!.sourceRefs : []
    : action?.sourceRefs ?? (recovery ? recovery.sourceRefs : fallbackObjective?.sourceRefs ?? []);
  const nextText = actionText;
  const nextSourceFields = v2V && hasVAction ? ['RoleContractView.task[id=allowed-action].text'] : undefined;
  const movedTaskEntryIds = unique([
    ...(fallbackObjective ? [fallbackObjective.id] : []),
    ...(action ? [action.id] : []),
  ]);
  return {
    facts: [
      { label: '目标', text: fallbackObjective?.text ?? 'unknown', sourceRefs: fallbackObjective?.sourceRefs ?? [] },
      { label: '状态', text: recoveryState + '; ' + issues.text, sourceRefs: stateRefs },
      { label: '下一步', text: nextText, sourceRefs: actionRefs, ...(nextSourceFields ? { sourceFields: nextSourceFields } : {}) },
      { label: '边界', text: bindings.lines.join('; '), sourceRefs: [], sourceFields: ['bindings', 'errorRoutes', 'deliveryContext.currentTarget'], lineParts: bindings.lines },
    ],
    movedTaskEntryIds,
    movedBindingNames: unique(bindings.names),
  };
}

/**
 * Provenance is folded into one machine marker per fact.
 *
 * The reference list and source-field locators stay on the fact object (they
 * feed the event stream and the attention report), but they never enter the
 * model-visible text: a per-fact ` <prov refs="N" />` carries only the count,
 * which is enough to tell "this fact is sourced" from "this fact is invented"
 * without spending a line per locator.
 */
export function promptFocusLines(projection: PromptFocusProjection): string[] {
  // `refs="0"` says nothing the absence of a marker does not already say.
  return projection.facts.flatMap(fact => {
    const marker = fact.sourceRefs.length > 0 ? ' <prov refs="' + fact.sourceRefs.length + '" />' : '';
    const line = '- ' + fact.label + '：' + fact.text + marker;
    if (fact.label !== '边界' || line.length <= 200) return [line];
    // Keep exact paths and digests intact; split only between independent fields.
    const fields = fact.lineParts ?? [fact.text];
    return fields.map((field, index) => '- ' + (index === 0 ? fact.label + '：' : '') + field
      + (index === fields.length - 1 ? marker : ''));
  });
}
