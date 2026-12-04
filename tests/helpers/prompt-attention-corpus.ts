import { describeRoleDelivery, type RoleContractView } from '../../src/domain/role-contract.js';
import { promptFixture, type PromptFixtureScenario } from './contract-prompt-fixture.js';

export const PROMPT_ATTENTION_ROLES = ['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3'] as const;
export const PROMPT_ATTENTION_SCENARIOS = ['initial', 'rework', 'resume'] as const satisfies readonly PromptFixtureScenario[];

export type PromptAttentionRole = typeof PROMPT_ATTENTION_ROLES[number];
export type PromptAttentionScenario = typeof PROMPT_ATTENTION_SCENARIOS[number];
export type PromptAttentionSourceField =
  | 'PromptAttentionCell.matrixNavigationCue'
  | 'PromptAttentionCell.task.body'
  | 'PromptAttentionCell.roleGuard'
  | 'RoleContractView.bindings'
  | 'buildCell.descriptor.schema.properties';
export type PromptAttentionFactKey =
  | 'task-title' | 'task-body' | 'task-status' | 'objective' | 'current-state'
  | 'matrix-navigation' | 'current-issue' | 'binding' | 'source-reference'
  | 'source-field' | 'delivery-keys' | 'role-guard';

export type PromptAttentionFact = {
  readonly key: PromptAttentionFactKey;
  readonly marker: string;
  readonly sourceRef: string;
  readonly sourceFields?: never;
  readonly classification?: never;
  readonly taskSpecific?: never;
} | {
  readonly key: PromptAttentionFactKey;
  readonly marker: string;
  readonly sourceFields: readonly [PromptAttentionSourceField];
  readonly sourceRef?: never;
  readonly classification?: 'matrix-derived-navigation';
  readonly taskSpecific?: false;
};

export interface PromptAttentionCell {
  readonly role: PromptAttentionRole;
  readonly scenario: PromptAttentionScenario;
  readonly contractVersion: 'v2';
  readonly synthetic: true;
  readonly view: RoleContractView;
  readonly task: {
    readonly sourceRef: string;
    readonly title: string;
    readonly body: string;
    readonly status: 'in_progress' | 'blocked';
  };
  readonly matrixNavigationCue: string;
  readonly roleGuard: string;
  readonly facts: readonly PromptAttentionFact[];
}

const fixture = promptFixture();

function buildCell(role: PromptAttentionRole, scenario: PromptAttentionScenario): PromptAttentionCell {
  const source = fixture.matrix.find(cell => cell.role === role && cell.scenario === scenario);
  if (!source) throw new Error('Missing deterministic fixture cell ' + role + '/' + scenario);

  const taskRef = 'task:synthetic-task-' + role + '-' + scenario;
  const task = {
    sourceRef: taskRef,
    title: 'TASK_TITLE_' + role + '_' + scenario,
    body: 'TASK_BODY_' + role + '_' + scenario,
    status: scenario === 'resume' ? 'blocked' as const : 'in_progress' as const,
  };
  const matrixNavigationCue = 'MATRIX_NAVIGATION_' + role + '_' + scenario + ': role/scenario navigation only';
  const roleGuard = 'ROLE_GUARD_' + role + '_' + scenario;
  const baseView: RoleContractView = {
    ...source.view,
    task: source.view.task.map(entry => ({ ...entry, text: entry.text + ' OBJECTIVE_' + role + '_' + scenario })),
    chainId: 'synthetic-chain-id',
    taskId: role === 'v' ? null : 'synthetic-task-id-' + role + '-' + scenario,
    contractVersion: 'v2',
  };
  const descriptor = describeRoleDelivery(role, {
    ...baseView.deliveryContext,
    roleBindings: baseView.bindings,
  });
  const deliveryKeys = Object.keys(descriptor.schema.properties ?? {}).sort();
  const openIssue = baseView.issues.find(issue => issue.status === 'open');
  const stateRef = scenario === 'resume'
    ? baseView.recovery?.sourceRefs.find(ref => ref === 'ref:block-current') ?? 'ref:unknown-current-state'
    : taskRef;

  const facts: PromptAttentionFact[] = [
    { key: 'task-title', marker: task.title, sourceRef: taskRef },
    { key: 'task-body', marker: task.body, sourceRef: taskRef },
    { key: 'task-status', marker: 'TASK_STATUS_' + role + '_' + scenario + '_' + task.status, sourceRef: taskRef },
    { key: 'objective', marker: 'OBJECTIVE_' + role + '_' + scenario, sourceRef: baseView.task[0]?.sourceRefs[0] ?? 'ref:unknown-objective' },
    { key: 'current-state', marker: 'CURRENT_STATE_' + role + '_' + scenario + '_' + task.status, sourceRef: stateRef },
    {
      key: 'matrix-navigation', marker: matrixNavigationCue,
      sourceFields: ['PromptAttentionCell.matrixNavigationCue'],
      classification: 'matrix-derived-navigation', taskSpecific: false,
    },
    { key: 'current-issue', marker: 'OPEN_CURRENT_ISSUE_' + role + '_' + scenario, sourceRef: openIssue?.sourceRefs?.[0] ?? 'ref:unknown-current-issue' },
    { key: 'binding', marker: 'BINDING_' + role + '_' + scenario, sourceFields: ['RoleContractView.bindings'] },
    { key: 'source-reference', marker: 'SOURCE_REFERENCE_' + role + '_' + scenario, sourceRef: 'ref:request-current' },
    { key: 'source-field', marker: 'SOURCE_FIELD_' + role + '_' + scenario, sourceFields: ['PromptAttentionCell.task.body'] },
    {
      key: 'delivery-keys', marker: 'DELIVERY_KEYS_' + role + '_' + scenario + '_' + (deliveryKeys.join('_') || 'none'),
      sourceFields: ['buildCell.descriptor.schema.properties'],
    },
    { key: 'role-guard', marker: roleGuard, sourceFields: ['PromptAttentionCell.roleGuard'] },
  ];

  const view: RoleContractView = {
    ...baseView,
    task: [
      ...baseView.task,
      ...facts.filter(fact => fact.key !== 'objective').map(fact => {
        const provenance = fact.sourceRef !== undefined
          ? 'sourceRef=' + fact.sourceRef
          : 'sourceField=' + fact.sourceFields![0];
        return {
          id: 'attention-fact:' + fact.key,
          text: fact.marker + ' ' + provenance,
          sourceRefs: fact.sourceRef ? [fact.sourceRef] : [],
          producer: 'system' as const,
          status: 'current' as const,
        };
      }),
    ],
  };

  return { role, scenario, contractVersion: 'v2', synthetic: true, view, task, matrixNavigationCue, roleGuard, facts };
}

export const promptAttentionCorpus: readonly PromptAttentionCell[] = PROMPT_ATTENTION_ROLES.flatMap(role =>
  PROMPT_ATTENTION_SCENARIOS.map(scenario => buildCell(role, scenario)),
);
