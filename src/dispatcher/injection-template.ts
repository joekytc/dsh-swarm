import type { RoleContractRole } from '../domain/role-contract.js';

export type InjectionSection = 'task' | 'basis' | 'delivery' | 'tail';
export type InjectionScenario = 'initial' | 'rework' | 'resume';

/**
 * Where a kind's content comes from, independently of the section it renders
 * in and of the scenario that gates it.
 *
 * - `static`: cross-card rule text. Identical on the first card and on a
 *   continuation, so it is safe to hoist into a cache-stable prefix layer.
 * - `card`: facts of this one card (identity, targets, bindings, delivery
 *   shape). Changes whenever the card changes.
 * - `delta`: content that only exists on a continuation.
 *
 * The axis is orthogonal to `section` (where it prints) and to `scenarios`
 * (when it prints): a static rule may be printed once per card, and a card
 * fact may be gated to the first card.
 */
export type InjectionLayer = 'static' | 'card' | 'delta';

export type LineKind =
  | 'identity' | 'focus' | 'task-entries' | 'current-target' | 'recovery'
  | 'basis-upstream' | 'basis-entries' | 'basis-references'
  | 'current-issues' | 'bindings' | 'active-revisions' | 'pending-revisions'
  | 'recent-rejections'
  | 'delivery-entries' | 'delivery-mount' | 'delivery-keys'
  | 'shape-example' | 'delivery-rules' | 'condition-routes'
  | 'dt-package-assessment'
  | 'role-goal'
  | 'stable-p' | 'stable-pt' | 'stable-d'
  | 'stable-w3-failclosed' | 'stable-w2-w3-publication' | 'heartbeat';

export interface LineRule {
  readonly kind: LineKind;
  readonly section: InjectionSection;
  readonly roles: readonly RoleContractRole[] | 'all';
  readonly scenarios: readonly InjectionScenario[];
  readonly stateConditional: boolean;
  /** Orthogonal to section/scenarios; see {@link InjectionLayer}. */
  readonly layer: InjectionLayer;
}

const ALL: readonly InjectionScenario[] = ['initial', 'rework', 'resume'];
const FIRST: readonly InjectionScenario[] = ['initial', 'rework'];

export const LINE_RULES: readonly LineRule[] = [
  { kind: 'identity', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'focus', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'task-entries', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  // The review target is a pair of versioned refs (policy/plan) plus the code
  // digest the receiver validates against: that is the definition of `依据`,
  // not a fact of the work to do. It prints under `## 依据与审计` so
  // `## 本轮任务` keeps only what this card asks for (≤6 facts).
  { kind: 'current-target', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'recovery', section: 'task', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'basis-upstream', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false, layer: 'card' },
  { kind: 'basis-entries', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false, layer: 'card' },
  { kind: 'basis-references', section: 'basis', roles: 'all', scenarios: FIRST, stateConditional: false, layer: 'card' },
  { kind: 'current-issues', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'bindings', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'active-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'pending-revisions', section: 'basis', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  // Rejection history is this card's own record: it is produced by the gate for
  // this task and must reach the role that was refused, on every scenario
  // (a rejection can happen on a first card, a rework and a continuation alike).
  // V is excluded on purpose: V holds no bound task card (its taskId is null),
  // so "this card was rejected" is not a fact V can have. Excluding it here puts
  // that isolation in the template invariant instead of relying on an empty
  // array at the call site.
  {
    kind: 'recent-rejections', section: 'basis', roles: ['p', 'pt', 'w2', 'd', 'dt', 'w3'], scenarios: ALL, stateConditional: true, layer: 'card',
  },
  { kind: 'delivery-entries', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'delivery-mount', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'delivery-keys', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'shape-example', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  { kind: 'delivery-rules', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: false, layer: 'card' },
  // A route is a standing rule ("if X is hit, report it and stop"), not a fact
  // of this card, so its text is cross-card stable even though it prints under
  // `## 规则` only when the current card has routes.
  { kind: 'condition-routes', section: 'delivery', roles: 'all', scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'dt-package-assessment', section: 'delivery', roles: ['dt'], scenarios: ALL, stateConditional: true, layer: 'card' },
  { kind: 'role-goal', section: 'delivery', roles: ['p', 'pt', 'w2', 'd', 'dt', 'w3'], scenarios: ALL, stateConditional: false, layer: 'static' },
  { kind: 'stable-p', section: 'delivery', roles: ['p'], scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'stable-pt', section: 'delivery', roles: ['pt'], scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'stable-d', section: 'delivery', roles: ['d'], scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'stable-w3-failclosed', section: 'delivery', roles: ['w3'], scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'stable-w2-w3-publication', section: 'delivery', roles: ['w2', 'w3'], scenarios: ALL, stateConditional: true, layer: 'static' },
  { kind: 'heartbeat', section: 'tail', roles: 'all', scenarios: FIRST, stateConditional: true, layer: 'static' },
];

export const INJECTION_ROLES: readonly RoleContractRole[] = ['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3'];
export const INJECTION_SCENARIOS: readonly InjectionScenario[] = ['initial', 'rework', 'resume'];
export const INJECTION_LAYERS: readonly InjectionLayer[] = ['static', 'card', 'delta'];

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

/** The layer a kind declares, or `undefined` when the table omits it. */
export function layerOf(kind: LineKind, rules: readonly LineRule[] = LINE_RULES): InjectionLayer | undefined {
  return rules.find(rule => rule.kind === kind)?.layer;
}

function isLayer(value: unknown): value is InjectionLayer {
  return value === 'static' || value === 'card' || value === 'delta';
}

/**
 * The layer invariants of a rule table.
 *
 * Split from {@link assertTemplateInvariants} so a malformed table can be
 * rejected in a test without editing the shipped constant.
 */
export function assertLayerInvariants(rules: readonly LineRule[]): void {
  for (const rule of rules) {
    if (!isLayer(rule.layer)) {
      throw new Error(
        "LineRule '" + rule.kind + "' declares no valid layer (" + String(rule.layer) + "); "
        + "declare layer 'static' (cross-card rule text), 'card' (facts of this card) or 'delta' "
        + "(continuation-only content) — every kind belongs to exactly one layer",
      );
    }
  }
  for (const rule of rules) {
    const resumeOnly = rule.scenarios.length > 0 && rule.scenarios.every(scenario => scenario === 'resume');
    if (rule.layer === 'static' && resumeOnly) {
      throw new Error(
        "static kind '" + rule.kind + "' is declared resume-only; static rules must ship on the first card — "
        + "move it to layer 'delta' or add 'initial' to its scenarios",
      );
    }
  }
  for (const rule of rules) {
    if (rule.layer === 'delta' && rule.scenarios.includes('initial')) {
      throw new Error(
        "delta kind '" + rule.kind + "' is declared for the first card; a delta only carries continuation "
        + "content — remove 'initial' from its scenarios or move it to layer 'card'",
      );
    }
  }
}

export function assertTemplateInvariants(): void {
  const kinds = LINE_RULES.map(rule => rule.kind);
  if (new Set(kinds).size !== kinds.length) throw new Error('duplicate LineRule kind');
  if (INJECTION_ROLES.length !== 7) throw new Error('expected 7 roles');
  if (INJECTION_SCENARIOS.length !== 3) throw new Error('expected 3 scenarios');
  assertLayerInvariants(LINE_RULES);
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
