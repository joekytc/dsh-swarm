import type { Context } from '@deepseek-ai/cordis';
import { type UserMessage } from '@deepseek-ai/dsh-session';
import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState } from '../domain/types.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import { type AgentModelOptions } from './model-candidates.js';
import type { ChainOrchestration } from './phase-model.js';
export interface AgentLike {
    /** 宿主 UserMessage 要求 identified（id 必填）：缺 id 的消息会被 v4 会话校验拒读。 */
    followup(msg: Omit<UserMessage, 'id'> & {
        id: string;
    }): void;
    whenIdle(): Promise<void>;
    /** 宿主形态容忍：dsh 0.1.2-rc.1 下 Session.events 已移除（DSH-0.1.2-A4-03）→
     *  经 seq/snapshotEvents 读取；events 声明仅为兼容旧宿主/测试。 */
    session?: {
        header?: {
            id?: string;
        };
        seq?: number;
        snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): Array<Record<string, unknown>>;
        events?: Array<Record<string, unknown>>;
    } | undefined;
}
export declare function blockReviewState(state: BoardState, taskId: string): {
    blockSeq: number;
    reviewed: boolean;
    awaitingApproval: boolean;
};
export declare function runVBlockedReview(agent: AgentLike, message: Parameters<AgentLike['followup']>[0], blockEpochs: ReadonlyMap<string, number>): Promise<void>;
/** 宿主形态防御：dsh 0.1.2-rc.1 移除 Session.events（DSH-0.1.2-A4-03）→ 优先 snapshotEvents()；
 *  旧宿主/测试回退 events；两者皆无 = 缺事件=零产出语义（stall 计数），不崩。 */
export declare function sessionEventsOf(agent: AgentLike): Array<Record<string, unknown>>;
/** 归组：链的 workspaceDir（发起 /plan: 的主 agent 工作空间）；缺失返回 null（调用方询问/报错，不落 kanban 存储）。 */
export declare function chainWorkspace(kanban: KanbanService, chainId: string): Promise<string | null>;
export declare function getVAgent(deps: {
    ctx: Context;
    kanban: KanbanService;
    agents: {
        create(o: unknown): Promise<{
            agent: AgentLike;
        }>;
        resume(o: unknown): Promise<{
            agent: AgentLike;
        }>;
    };
    configProvider: ConfigProvider;
    defaultModel: AgentModelOptions | undefined;
    wiki: WikiVaultClient;
    /** Persist the host-issued V session identity before the first followup. */
    onSessionId?: (sessionId: string | null) => void;
}, orch: ChainOrchestration): Promise<AgentLike>;
