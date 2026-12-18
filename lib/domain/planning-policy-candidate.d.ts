import type { PolicyBody } from './execution-contract.js';
import { type PlanningChecklist } from './planning-checklist.js';
/** Propose explicit defaults for human review; this function never issues approval. */
export declare function buildPlanningPolicyCandidate(checklist: PlanningChecklist, baselineSha: string | null, additionalBaselines?: readonly (string | null)[]): PolicyBody;
