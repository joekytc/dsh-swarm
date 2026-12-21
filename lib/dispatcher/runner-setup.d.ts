/** setup 家族（agent-runner.ts 三拆之第二拆）：runTask 内 setup 闭包整体外迁为 createTaskSetup
 *  工厂——effort waterfall / approval+sandbox 种子 / preset mountOrRecompose / installRoleTools /
 *  installCleanFsTools / markRoleComposition / PT-DT 护栏 / P-W 护栏 / git 凭据注入，顺序即契约。
 *  闭包体与技术注释逐字随迁；V 会话（v-session.ts）的 setup 与 runner setup 差异是刻意行为，
 *  两版零交叉引用、零共享抽象，严禁互相吸收。
 *  角色组合标记身份符号（WeakMap+两函数+marker 类型）与 runner 版 SetupAgent 已迁至
 *  session-identity.ts（c11 共享类型家），本文件经 import 消费 markRoleComposition/SetupAgent。 */
import type { Context } from '@deepseek-ai/cordis';
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { BoardState, Task } from '../domain/types.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { type SetupAgent } from './session-identity.js';
import { type RuntimeActivationContext, type RuntimeIdentity } from '../domain/runtime-execution.js';
import type { RoleContractRole } from '../domain/role-contract.js';
type ActivationReader = (messages: readonly unknown[]) => RuntimeActivationContext | null;
/** Live reuse keeps the scoped hook but must replace its per-attempt dispatch evidence. */
export declare function bindRuntimeActivation(agent: object, identity: RuntimeIdentity, read: ActivationReader): void;
/** Registers stable rules in the agent scope; returns their text only on degradation. */
export declare function installRoleContractSection(agent: object | undefined, role: RoleContractRole | 'w'): Promise<string | undefined>;
/** Setup can be skipped for a live session; verify an untracked incarnation through its own context. */
export declare function roleContractFallbackFor(agent: object, role: RoleContractRole | 'w'): Promise<string | undefined>;
export declare function completionContextDigest(digest: string, state: BoardState, task: Task, boundDir: string | undefined, args: Readonly<Record<string, unknown>> | undefined): Promise<string>;
/** runTask 内 setup 闭包的工厂形态：闭包体逐字承自 agent-runner（技术注释一字不动），
 *  服务经 deps 注入（原 this.ctx/kanban/wiki/configProvider）、外捕变量经 scope 注入；
 *  guard 注册顺序 = 契约：PT/DT 或 P/W 护栏成功后才标记角色组合，git 凭据最后。 */
export declare function createTaskSetup(deps: {
    ctx: Context;
    kanban: KanbanService;
    wiki: WikiVaultClient;
    configProvider: ConfigProvider;
}, scope: {
    task: Task;
    taskId: string;
    isDExecute: boolean;
    dRepo: string | null | undefined;
    sessionCwd: string;
    runtimeIdentity?: RuntimeIdentity;
    getRuntimeActivationContext?: (messages: readonly unknown[]) => RuntimeActivationContext | null;
    /** 本次创建/恢复所选定的模型候选（setup 阶段即须与宿主 selection 同步）。 */
    getModelSelection?: () => {
        provider: string;
        model: string;
        reasoningEffort?: string;
    } | undefined;
}): (agentCtx: Context, agent?: SetupAgent) => Promise<void>;
export {};
