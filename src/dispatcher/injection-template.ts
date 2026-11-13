import type { RoleContractRole } from '../domain/role-contract.js';

export type InjectionSection = 'task' | 'basis' | 'delivery' | 'tail';
export type InjectionScenario = 'initial' | 'rework' | 'resume';

export type LineKind =
  | 'identity' | 'focus' | 'task-entries' | 'current-target' | 'recovery'
  | 'basis-upstream' | 'basis-entries' | 'basis-references'
  | 'current-issues' | 'bindings' | 'active-revisions' | 'pending-revisions'
  | 'delivery-entries' | 'delivery-mount' | 'delivery-keys'
  | 'shape-example' | 'delivery-rules' | 'condition-routes'
  | 'dt-package-assessment'
  | 'stable-p' | 'stable-pt' | 'stable-d'
  | 'stable-w3-failclosed' | 'stable-w2-w3-publication' | 'heartbeat';

export interface LineRule {
  readonly kind: LineKind;
  readonly section: InjectionSection;
  readonly roles: readonly RoleContractRole[] | 'all';
  readonly scenarios: readonly InjectionScenario[];
  readonly stateConditional: boolean;
}

const ALL: readonly InjectionScenario[] = ['initial', 'rework', 'resume'];
const FIRST: readonly InjectionScenario[] = ['initial', 'rework'];

export const LINE_RULES: readonly LineRule[] = [
  { kind: 'identity', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'focus', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'task-entries', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'current-target', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'recovery', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'basis-upstream', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
  { kind: 'basis-entries', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
  { kind: 'basis-references', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false },
  { kind: 'current-issues', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'bindings', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'active-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'pending-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'delivery-entries', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'delivery-mount', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'delivery-keys', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false },
  { kind: 'shape-example', section: 'delivery', roles: 'all', scenarios: FIRST, stateConditional: false },
  { kind: 'delivery-rules', section: 'delivery', roles: 'all', scenarios: FIRST, stateConditional: false },
  { kind: 'condition-routes', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: true },
  { kind: 'dt-package-assessment', section: 'delivery', roles: ['dt'], scenarios: ALL, stateConditional: true },
  { kind: 'stable-p', section: 'delivery', roles: ['p'], scenarios: FIRST, stateConditional: true },
  { kind: 'stable-pt', section: 'delivery', roles: ['pt'], scenarios: FIRST, stateConditional: true },
  { kind: 'stable-d', section: 'delivery', roles: ['d'], scenarios: FIRST, stateConditional: true },
  { kind: 'stable-w3-failclosed', section: 'delivery', roles: ['w3'], scenarios: FIRST, stateConditional: true },
  { kind: 'stable-w2-w3-publication', section: 'delivery', roles: ['w2', 'w3'], scenarios: FIRST, stateConditional: true },
  { kind: 'heartbeat', section: 'tail', roles: 'all', scenarios: FIRST, stateConditional: true },
];

export const INJECTION_ROLES: readonly RoleContractRole[] = ['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3'];
export const INJECTION_SCENARIOS: readonly InjectionScenario[] = ['initial', 'rework', 'resume'];

export const KERNEL_BY_ROLE: Readonly<Record<RoleContractRole, string>> = {
  v: 'kanban-v', p: 'kanban-p', pt: 'kanban-pt',
  w2: 'kanban-w', w3: 'kanban-w', d: 'kanban-d', dt: 'kanban-dt',
};

export interface InjectionCell {
  readonly role: RoleContractRole;
  readonly scenario: InjectionScenario;
  readonly kinds: readonly LineKind[];
}

export function resolveCell(role: RoleContractRole, scenario: InjectionScenario): InjectionCell {
  return {
    role,
    scenario,
    kinds: LINE_RULES
      .filter(rule => rule.scenarios.includes(scenario))
      .filter(rule => rule.roles === 'all' || rule.roles.includes(role))
      .map(rule => rule.kind),
  };
}

export function effectiveScenario(viewScenario: InjectionScenario, resume: boolean | undefined): InjectionScenario {
  return resume === true || viewScenario === 'resume' ? 'resume' : viewScenario;
}

export function allowedKinds(role: RoleContractRole, scenario: InjectionScenario): ReadonlySet<LineKind> {
  return new Set(resolveCell(role, scenario).kinds);
}

export function assertTemplateInvariants(): void {
  const kinds = LINE_RULES.map(rule => rule.kind);
  if (new Set(kinds).size !== kinds.length) throw new Error('duplicate LineRule kind');
  if (INJECTION_ROLES.length !== 7) throw new Error('expected 7 roles');
  if (INJECTION_SCENARIOS.length !== 3) throw new Error('expected 3 scenarios');
  for (const role of INJECTION_ROLES) {
    for (const scenario of INJECTION_SCENARIOS) {
      const cell = resolveCell(role, scenario);
      if (cell.kinds.length === 0) throw new Error('empty cell ' + role + '/' + scenario);
      if (new Set(cell.kinds).size !== cell.kinds.length) throw new Error('duplicate kind in cell ' + role + '/' + scenario);
    }
  }
  const firstOnly = LINE_RULES.filter(rule => !rule.scenarios.includes('resume'));
  for (const rule of firstOnly) {
    for (const role of INJECTION_ROLES) {
      if (allowedKinds(role, 'resume').has(rule.kind)) throw new Error('first-only kind leaks into resume: ' + rule.kind);
    }
  }
  if (KERNEL_BY_ROLE.w2 !== 'kanban-w' || KERNEL_BY_ROLE.w3 !== 'kanban-w') {
    throw new Error('w2/w3 must share kanban-w');
  }
}
