import type { RoleContractView } from '../../src/domain/role-contract.js';

const roles = ['p', 'pt', 'w2', 'd', 'dt', 'w3', 'v'] as const;
const scenarios = ['initial', 'rework', 'resume'] as const;

const item: RoleContractView['deliveryContext']['items'][number] = {
  id: 'verification-current',
  obligationIds: ['obligation-current'],
  targetIds: ['target-current'],
  method: 'automated',
  layer: 'unit',
  runner: 'vitest',
  argv: ['npm', 'test', '--', 'tests/current.test.ts'],
  cwd: '.',
  sourceRefs: ['ref:plan-current'],
  selection: { kind: 'files', values: ['tests/current.test.ts'] },
  expectedAssertions: ['current behavior remains valid'],
  evidenceRequirements: ['red and green run refs'],
  gapId: null,
};

function currentTarget(role: typeof roles[number]) {
  return {
    taskId: `task-${role}-current`,
    policyRef: { id: 'policy-current', revision: 4, digest: 'a'.repeat(64) },
    planRef: { id: 'plan-current', revision: 7, digest: 'b'.repeat(64) },
    codeDigest: role === 'dt' ? 'c'.repeat(64) : null,
  };
}

function makeView(role: typeof roles[number], scenario: typeof scenarios[number]): RoleContractView {
  const taskId = role === 'v' ? null : `task-${role}-current`;
  const roleBindings: RoleContractView['bindings'] = role === 'p'
    ? [
      { name: 'artifactsPath', status: 'bound', value: '/repo/openspec/changes/current' },
      { name: 'tasksPath', status: 'bound', value: '/repo/openspec/changes/current/tasks.md' },
    ]
    : role === 'pt'
      ? [{ name: 'reviewPage', status: 'bound', value: '/repo/reviews/current.md' }]
      : role === 'd'
        ? [
          { name: 'branch', status: 'bound', value: 'feature/current-contract' },
          { name: 'worktreeDir', status: 'bound', value: '/repo/.worktrees/current-contract' },
          { name: 'commitHash', status: 'unknown' },
        ]
        : role === 'dt'
          ? [{ name: 'reviewMode', status: 'bound', value: 'direct' }]
          : role === 'w2' || role === 'w3'
            ? [
              { name: 'pagePath', status: 'bound', value: `wiki/sources/chain-current/task-${role}-current.md` },
              { name: 'kbUrl', status: 'bound', value: `https://kb.example/chain-current/${role}` },
            ]
            : [
              { name: 'goal', status: 'bound', value: 'Preserve current behavior' },
              { name: 'increment', status: 'bound', value: 'Repair prompt contract' },
            ];
  return {
    role,
    scenario,
    chainId: 'chain-current',
    taskId,
    contractVersion: (scenario === 'initial' ? 'v2' : scenario === 'rework' ? 'v1' : 'unknown') as 'v1' | 'v2' | 'unknown',
    task: [{
      id: `task:${role}:${scenario}`,
      text: `CURRENT_TASK_${role}_${scenario}`,
      sourceRefs: ['ref:request-current'],
      producer: 'user',
      status: 'current',
    }],
    basis: [{
      id: `basis:${role}:${scenario}`,
      text: `CURRENT_BASIS_${role}_${scenario}`,
      sourceRefs: ['ref:policy-current', 'ref:plan-current'],
      producer: 'system',
      status: 'current',
    }],
    delivery: [{
      id: `delivery:${role}:${scenario}`,
      text: `CURRENT_DELIVERY_${role}_${scenario}`,
      sourceRefs: ['ref:output-current'],
      producer: 'system',
      status: 'current',
    }],
    upstream: [{
      id: 'upstream-current',
      text: 'CURRENT_UPSTREAM_APPROVED_PLAN',
      sourceRefs: ['ref:plan-current'],
      producer: 'agent',
      status: 'current',
    }],
    references: ['ref:policy-current', 'ref:plan-current', 'ref:policy-current'],
    issues: [
      {
        ref: 'issue-open-current',
        status: 'open',
        text: 'OPEN_ISSUE_FULL_TEXT',
        criterion: 'OPEN_ISSUE_ACCEPTANCE_CRITERION',
        suggestion: 'OPEN_ISSUE_SUGGESTION_SEPARATE',
        sourceRefs: ['ref:issue-open-current'],
      },
      {
        ref: 'issue-resolved-current',
        status: 'resolved',
        text: 'RESOLVED_ISSUE_FULL_TEXT_MUST_NOT_LEAK',
        sourceRefs: ['ref:issue-resolved-current'],
      },
      {
        ref: 'issue-unknown-current',
        status: 'unknown',
        text: 'UNKNOWN_ISSUE_TEXT_MUST_NOT_LEAK',
        sourceRefs: ['ref:issue-unknown-current'],
      },
    ],
    bindings: [
      { name: 'targetBranch', status: 'bound', value: 'release/qa' },
      { name: 'environment', status: 'unknown' },
      ...roleBindings,
    ],
    errorRoutes: [
      { condition: 'missing-binding', reasonCode: 'contract-context-unavailable', owner: 'system', machineCheck: 'bindings.noneMissing', nextAction: '如实报告当前事实，状态由服务端判定' },
      { condition: 'invalid-delivery', reasonCode: 'delivery-contract-invalid', owner: 'system', machineCheck: 'delivery.valid', nextAction: '如实报告当前事实，状态由服务端判定' },
    ],
    recovery: scenario === 'resume' ? {
      status: 'blocked',
      checkpoint: 'checkpoint-current',
      nextAction: 'inspect the latest bound receipt',
      userComment: 'USER_RECOVERY_DIRECTION_CURRENT',
      sourceRefs: ['ref:user-comment-current', 'ref:block-current'],
      currentIssueRefs: ['issue-open-current', 'issue-resolved-current'],
    } : null,
    revisions: {
      active: [{
        id: 'revision-active',
        text: 'ACTIVE_REVISION_CURRENT',
        sourceRefs: ['ref:revision-active'],
        producer: 'user',
        status: 'current',
      }],
      pending: [{
        id: 'revision-pending',
        text: 'PENDING_REVISION_CURRENT',
        sourceRefs: ['ref:revision-pending'],
        producer: 'agent',
        status: 'current',
      }],
    },
    deliveryContext: {
      phase: role,
      items: [item],
      featurePushRequired: false,
      ...(role === 'pt' || role === 'dt' ? { currentTarget: currentTarget(role) } : {}),
    },
    // Synthetic rejection history so the fixture can exercise the
    // recent-rejections section without inventing an event stream.
    recentRejections: [],
  };
}

/** Pure renderer fixture. It proves only the supplied view-to-text contract, not preset/runtime installation. */
export function promptFixture() {
  const matrix = roles.flatMap(role => scenarios.map(scenario => ({
    role,
    scenario,
    view: makeView(role, scenario),
  })));
  return {
    matrix,
    resolvedFullText: 'RESOLVED_ISSUE_FULL_TEXT_MUST_NOT_LEAK',
    openIssueText: 'OPEN_ISSUE_FULL_TEXT',
    openCriterion: 'OPEN_ISSUE_ACCEPTANCE_CRITERION',
  };
}

export type PromptFixtureRole = typeof roles[number];
export type PromptFixtureScenario = typeof scenarios[number];
