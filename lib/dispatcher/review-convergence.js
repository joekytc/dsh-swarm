import { isDeliveryReviewResult, isPlanReviewResult } from '../domain/execution-contract.js';
import { formatIssues, isVoidReview } from './phase-model.js';
/** The one extra requirement a method-revision rework round carries. */
const METHOD_REVISION_REWORK_NOTE = [
    'DT 判定当前已批准方法无法验证本次交付。方法由 D 负责：在现有授权内改用项目已有的验证方法并留证；',
    '确需改动已批准的目标、范围、依赖、权限、环境或验证类型时，用 kanban_request_tdd_revision 提交完整修订候选，',
    '由拥有者会话在 Ask Me 批准后再执行。不得用手工自述代替系统执行记录，也不得把本次修订写成需求 blocked。',
].join('');
/** 评审卡 completed 处理（交付质量链）：读 handoff 的 review_evidence verdict 分流。
 *  pass → recordReview(passed) + 推进；fail → recordReview(failed) + createReworkTask + 新建复审卡；
 *  reviewAttempt ≥ maxReworksPerRole → review/gave-up + [review-final] 证据链（链保持）。
 *  严禁对已完成的上游 P/D 调 blockTask（done 不可变；返工走新 rework 卡）。 */
export async function handleReviewCompletion(deps, chainId, orch, reviewTask, state) {
    if (isVoidReview(reviewTask, state.events))
        return 'gave-up'; // 作废评审卡不处理（编排层已过滤，此处双保险）
    const role = orch.phase === 'pt' ? 'pt' : 'dt';
    const contractRecord = state.contracts?.reviews.get(reviewTask.id);
    const handoff = state.handoffs.get(reviewTask.id);
    let evidence;
    let methodRevision = false;
    if (contractRecord) {
        const expectedReason = role === 'pt' ? 'plan-failure' : 'implementation-failure';
        const expectedTarget = role === 'pt' ? 'plan' : 'delivery';
        // A method revision is a conclusive rejection of the current delivery:
        // the reviewer card completes and the D side owns the method change.
        methodRevision = role === 'dt' && contractRecord.reasonKind === 'method-revision';
        if ((!methodRevision && contractRecord.reasonKind !== expectedReason)
            || contractRecord.target.kind !== expectedTarget)
            return 'gave-up';
        const persisted = await deps.kanban.readContractReviewResult(reviewTask.id);
        if (!persisted)
            return 'gave-up';
        if (role === 'pt') {
            if (!isPlanReviewResult(persisted) || persisted.verdict !== 'fail')
                return 'gave-up';
        }
        else {
            if (!isDeliveryReviewResult(persisted))
                return 'gave-up';
            const conclusive = persisted.acceptance === 'method-revision-required'
                ? methodRevision
                : persisted.acceptance === 'rejected' && persisted.verdict === 'fail';
            if (!conclusive)
                return 'gave-up';
        }
        evidence = { verdict: 'fail', issues: [...persisted.issues] };
    }
    else {
        if (state.chains.get(chainId)?.executionContractVersion === 2)
            return 'gave-up';
        evidence = handoff?.metadata?.['review_evidence'];
    }
    if (!evidence)
        return 'gave-up'; // 无证据（异常路径；完成闸已拦）
    // A failed terminal event can be durable before its rework cycle is. Resume that
    // transaction from the bound result artifact; createReworkCycle is idempotent.
    // 2026-09-15 修正（ch_1_mu235xfz 死结第二节）：旧实现用布尔 OR，gave-up 恒落 'rework' →
    // 人工豁免/恢复后重入仍走不出去（该分支在 getVAgent 之前，纯空转零事件）。
    const lastReview = [...state.events]
        .reverse()
        .find((e) => e.taskId === reviewTask.id
        && (e.kind === 'review/passed' || e.kind === 'review/failed' || e.kind === 'review/gave-up' || e.kind === 'review/waived'));
    if (lastReview?.kind === 'review/passed' || lastReview?.kind === 'review/waived')
        return 'advanced';
    if (lastReview?.kind === 'review/gave-up')
        return 'gave-up';
    if (lastReview?.kind === 'review/failed') {
        const rework = [...state.tasks.values()].find(task => task.chainId === chainId
            && task.reworkReviewTaskId === reviewTask.id);
        if (rework) {
            const followup = [...state.tasks.values()].find(task => task.chainId === chainId
                && task.assignee === role && task.mode === reviewTask.mode && task.parents.includes(rework.id));
            if (followup)
                return 'rework';
            throw new Error('persisted review rework cycle is incomplete');
        }
        if (evidence.verdict !== 'fail')
            return 'gave-up';
    }
    // 被评审任务：复审卡经 reworkOfTaskId/parents 指向 rework 任务；首次评审回退到阶段源任务（done）
    const srcAssignee = role === 'pt' ? 'p' : 'd';
    const srcMode = role === 'pt' ? 'openspec' : 'execute';
    let currentTarget = reviewTask.reworkOfTaskId
        ? state.tasks.get(reviewTask.reworkOfTaskId)
        : reviewTask.parents[0]
            ? state.tasks.get(reviewTask.parents[0])
            : undefined;
    if (!currentTarget) {
        currentTarget = [...state.tasks.values()].find((t) => t.chainId === chainId && t.assignee === srcAssignee && t.mode === srcMode && t.status === 'done');
    }
    if (!currentTarget)
        return 'gave-up';
    // root = 沿 reworkOfTaskId 链到顶（原任务），reviewStatus 落在原任务上
    let root = currentTarget;
    while (root.reworkOfTaskId && state.tasks.get(root.reworkOfTaskId))
        root = state.tasks.get(root.reworkOfTaskId);
    if (evidence.verdict === 'pass') {
        await deps.kanban.recordReview(reviewTask.id, root.id, evidence, 'system');
        return 'advanced';
    }
    // fail
    if (!lastReview)
        await deps.kanban.recordReview(reviewTask.id, root.id, evidence, 'system');
    const maxR = deps.configProvider.getEffective().dispatcher?.maxReworksPerRole?.[role] ?? 3;
    if ((currentTarget.reviewAttempt ?? 0) >= maxR) {
        if (state.runtime.adoptedChains.has(chainId)) {
            // A V2 chain never ends the review lineage with a terminal gave-up. The finite
            // rework budget is exhausted, so the live attempt is interrupted and a trusted
            // continuation grants the next finite window. The lineage history stays intact.
            await deps.kanban.interruptReworkLimit({
                chainId,
                taskId: reviewTask.id,
                role,
                reviewRootId: root.id,
                detail: 'rework-limit: review ' + role.toUpperCase() + ' lineage ' + root.id
                    + ' used ' + maxR + ' reworks; a trusted continuation grants the next finite window',
            });
            await deps.kanban.comment(reviewTask.id, [
                '[review-final-pending] V2 rework budget exhausted; the live attempt interruption has been requested.',
                'If the runtime interruption failed, keep this card stopped and use a trusted continuation or human disposition.',
                `Lineage=${root.id} Role=${role} Budget=${maxR}`,
            ].join('\n'), 'system');
            return 'gave-up';
        }
        await deps.kanban.reviewGaveUp(reviewTask.id, root.id, 'exceeded max reworks (' + maxR + ')', 'system');
        // [review-final] 证据链：评审时间线 + 最终原因（system 确定性写入）
        const timeline = state.events
            .filter((e) => e.taskId === root.id || e.taskId === currentTarget.id)
            .map((e) => `  - seq=${e.seq} ${e.kind} at=${e.at}`)
            .join('\n') || '  - (无)';
        await deps.kanban.comment(reviewTask.id, [
            '[review-final] 评审超限（' + role + ' gave-up after ' + maxR + ' reworks），不再返工' + (role === 'pt' ? '，交用户裁决。' : '。'),
            '## 评审时间线',
            timeline,
            '最终原因: exceeded max reworks (' + maxR + ')',
        ].join('\n'), 'system');
        return 'gave-up';
    }
    // The service owns the lineage budget atomically with card creation. A rejection
    // is the same terminal-quality boundary as reviewAttempt exhaustion: preserve the
    // failed review and route the live attempt through a trusted continuation.
    const reconcileBody = [
        role === 'pt' ? '## PT 复审任务体要求（计划评审，只读）' : '## DT 复审任务体要求（实现校验+评审，只读护栏）',
        role === 'pt'
            ? 'P 已按上一轮 issues 返工。按 persona 五要素只读评审返工后的计划产物，输出 verdict+issues 入交接 metadata.review_evidence（评审闸要求不变：artifacts_path 或 reviewPage）。'
            : 'D 已按上一轮 issues 返工。按 persona 对返工产物实证校验+评审，输出 verdict+issues 入交接 metadata.review_evidence。',
        ...(methodRevision ? [
            '## 方法修订要求（DT 判定当前批准方法无法验证本次交付）',
            '方法由 D 负责：在现有授权内改用项目已有的验证方法并留证；确需改动已批准的目标、范围、依赖、权限、环境或验证类型时，用 kanban_request_tdd_revision 提交完整修订候选，由拥有者会话在 Ask Me 批准后再执行。不得用手工自述代替系统执行记录。',
        ] : []),
        '## 上一轮评审未通过 issues（必须先逐条对账，再提新问题）',
        formatIssues(evidence.issues) || '  -（无）',
        '对账规则：每条旧 issue 给出三态结论——已修复（resolved=true）/未修复（resolved=false，problem/detail 原样沿用）/部分修复（resolved=false，problem/detail 注明剩余部分）；保留原 suggestion/fix、refs、legacy；未修复旧 issue 必须原样保留，禁止跳过对账只提新问题。',
    ].join('\n');
    try {
        const cycle = await deps.kanban.createReworkCycle({
            sourceTaskId: currentTarget.id,
            reviewTaskId: reviewTask.id,
            reason: methodRevision ? 'method revision required' : 'review failed',
            issues: evidence.issues,
            ...(methodRevision ? { note: METHOD_REVISION_REWORK_NOTE } : {}),
            followup: {
                title: role === 'pt' ? '计划复审' : '实现复审',
                assignee: role,
                mode: role === 'pt' ? 'review-plan' : 'review-impl',
                body: reconcileBody,
            },
        }, 'system');
        return cycle ? 'rework' : 'advanced';
    }
    catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('rework-limit:'))
            throw error;
        if (state.runtime.adoptedChains.has(chainId)) {
            await deps.kanban.interruptReworkLimit({
                chainId,
                taskId: reviewTask.id,
                role,
                reviewRootId: root.id,
                detail: error.message + '; a trusted continuation grants the next finite window',
            });
            await deps.kanban.comment(reviewTask.id, [
                '[review-final-pending] V2 rework budget exhausted; the live attempt interruption has been requested.',
                'If the runtime interruption failed, keep this card stopped and use a trusted continuation or human disposition.',
                `Lineage=${root.id} Role=${role} Budget=${maxR}`,
            ].join('\n'), 'system');
            return 'gave-up';
        }
        await deps.kanban.reviewGaveUp(reviewTask.id, root.id, error.message, 'system');
        return 'gave-up';
    }
}
