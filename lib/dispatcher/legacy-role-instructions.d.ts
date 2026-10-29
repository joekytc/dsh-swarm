import type { VPhase } from './phase-model.js';
import type { TddPlanV1 } from '../domain/tdd-plan.js';
import type { Task } from '../domain/types.js';
/** Dynamic legacy rules remain in the runtime body so them leaving the stable kernel does not weaken legacy behavior. */
export declare function legacyRoleInstructions(task: Pick<Task, 'assignee'>, mode: 'remote' | 'local'): string;
/** V is a session, not a task; preserve stage selection rules while the legacy chain still enforces them. */
export declare function legacyVInstruction(mode: 'legacy' | 'v2'): string;
/** Route legacy failures without restoring the retired blanket human-escalation kernel. */
export declare function legacyDErrorRouting(): string;
/** Preserve the legacy frozen-plan method only while the legacy receiver enforces it. */
export declare function legacyDPlanInstructions(plan: TddPlanV1 | null): string;
/** Dynamic legacy execution rules are supplied to initial, rework and resumed D sessions. */
export declare function legacyDInstructions(plan: TddPlanV1 | null): string;
/** 每阶段建卡的 body 生成指令（角色定位确定性模板，消除 V 自由发挥导致的角色漂移）。
 *  P=计划者（绝不执行）、D=唯一执行者（TARGET_REPO 必须取自规格卡 file-prefetch 附件 ref，禁止回退/猜测）、
 *  W=KB 同步（绝不执行代码）。V 把对应模板写入 kanban_create 的 body。 */
export declare const LEGACY_PHASE_INSTRUCTIONS: Partial<Record<VPhase, string>>;
export declare function buildLegacyPhaseInstruction(phase: VPhase, ctx: {
    chainId: string;
    taskId?: string;
    executionContractVersion?: 2 | null;
}, kbMode: 'remote' | 'local'): string;
