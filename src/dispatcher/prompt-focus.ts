import type { Task } from '../domain/types.js';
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

export interface PromptFocusContext {
  readonly task: Pick<Task, 'title' | 'body' | 'status'>;
  readonly effectiveScenario: RoleContractView['scenario'];
  readonly dAnchor?: { repoDir: string; worktreeDir: string; branch: string; baseSha: string };
}

const FOCUS_BINDINGS = new Set([
  'targetBranch', 'branch', 'worktreeDir', 'environment', 'pagePath', 'kbUrl',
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

const MATRIX_NAVIGATION_CUES: Readonly<Record<RoleContractView['role'], Readonly<Record<RoleContractView['scenario'], string>>>> = {
  v: {
    initial: '定位唯一下一阶段动作、负责人/模式、依赖与消费者事实',
    rework: '按系统事件、当前阻塞和评论边界定位协调动作',
    resume: '核对当前阶段、等待项、重开事件、检查点和唯一动作',
  },
  p: {
    initial: '先看计划产物、已批准规格与策略',
    rework: '对准当前评审问题和验收条件',
    resume: '从当前检查点、计划版本和恢复方向继续',
  },
  pt: {
    initial: '先看待审提案、规格、评审标准与目标版本',
    rework: '先看未通过标准、对应问题和证据',
    resume: '继续评当前绑定候选版本与检查点',
  },
  w2: {
    initial: '先看资料交付、采纳计划、来源和目标页面',
    rework: '只处理当前页面或资料问题',
    resume: '从当前页面和持久化写入检查点继续',
  },
  d: {
    initial: '先看获批范围、仓库锚点和验证要求',
    rework: '按当前评审问题和验收条件修复',
    resume: '沿持久化锚点从当前检查点和问题继续',
  },
  dt: {
    initial: '先核对精确交付目标、refs、摘要与评审标准',
    rework: '聚焦仍未解决的评审项与修订版本',
    resume: '继续评同一绑定版本与代码摘要',
  },
  w3: {
    initial: '先核对最终交付、已接受评审和持久化发布检查点',
    rework: '只处理当前发布或页面问题',
    resume: '从持久化回执和检查点核对同一页面',
  },
};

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

function contextBindingFactLines(view: RoleContractView, context: PromptFocusContext): { lines: string[]; names: string[] } {
  const bindings = [...view.bindings];
  if (view.role !== 'v' && view.taskId === null) bindings.push({ name: 'taskId', status: 'missing' });
  const anchor = context.dAnchor;
  const anchorPairs = view.role === 'd' ? ([
    ['repoDir', anchor?.repoDir ?? 'unknown'], ['worktreeDir', anchor?.worktreeDir ?? 'unknown'],
    ['branch', anchor?.branch ?? 'unknown'], ['baseSha', anchor?.baseSha ?? 'unknown'],
  ] as const) : [];
  const duplicateNames = new Set<string>(anchorPairs.filter(([name, value]) => {
    const sameName = bindings.filter(binding => binding.name === name);
    return sameName.length > 0 && sameName.every(binding =>
      binding.status === 'bound' && Boolean(binding.value?.trim()) && binding.value === value);
  }).map(([name]) => name));
  const focused = bindings.filter(binding =>
    (FOCUS_BINDINGS.has(binding.name) || binding.status !== 'bound') && !duplicateNames.has(binding.name));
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
  if (view.role === 'd') {
    lines.push(anchorPairs.map(([name, value]) => name + '=' + (value.trim() || 'unknown')).join('; '));
  }
  const conditions = unique(view.errorRoutes.map(route => route.condition));
  lines.push(conditions.length > 0
    ? 'conditional routes (only when matched)=' + conditions.join(',')
    : 'conditional routes=none');
  lines.push('unknown/missing facts stay explicit; state transitions belong to system gates');
  if (view.deliveryContext.currentTarget) {
    lines.push('PT/DT review must match the exact versioned currentTarget shown below');
  }
  if (view.role === 'd') {
    lines.push('D execution follows the persisted worktree and branch; do not switch or infer either');
  }
  const nonExactPresentationNames = new Set(bindings.filter(binding => binding.status === 'bound'
    && typeof binding.value === 'string' && binding.value.length > 0 && binding.value.trim().length === 0)
    .map(binding => binding.name));
  const nameCounts = new Map<string, number>();
  for (const binding of bindings) nameCounts.set(binding.name, (nameCounts.get(binding.name) ?? 0) + 1);
  const movedNames = unique([...focused.map(binding => binding.name), ...duplicateNames])
    .filter(name => nameCounts.get(name) === 1 && !nonExactPresentationNames.has(name));
  return { lines, names: movedNames };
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
    const recoveryState = context.effectiveScenario === 'resume'
      ? [
          'recovery.status=' + (recovery?.status || 'unknown'),
          'recovery.checkpoint=' + (recovery?.checkpoint ?? 'unknown'),
          'recovery.blockReason=' + (recovery?.blockReason ?? 'unknown'),
          'recovery.unblockReason=' + (recovery?.unblockReason ?? 'unknown'),
          'recovery.disposition=' + (recovery?.disposition ?? 'unknown'),
          'userComment=' + (recovery?.userComment ?? 'unknown') + '（用户留言，非授权）',
        ].join('; ')
      : '';
    const bindings = contextBindingFactLines(view, context);
    const matrixField = 'MATRIX_NAVIGATION_CUES.' + view.role + '.' + context.effectiveScenario;
    const matrixCue = '导航提示（仅定位，不代表状态或授权）：' + matrixField + '；'
      + MATRIX_NAVIGATION_CUES[view.role][context.effectiveScenario];
    const vAction = view.role === 'v' ? view.task.find(entry => entry.id === 'allowed-action') : undefined;
    const bodyContent = firstTaskBodyContent(context.task.body);
    const actionText = vAction?.text?.trim()
      || (context.effectiveScenario === 'resume'
        ? 'recovery.nextAction=' + (recovery?.nextAction?.trim() || 'unknown (recovery nextAction unavailable)')
        : '正文首条内容（原文）=' + (bodyContent ?? 'unknown (current Task body has no non-heading content)'));
    const nextText = actionText + '；' + matrixCue;
    const nextRefs = vAction?.sourceRefs ?? (context.effectiveScenario === 'resume' ? (recovery?.sourceRefs ?? []) : currentRef);
    const nextSourceFields = unique([
      matrixField,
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
          text: ['Task.status=' + (context.task.status || 'unknown'), recoveryState, issues.text].filter(Boolean).join('; '),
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
          sourceFields: unique([
            'RoleContractView.bindings[].{name,status,value}', 'RoleContractView.errorRoutes[].condition', 'RoleDeliveryContext.currentTarget',
            ...(view.role === 'd' ? ['runtime.deliveryAnchors[taskId].repoDir', 'runtime.deliveryAnchors[taskId].worktreeDir', 'runtime.deliveryAnchors[taskId].branch', 'runtime.deliveryAnchors[taskId].baseSha'] : []),
          ]),
        },
      ],
      movedTaskEntryIds: taskTitleEntry ? [taskTitleEntry.id] : [],
      movedBindingNames: bindings.names,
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
  const v2V = view.contractVersion === 'v2' && view.role === 'v';
  const hasVAction = Boolean(action?.text?.trim());
  const actionText = v2V
    ? hasVAction ? action!.text : 'unknown (V2 allowed-action unavailable)'
    : action?.text ?? recovery?.nextAction ?? '按当前目标完成本角色交付';
  const actionRefs = v2V
    ? hasVAction ? action!.sourceRefs : []
    : action?.sourceRefs ?? (recovery ? recovery.sourceRefs : fallbackObjective?.sourceRefs ?? []);
  const v2VMatrixField = v2V ? 'MATRIX_NAVIGATION_CUES.v.' + view.scenario : undefined;
  const v2VNavigationCue = v2VMatrixField
    ? '导航提示（仅定位，不代表状态或授权）：' + v2VMatrixField + '；'
      + MATRIX_NAVIGATION_CUES.v[view.scenario]
    : undefined;
  const nextText = [actionText, v2VNavigationCue].filter(Boolean).join('；');
  const nextSourceFields = v2VMatrixField
    ? unique([...(hasVAction ? ['RoleContractView.task[id=allowed-action].text'] : []), v2VMatrixField])
    : undefined;
  const movedTaskEntryIds = unique([
    ...(fallbackObjective ? [fallbackObjective.id] : []),
    ...(action ? [action.id] : []),
  ]);
  return {
    facts: [
      { label: '目标', text: fallbackObjective?.text ?? 'unknown', sourceRefs: fallbackObjective?.sourceRefs ?? [] },
      { label: '状态', text: recoveryState + '; ' + issues.text, sourceRefs: stateRefs },
      { label: '下一步', text: nextText, sourceRefs: actionRefs, ...(nextSourceFields ? { sourceFields: nextSourceFields } : {}) },
      { label: '边界', text: bindings.lines.join('; '), sourceRefs: [], sourceFields: ['bindings', 'errorRoutes', 'deliveryContext.currentTarget'] },
    ],
    movedTaskEntryIds,
    movedBindingNames: unique(bindings.names),
  };
}

export function promptFocusLines(projection: PromptFocusProjection): string[] {
  return projection.facts.map(fact => {
    const sourceFields = fact.sourceFields?.map(field => 'sourceField=' + field).join(' ');
    const provenance = fact.sourceRefs.length > 0
      ? '[sourceRefs: ' + fact.sourceRefs.join(', ')
        + (sourceFields ? '; ' + sourceFields : '') + ']'
      : '[source fields: ' + (sourceFields || 'unknown') + ']';
    return '- ' + fact.label + '：' + fact.text + ' ' + provenance;
  });
}
