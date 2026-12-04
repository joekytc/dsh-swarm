import { type UserQuestionsLike } from '../services/tdd-plan-confirmation.js';
import { KanbanService } from '../domain/kanban-service.js';
import type { GetToolCaller } from './tool-caller.js';
import { preflightTddPlan } from '../services/tdd-plan-preflight.js';
/** 规格卡工具工厂：主会话（human）专属——编辑/批准仅 human；查看任意角色可读。 */
export declare function buildSpecCardTools(service: KanbanService, getCaller: GetToolCaller, runTddPreflight?: typeof preflightTddPlan, userQuestions?: UserQuestionsLike): import("@deepseek-ai/dsh-tools").ToolDefinition[];
