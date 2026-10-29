import { type DeliveryMount, type RoleContractView } from '../domain/role-contract.js';
/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export declare function describeDeliveryMount(mount: DeliveryMount): string;
/** Render a supplied, provenance-aware role view. This pure core does not install personas or assemble runtime services. */
export declare function renderRoleContract(view: RoleContractView): string;
