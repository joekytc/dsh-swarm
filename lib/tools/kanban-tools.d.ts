import { type WaiverAgents } from '../services/review-waiver.js';
import { KanbanService } from '../domain/kanban-service.js';
import { type RoleContractRole } from '../domain/role-contract.js';
import type { GetToolCaller } from './tool-caller.js';
export type { ToolCaller } from './tool-caller.js';
/**
 * Expand the role completion descriptor into the handoff.metadata key names the
 * model must supply. The names come from the descriptor itself, so the tool
 * schema and the receiving gate cannot drift into two different lists.
 */
export declare function describeDeliveryKeys(role?: RoleContractRole): {
    text: string;
    fallbackReason: string | null;
};
/** Tool definitions use the execution caller; task binding stays in the assembly closure. */
export declare function buildKanbanTools(service: KanbanService, getCaller: GetToolCaller, getAgents?: () => WaiverAgents | undefined, role?: RoleContractRole): import("@deepseek-ai/dsh-tools").ToolDefinition[];
