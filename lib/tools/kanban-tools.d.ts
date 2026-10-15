import { type WaiverAgents } from '../services/review-waiver.js';
import { KanbanService } from '../domain/kanban-service.js';
import type { GetToolCaller } from './tool-caller.js';
export type { ToolCaller } from './tool-caller.js';
/** Tool definitions use the execution caller; task binding stays in the assembly closure. */
export declare function buildKanbanTools(service: KanbanService, getCaller: GetToolCaller, getAgents?: () => WaiverAgents | undefined): import("@deepseek-ai/dsh-tools").ToolDefinition[];
