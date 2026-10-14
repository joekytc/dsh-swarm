import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { BoardState, ReviewEvidence, Task } from '../domain/types.js';
import { formatIssues, isVoidReview, type ChainOrchestration } from './phase-model.js';

/** 评审卡 completed 处理（交付质量链）：读 handoff 的 review_evidence verdict 分流。
 *  pass → recordReview(passed) + 推进；fail → recordReview(failed) + createReworkTask + 新建复审卡；
 *  reviewAttempt ≥ maxReworksPerRole → review/gave-up + [review-final] 证据链（链保持）。
 *  严禁对已完成的上游 P/D 调 blockTask（done 不可变；返工走新 rework 卡）。 */
export async function handleReviewCompletion(
  deps: { kanban: KanbanService; configProvider: ConfigProvider },
  chainId: string,
  orch: ChainOrchestration,
  reviewTask: Task,
  state: BoardState,
): Promise<'advanced' | 'rework' | 'gave-up'> {
  if (isVoidReview(reviewTask, state.events)) return 'gave-up'; // 作废评审卡不处理（编排层已过滤，此处双保险）
  const role = orch.phase === 'pt' ? 'pt' : 'dt';
  const handoff = state.handoffs.get(reviewTask.id);
  const evidence = (handoff?.metadata?.['review_evidence']) as ReviewEvidence | undefined;
  if (!evidence) return 'gave-up'; // 无证据（异常路径；完成闸已拦）
  // 幂等：该评审卡已有 review 终态事件（重启恢复 / 人工恢复后重入）→ 按**最后一条** review 事件判定：
  // passed / waived → 推进；failed / gave-up → 保持（等返工链或人工裁决）。
  // 2026-09-15 修正（ch_1_mu235xfz 死结第二节）：旧实现用布尔 OR，gave-up 恒落 'rework' →
  // 人工豁免/恢复后重入仍走不出去（该分支在 getVAgent 之前，纯空转零事件）。
  const lastReview = [...state.events]
    .reverse()
    .find((e) => e.taskId === reviewTask.id
      && (e.kind === 'review/passed' || e.kind === 'review/failed' || e.kind === 'review/gave-up' || e.kind === 'review/waived'));
  if (lastReview) {
    return lastReview.kind === 'review/passed' || lastReview.kind === 'review/waived' ? 'advanced' : 'rework';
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
  if (!currentTarget) return 'gave-up';
  // root = 沿 reworkOfTaskId 链到顶（原任务），reviewStatus 落在原任务上
  let root = currentTarget;
  while (root.reworkOfTaskId && state.tasks.get(root.reworkOfTaskId)) root = state.tasks.get(root.reworkOfTaskId)!;

  if (evidence.verdict === 'pass') {
    await deps.kanban.recordReview(reviewTask.id, root.id, evidence, 'system');
    return 'advanced';
  }
  // fail
  await deps.kanban.recordReview(reviewTask.id, root.id, evidence, 'system');
  // 收敛闸（2026-09-15 Q7/Q10，治本）：旧账清零后，仅未解决的 critical 允许继续返工；其余降级为
  // 下游「评审遗留建议」并按通过处理 —— 保证必然收敛。ch_1_mu235xfz 教训：4 轮对账 12 条全清仍 fail
  //（"计划自述类"新问题可在返工文本上无限再生），唯一出口是 gave-up 熔断。
  const unresolved = evidence.issues.filter((i) => i.resolved !== true);
  const legacyUnresolved = unresolved.filter((i) => i.legacy === true); // 漏标=false=视为新问题（方向安全）
  // 生效范围（2026-09-15 修正）：仅 PT 计划评审 + 复审轮（reviewAttempt ≥ 1）。
  // 首轮评审保持原语义（high 阻断，给计划 1 轮返工机会，符合"小需求 1 轮返工通过"预期）；
  // DT 评审依据机械实证（test/build/lint/diff），severity 门槛会误放行真问题 → 不适用。
  const isPtReworkRound = role === 'pt' && (currentTarget.reviewAttempt ?? 0) >= 1;
  if (isPtReworkRound && legacyUnresolved.length === 0 && !unresolved.some((i) => i.severity === 'critical')) {
    await deps.kanban.comment(reviewTask.id, [
      `[review-final] 收敛闸：旧账已清零（0 条未修复遗留），本轮 ${unresolved.length} 条新问题无 critical → 降级为下游「评审遗留建议」，本轮评审按通过处理。`,
      '## 降级条目（原文）',
      formatIssues(unresolved) || '  -（无）',
    ].join('\n'), 'system');
    await deps.kanban.recordReview(reviewTask.id, root.id, {
      ...evidence,
      verdict: 'pass',
      downgraded: { from: 'fail', reason: '旧账清零且无未解决 critical（收敛闸）' },
    }, 'system');
    return 'advanced';
  }
  const maxR = deps.configProvider.getEffective().dispatcher?.maxReworksPerRole?.[role] ?? 3;
  if ((currentTarget.reviewAttempt ?? 0) >= maxR) {
    await deps.kanban.reviewGaveUp(reviewTask.id, root.id, 'exceeded max reworks (' + maxR + ')', 'system');
    // [review-final] 证据链：评审时间线 + 最终原因（system 确定性写入）
    const timeline = state.events
      .filter((e) => e.taskId === root.id || e.taskId === currentTarget.id)
      .map((e) => `  - seq=${e.seq} ${e.kind} at=${e.at}`)
      .join('\n') || '  - (无)';
    await deps.kanban.comment(reviewTask.id, [
      '[review-final] 评审超限（' + role + ' gave-up after ' + maxR + ' reworks），不再返工。',
      '## 评审时间线',
      timeline,
      '最终原因: exceeded max reworks (' + maxR + ')',
    ].join('\n'), 'system');
    return 'gave-up';
  }
  // 未超限：createReworkTask（原任务保持 done）+ 新建复审卡（parents=rework，reviewAttempt=rework.reviewAttempt）。
  // 2026-09-03 P/PT 定位决议铁律：复审卡 body 确定性注入上一轮 issues 对账输入——复审卡原为空 body，
  // 对账纯靠模型自觉（ch_1_mtjuukv2 三轮空转的结构根因之一）；输入直接取作用域内 evidence，不查事件。
  const reconcileBody = [
    role === 'pt' ? '## PT 复审任务体要求（计划评审，只读）' : '## DT 复审任务体要求（实现校验+评审，只读护栏）',
    role === 'pt'
      ? 'P 已按上一轮 issues 返工。按 persona 五要素只读评审返工后的计划产物，输出 verdict+issues 入交接 metadata.review_evidence（评审闸要求不变：artifacts_path 或 reviewPage）。'
      : 'D 已按上一轮 issues 返工。按 persona 对返工产物实证校验+评审，输出 verdict+issues 入交接 metadata.review_evidence。',
    '## 上一轮评审未通过 issues（必须先逐条对账，再提新问题）',
    formatIssues(evidence.issues) || '  -（无）',
    '对账规则：每条旧 issue 给出三态结论——已修复（resolved=true）/未修复（resolved=false，detail 原样沿用）/部分修复（resolved=false，detail 注明剩余部分）；未修复旧 issue 必须原样保留在 issues 中，禁止跳过对账只提新问题。',
  ].join('\n');
  const rework = await deps.kanban.createReworkTask({
    sourceTaskId: currentTarget.id,
    reviewTaskId: reviewTask.id,
    reason: 'review failed',
    issues: evidence.issues, // 2026-09-15 P0-3：issues 全文随卡传递（返工卡 body「本轮修复清单」节）
  }, 'system');
  await deps.kanban.createTask({
    chainId,
    title: role === 'pt' ? '计划复审' : '实现复审',
    assignee: role,
    mode: role === 'pt' ? 'review-plan' : 'review-impl',
    parents: [rework.id],
    reviewAttempt: rework.reviewAttempt,
    body: reconcileBody,
  }, 'v');
  return 'rework';
}
