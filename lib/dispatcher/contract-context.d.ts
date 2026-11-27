import type { Task } from '../domain/types.js';
import { type DeliveryMount, type RoleDeliverySchema, type RoleContractView } from '../domain/role-contract.js';
import { type LineKind } from './injection-template.js';
import { type PromptFocusFact } from './prompt-focus.js';
/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export declare function describeDeliveryMount(mount: DeliveryMount, role?: RoleContractView['role']): string;
/**
 * Delivery key names are derived from the same descriptor the receiver
 * validates against. Printing the whole schema JSON into the prompt made a
 * second, drifting copy of the authority: the design puts the expected
 * format in the tool schema description and error text, not in prose.
 */
export declare function describeDeliveryKeys(schema: RoleDeliverySchema): string;
export interface RoleContractRenderOptions {
    /** True for a followup round on the same card: stable blocks are not replayed. */
    resume?: boolean;
    /** Authoritative task facts supplied only by the V2 dispatcher path. */
    task?: Pick<Task, 'title' | 'body' | 'status'>;
    /** Persisted D execution anchor; required by the V2 anchor protocol. */
    dAnchor?: {
        repoDir: string;
        worktreeDir: string;
        branch: string;
        baseSha: string;
    };
}
export interface RoleContractRenderResult {
    readonly text: string;
    readonly emittedKinds: readonly LineKind[];
    readonly droppedKinds: readonly LineKind[];
    readonly duplicates: readonly LineKind[];
    readonly focusDiagnostics: readonly PromptFocusFact[];
}
export declare function renderRoleContractDetailed(view: RoleContractView, options?: RoleContractRenderOptions): RoleContractRenderResult;
export declare function renderRoleContract(view: RoleContractView, options?: RoleContractRenderOptions): string;
