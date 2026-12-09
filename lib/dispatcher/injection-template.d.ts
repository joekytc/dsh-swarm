import type { RoleContractRole } from '../domain/role-contract.js';
export type InjectionSection = 'task' | 'basis' | 'delivery' | 'tail';
export type InjectionScenario = 'initial' | 'rework' | 'resume';
export type LineKind = 'identity' | 'focus' | 'task-entries' | 'current-target' | 'recovery' | 'basis-upstream' | 'basis-entries' | 'basis-references' | 'current-issues' | 'bindings' | 'active-revisions' | 'pending-revisions' | 'delivery-entries' | 'delivery-mount' | 'delivery-keys' | 'shape-example' | 'delivery-rules' | 'condition-routes' | 'dt-package-assessment' | 'stable-p' | 'stable-pt' | 'stable-d' | 'stable-w3-failclosed' | 'stable-w2-w3-publication' | 'heartbeat';
export interface LineRule {
    readonly kind: LineKind;
    readonly section: InjectionSection;
    readonly roles: readonly RoleContractRole[] | 'all';
    readonly scenarios: readonly InjectionScenario[];
    readonly stateConditional: boolean;
}
export declare const LINE_RULES: readonly LineRule[];
export declare const INJECTION_ROLES: readonly RoleContractRole[];
export declare const INJECTION_SCENARIOS: readonly InjectionScenario[];
export declare const KERNEL_BY_ROLE: Readonly<Record<RoleContractRole, string>>;
export interface InjectionCell {
    readonly role: RoleContractRole;
    readonly scenario: InjectionScenario;
    readonly kinds: readonly LineKind[];
}
export declare function resolveCell(role: RoleContractRole, scenario: InjectionScenario): InjectionCell;
export declare function effectiveScenario(viewScenario: InjectionScenario, resume: boolean | undefined): InjectionScenario;
export declare function allowedKinds(role: RoleContractRole, scenario: InjectionScenario): ReadonlySet<LineKind>;
export declare function assertTemplateInvariants(): void;
