import type { Task } from '../domain/types.js';
import { type DeliveryMount, type RoleContractRole, type RoleDeliverySchema, type RoleContractView } from '../domain/role-contract.js';
import { type LineKind } from './injection-template.js';
/**
 * 交付对象的挂载说明（由 descriptor.mount 决定，不写死字符串）。
 *
 * 挂载层级是接收端已有的系统事实。若提示词写死 `handoff.metadata`，就等于造出第二套权威：
 * 改了 descriptor 而没改这里，两者会静默分叉，模型只能猜层级
 * （2026-10-29 需求链 ch_1_mvsbv33x / 卡 t_7_mvsg59r7 实测事故的根因形态）。
 * 导出为纯函数，使「文案由 mount 决定」这一关系可被直接断言。
 */
export declare function describeDeliveryMount(mount: DeliveryMount): string;
export declare function describeDeliveryShape(example: Readonly<Record<string, unknown>>): string;
/**
 * Delivery key names are derived from the same descriptor the receiver
 * validates against. Printing the whole schema JSON into the prompt made a
 * second, drifting copy of the authority: the design puts the expected
 * format in the tool schema description and error text, not in prose.
 */
export declare function describeDeliveryKeys(schema: RoleDeliverySchema): string;
/**
 * The key set a delivery must actually carry.
 *
 * A role schema states requiredness in one of two shapes: a top-level
 * `required` array, or `anyOf` branches whose `required` arrays differ. DT is
 * the structural case — a conclusive review requires `review_evidence` plus
 * `reviewMode`, a needs-evidence review requires only `review_evidence` — so it
 * carries no top-level `required` at all.
 *
 * Reading `schema.required ?? []` therefore printed `required=[]` for DT: a
 * claim that the delivery may be empty, after which the model delivered no
 * review fields at all. Branch requiredness is **intersected**, not unioned: a
 * key is required only when every branch demands it, because a union would name
 * `reviewMode` as required while a legal needs-evidence delivery omits it.
 */
export declare function effectiveRequiredKeys(schema: RoleDeliverySchema): string[];
/**
 * D 的工作树范围规则：跨卡不变（每张 D 卡都一样），属于 L1 静态层。
 *
 * 它原来挂在每张卡的交付锚点附录里，等于每轮重发一条与本卡无关的规则；
 * 移到静态层后模型照样在系统提示里拿到这条禁令，而 L2 只留本卡事实
 * （repoDir / worktreeDir / branch / baseSha 仍在锚点里）。
 */
export declare const D_WORKTREE_SCOPE_RULE = "- \u7F16\u8F91\u3001\u6D4B\u8BD5\u3001Git \u64CD\u4F5C\u4EC5\u9650\u7ED1\u5B9A\u5DE5\u4F5C\u6811\uFF1B\u4E0D\u5F97\u521B\u5EFA\u3001\u9009\u62E9\u6216\u62A5\u544A\u5176\u4ED6\u5DE5\u4F5C\u6811\u3002\u9010\u4ED3\u4F7F\u7528\u5BF9\u5E94 worktreeDir\uFF0C\u547D\u4EE4\u6307\u5B9A workdir \u6216 git -C\uFF0C\u9A8C\u8BC1 cwd \u76F8\u5BF9\u8BE5\u4ED3\u3002";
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
    /** Delta only: the complete current card is independently verified on the request surface. */
    retainedCard?: true;
    /** Required Host snapshot will provide these exact facts before request admission. */
    snapshotCard?: true;
}
export interface RoleContractRenderResult {
    readonly text: string;
    readonly emittedKinds: readonly LineKind[];
    readonly droppedKinds: readonly LineKind[];
    readonly duplicates: readonly LineKind[];
}
/**
 * 渲染模式，对应三层提示词架构（§5.2）：
 *
 * - `full`：兼容门面。逐字保持拆分前的输出与 `emittedKinds` 记账，既有调用方与
 *   测试零改动；它不是任何一条生产路径。
 * - `card`：本卡事实（L2）。只发 `layer==='card'` 的 kind——本卡的焦点、依据、
 *   绑定、交付、问题与拒绝。跨卡不变的规则不重复。
 * - `static`：跨卡规则（L1）。只发 `layer==='static'` 的 kind——角色稳定规则、
 *   条件路由与心跳。这份文本在一张卡内不变，注册进 system prompt 后每轮复用。
 *
 * 三种模式共用同一张 `LINE_RULES` 表、同一个 `emit()` 记账：模式只决定「哪些
 * kind 参与本次渲染」，不决定「某个 kind 属于哪一层」。
 */
export type ContractRenderMode = 'full' | 'card' | 'static' | 'delta';
/** 兼容门面：拆分前的单入口渲染，逐字保持既有输出与 `emittedKinds` 记账。 */
export declare function renderRoleContractDetailed(view: RoleContractView, options?: RoleContractRenderOptions): RoleContractRenderResult;
/**
 * L1：跨卡规则（static 层）。
 *
 * 输入只有角色名，因此同一角色在一张卡的每一轮都渲染出逐字相同的文本——
 * 这正是它能注册进 system prompt 并被前缀缓存复用的前提。它不含任何卡事实：
 * 目标、状态、交付键、绑定、修订、条件路由的**具体** reasonCode 都不在这里。
 */
export declare function renderRoleContractStatic(role: RoleContractRole): string;
/**
 * L2：本卡事实（card 层）。
 *
 * 首轮投递：身份、焦点、任务正文、评审目标、交付键、绑定、修订与拒绝历史。
 * 跨卡规则不重复——它们在 L1 里。
 */
export declare function renderCardFacts(view: RoleContractView, options?: RoleContractRenderOptions): string;
/**
 * L3：续跑增量（delta 层）。
 *
 * 只发「本卡这次变了、或必须重述才能行动」的最小充分事实：身份、焦点
 * （目标/状态/下一步/边界）、评审目标、交付键、当前问题、最近被拒、绑定、
 * 修订变更、条件路由的 reasonCode 词汇。不发首卡已发的跨卡规则，也不发
 * 溯源装饰（entry id / producer 标记）。
 */
export declare function renderTurnDelta(view: RoleContractView, options?: RoleContractRenderOptions): string;
/** Action only; the required Host snapshot is checked on the frozen request. */
export declare function renderSnapshotAction(view: RoleContractView, options?: RoleContractRenderOptions): string;
export declare function renderRoleContract(view: RoleContractView, options?: RoleContractRenderOptions): string;
