import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { BoardState, Task } from '../domain/types.js';
import { type ChainOrchestration } from './phase-model.js';
/** 评审卡 completed 处理（交付质量链）：读 handoff 的 review_evidence verdict 分流。
 *  pass → recordReview(passed) + 推进；fail → recordReview(failed) + createReworkTask + 新建复审卡；
 *  reviewAttempt ≥ maxReworksPerRole → review/gave-up + [review-final] 证据链（链保持）。
 *  严禁对已完成的上游 P/D 调 blockTask（done 不可变；返工走新 rework 卡）。 */
export declare function handleReviewCompletion(deps: {
    kanban: KanbanService;
    configProvider: ConfigProvider;
}, chainId: string, orch: ChainOrchestration, reviewTask: Task, state: BoardState): Promise<'advanced' | 'rework' | 'gave-up'>;
