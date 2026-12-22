import { type WaiverAgents } from '../services/review-waiver.js';
import type { RuntimeQuiescenceHost } from '../services/runtime-host-quiescence.js';
import { type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { KanbanService } from '../domain/kanban-service.js';
import { type RoleContractRole, type RoleDeliveryContext } from '../domain/role-contract.js';
import type { GetToolCaller } from './tool-caller.js';
export type { ToolCaller } from './tool-caller.js';
/**
 * The handoff.metadata key names the role descriptor declares. The names come
 * from the descriptor itself, so the tool schema and the receiving gate cannot
 * drift into two different lists.
 */
type ApprovedExtras = RoleDeliveryContext['additionalRepos'];
export declare function deliveryKeyNames(role: RoleContractRole, additionalRepos?: ApprovedExtras): {
    names: readonly string[];
    fallbackReason: string | null;
};
export declare function buildKanbanTools(service: KanbanService, getCaller: GetToolCaller, getAgents?: () => WaiverAgents | undefined, role?: RoleContractRole, additionalRepos?: ApprovedExtras, publish?: (taskId: string, content: string) => Promise<unknown>, verifyPublished?: (taskId: string) => Promise<void>, getHost?: () => RuntimeQuiescenceHost | undefined): ToolDefinition[];
