import type { RoleContractView } from '../domain/role-contract.js';

export interface PromptFocusFact {
  readonly label: '目标' | '状态' | '下一步' | '边界';
  readonly text: string;
  readonly sourceRefs: readonly string[];
  readonly sourceFields?: readonly string[];
}

export interface PromptFocusProjection {
  readonly facts: readonly PromptFocusFact[];
  readonly movedTaskEntryIds: readonly string[];
  readonly movedBindingNames: readonly string[];
}

const FOCUS_BINDINGS = new Set([
  'targetBranch', 'branch', 'worktreeDir', 'environment', 'pagePath', 'kbUrl',
  'currentPhase', 'nextAssignee', 'nextMode', 'reviewMode',
]);

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter(value => typeof value === 'string' && value.trim().length > 0))];
}

function issueState(view: RoleContractView): { text: string; refs: string[] } {
  const currentRefs = new Set(view.recovery?.currentIssueRefs ?? []);
  const issues = view.scenario === 'resume'
    ? view.issues.filter(issue => currentRefs.has(issue.ref))
    : view.issues;
  const missingCurrentRefs = view.scenario === 'resume'
    ? [...currentRefs].filter(ref => !issues.some(issue => issue.ref === ref))
    : [];
  const counts = {
    open: issues.filter(issue => issue.status === 'open').length,
    resolved: issues.filter(issue => issue.status === 'resolved').length,
    unknown: issues.filter(issue => issue.status === 'unknown').length + missingCurrentRefs.length,
  };
  return {
    text: 'issues open=' + counts.open + '; resolved=' + counts.resolved + '; unknown=' + counts.unknown,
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
  const conditions = view.errorRoutes.map(route => route.condition);
  lines.push(conditions.length > 0
    ? 'conditional routes (only when matched)=' + unique(conditions).join(',')
    : 'no additional conditional route in this view');
  lines.push('unknown/missing facts stay explicit; state transitions belong to system gates');
  if (view.deliveryContext.currentTarget) {
    lines.push('PT/DT review must match the exact versioned currentTarget shown below');
  }
  if (view.role === 'd') {
    lines.push('D execution follows the bound worktree and branch; do not switch or infer either');
  }
  return { lines, names: focused.map(binding => binding.name) };
}

export function projectPromptFocus(view: RoleContractView): PromptFocusProjection {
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
    ? [
        'status=' + (recovery.status || 'unknown'),
        'checkpoint=' + (recovery.checkpoint ?? 'unknown'),
        'blockReason=' + (recovery.blockReason ?? 'unknown'),
        'unblockReason=' + (recovery.unblockReason ?? 'unknown'),
        'disposition=' + (recovery.disposition ?? 'unknown'),
      ].join('; ')
    : 'scenario=' + view.scenario;
  const stateRefs = unique([
    ...(recovery?.sourceRefs ?? []),
    ...issues.refs,
  ]);
  const actionText = action?.text ?? recovery?.nextAction ?? '按当前目标完成本角色交付';
  const actionRefs = action?.sourceRefs ?? (recovery ? recovery.sourceRefs : fallbackObjective?.sourceRefs ?? []);
  const movedTaskEntryIds = unique([
    ...(fallbackObjective ? [fallbackObjective.id] : []),
    ...(action ? [action.id] : []),
  ]);
  return {
    facts: [
      { label: '目标', text: fallbackObjective?.text ?? 'unknown', sourceRefs: fallbackObjective?.sourceRefs ?? [] },
      { label: '状态', text: recoveryState + '; ' + issues.text, sourceRefs: stateRefs },
      { label: '下一步', text: actionText, sourceRefs: actionRefs },
      { label: '边界', text: bindings.lines.join('; '), sourceRefs: [], sourceFields: ['bindings', 'errorRoutes', 'deliveryContext.currentTarget'] },
    ],
    movedTaskEntryIds,
    movedBindingNames: unique(bindings.names),
  };
}

export function promptFocusLines(projection: PromptFocusProjection): string[] {
  return projection.facts.map(fact => {
    const provenance = fact.sourceRefs.length > 0
      ? '[sourceRefs: ' + fact.sourceRefs.join(', ') + ']'
      : '[source fields: ' + (fact.sourceFields?.join(', ') || 'unknown') + ']';
    return '- ' + fact.label + '：' + fact.text + ' ' + provenance;
  });
}
