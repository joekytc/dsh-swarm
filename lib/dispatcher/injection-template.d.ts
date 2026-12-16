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
export type LineKind = 'identity' | 'focus' | 'task-entries' | 'current-target' | 'recovery' | 'basis-upstream' | 'basis-entries' | 'basis-references' | 'current-issues' | 'bindings' | 'active-revisions' | 'pending-revisions' | 'recent-rejections' | 'delivery-entries' | 'delivery-mount' | 'delivery-keys' | 'shape-example' | 'delivery-rules' | 'condition-routes' | 'dt-package-assessment' | 'role-goal' | 'stable-p' | 'stable-pt' | 'stable-d' | 'stable-w3-failclosed' | 'stable-w2-w3-publication' | 'heartbeat';
export interface LineRule {
    readonly kind: LineKind;
    readonly section: InjectionSection;
    readonly roles: readonly RoleContractRole[] | 'all';
    readonly scenarios: readonly InjectionScenario[];
    readonly stateConditional: boolean;
    /** Orthogonal to section/scenarios; see {@link InjectionLayer}. */
    readonly layer: InjectionLayer;
}
export declare const LINE_RULES: readonly LineRule[];
export declare const INJECTION_ROLES: readonly RoleContractRole[];
export declare const INJECTION_SCENARIOS: readonly InjectionScenario[];
export declare const INJECTION_LAYERS: readonly InjectionLayer[];
export declare const KERNEL_BY_ROLE: Readonly<Record<RoleContractRole, string>>;
export interface InjectionCell {
    readonly role: RoleContractRole;
    readonly scenario: InjectionScenario;
    readonly kinds: readonly LineKind[];
}
export declare function resolveCell(role: RoleContractRole, scenario: InjectionScenario): InjectionCell;
export declare function effectiveScenario(viewScenario: InjectionScenario, resume: boolean | undefined): InjectionScenario;
export declare function allowedKinds(role: RoleContractRole, scenario: InjectionScenario): ReadonlySet<LineKind>;
/** The layer a kind declares, or `undefined` when the table omits it. */
export declare function layerOf(kind: LineKind, rules?: readonly LineRule[]): InjectionLayer | undefined;
/**
 * The layer invariants of a rule table.
 *
 * Split from {@link assertTemplateInvariants} so a malformed table can be
 * rejected in a test without editing the shipped constant.
 */
export declare function assertLayerInvariants(rules: readonly LineRule[]): void;
export declare function assertTemplateInvariants(): void;
