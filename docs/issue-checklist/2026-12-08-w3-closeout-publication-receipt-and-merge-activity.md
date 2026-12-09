# W3 收尾被发布回执失效与合入活动关卡永久挂起

## 问题
- 原始反馈：W3 卡完成归档后进入合入，看板报 contract-publication: V2 W3 lacks an independently verifiable accepted D/DT source and verified publication record; chain-final status is unverified；「重试收尾」返回 closeout remains incomplete; inspect the chain details before retrying。
- 链/任务/角色：链 ch_1_mx7jdurg，W3 卡 t_1_mxd3bmpi，D 交付 t_1_mx99ni6p，DT 复审 t_2_mx99ni6p。
- 预期行为：accepted 交付的归档页保持可自证（落盘正文与发布回执一致），收尾审计通过后合入门禁放行，链进入完成态。

## 结论
- 成立性：已发生（运行时事件、发布页字节与源码一致）。
- 运行时事实：seq=6466 task/completed（W3）；seq=6467/6473 chain/audit-warning（contract-publication）；seq=6475 chain/closeout-stage（audit-verified）；seq=6476 task/commented：merge-failed: host worktree activity could not be verified; merge and cleanup are held。
- 源码事实（两处断链）：
  1. src/wiki/kb-linkage.ts 的完成钩子把「关联文档」区块追加到已盖章的发布页；发布回执 contentDigest/result.sha256 仍指向追加前的正文，落盘正文因此与回执不一致，verifyCompletedW3Publication 判定失败。
  2. src/dispatcher/merge-gate.ts 的 runMergeGate 在推送前要求 verifyWorktreeIdle 证明交付 worktree 无宿主活动；src/dispatcher/merge-activity.ts 早已提供唯一判定源 verifyWorktreeHasNoLiveActivity，但生产收尾 mergeDAfterReview(kanban, chainId) 从未传入该核验器，于是 !verifyWorktreeIdle 恒真，合入被永久挂起。
- 推断或未知：修复后的真实合入（推送 origin、清理 worktree）需在重启后的桌面端重放一次「重试收尾」验证。

## 证据时间线
| 顺序 | 来源与定位 | 观察到的事实 | 能证明/不能证明 |
|---|---|---|---|
| 1 | events.jsonl seq=6455/6456 | contract/publication-checkpoint + contract/publication-recorded，回执摘要 45ad4a7e… | 证明发布回执已落库 |
| 2 | wiki/sources/ch_1_mx7jdurg/*.md 落盘字节 | 页面 sha256=df3c79db…，去掉尾部 168 字节「关联文档」区块并补回末尾换行后 sha256=45ad4a7e… | 证明落盘正文被互链钩子改写，回执因此失效 |
| 3 | dispatcher.log 08:10:31 | published page reconcile chain=ch_1_mx7jdurg restored=W2,W3 | 证明还原后页面摘要与回执一致 |
| 4 | events.jsonl seq=6475 | chain/closeout-stage（audit-verified） | 证明收尾审计在还原后已通过 |
| 5 | events.jsonl seq=6476 | host worktree activity could not be verified | 证明合入被活动关卡挂起，与发布问题相互独立 |
| 6 | src/dispatcher/merge-activity.ts + assembly.ts | 判定源存在且有单测，生产收尾未接线 | 证明「永久挂起」是接线缺失，不是运行时抖动 |

## 根因与同类排查
- 根因一：发布回执与落盘正文不是同一个权威面。互链钩子在回执落库后改写页面，使「可证明」的自证基础被自己破坏。
- 根因二：fail-closed 关卡缺少可达的判定源接线。守卫写了、判定源写了，但生产路径没接，守卫就变成永久否决。
- 促成因素：收尾路径的早退分支（证明不可用 / 证明变化 / 审计异常）不留日志，导致现场无法定位，只能看到「收尾重试失败」。
- 相关角色/入口：所有 V2 的 W2/W3 发布页都受根因一影响（同一链的 W2 页面同样被追加过 168 字节并被还原）；所有需要 runMergeGate 的链都受根因二影响。

## 推荐方案
- 改动边界：
  1. src/services/contract-publication.ts：发布前把清单页链接写进正文，回执摘要覆盖最终落盘字节；新增 reconcilePublishedPage / reconcileChainPublications，只按摘要证明把被改写的页面还原成回执正文。
  2. src/wiki/kb-linkage.ts：互链钩子不再改写带发布回执的页面；抽出清单链接解析与区块生成，供发布路径复用。
  3. src/dispatcher/assembly.ts：审计前先做页面还原；收尾早退分支全部留日志（chain-status-* / proof-unavailable / proof-changed / audit-error）。
  4. src/dispatcher/merge-activity.ts + src/dispatcher/merge-gate.ts：新增 buildWorktreeIdleVerifier，并把核验器改为 mergeDAfterReview 的必填参数——漏接线直接编译失败。
- 拒绝/失败时指引：无法证明空闲 → 合并保持、工作区保留；正文与回执摘要无法互证 → 页面不动、审计继续拦截；审计异常 → 记 audit-error 审计警告而不是静默失败。
- 保留的合法能力：发布回执的逐字自证、推送前的活动关卡、远端祖先验收、失败时保留工作区与 feature 分支，全部保留；不放宽任何闸门。
- 不做的事：不把审计降级为「有页面就算通过」；不在摘要对不上时猜测内容；不跳过远端验收。
- 验收条件：定向测试（发布页完整性、活动核验器、合并门禁）通过；typecheck、build 通过；真实链上「重试收尾」产生链完成事件且 origin 目标分支指向交付提交。
- 需用户确认的决策：无（合入目标分支与授权已在链的策略里批准）。

### 第三处断链（2026-12-08 续查）

真实链在通过前两处后继续暴露出第三处：合入已在远端验收（seq=6480 remote-verified、seq=6481 merge-done hash=fe8bec72…），工作区已同步（seq=6482 workspace-synced），但清理步骤返回 failed：临时 delivery worktree 里留着 P 清单副本（openspec/changes/…，未跟踪），removeFeatureWorktree 拒绝删除并 return false，合入门禁因此把「已验证的合入」挂成未完成，链永远停在 awaiting-merge-confirm。

- 根因三：清理属于内务，却被当成交付未完成。交付事实（远端已含交付提交 + 主工作区已同步）已经成立；临时 worktree 里有未跟踪产物时正确做法是保留现场并留痕，而不是否决整条链。
- 证据：src/dispatcher/merge-gate.ts 的 result==='merged' 分支里 removeFeatureWorktree 失败直接 return 'failed'；而仓库内既有测试 tests/dispatcher/merge-gate-confirmed.test.ts「preserves a dirty D worktree after remote merge and reports the cleanup problem」期望的正是 result='merged'、chain=completed、worktree 保留、留下 [merge-cleanup-failed] 评论——代码与既有契约相反。
- 修法：清理失败只留痕（[merge-cleanup-failed] + 现场路径），不再阻断链完成；「交付 attempt 未收口」与「宿主活动无法核验」两类仍保持阻断（它们说明交付本身可能还没最终确定）。
- 连带修复：tests/dispatcher/merge-gate-safety.test.ts 的「replays cleanup after completion is interrupted without pushing twice」由基线失败转为通过。

## 问题清单
- 文件：docs/issue-checklist/2026-12-08-w3-closeout-publication-receipt-and-merge-activity.md
- 状态：已修复（待真实验收：链完成事件）

### 第四处断链（卡片显示层，2026-12-08 续查）

链本身已完成（seq=6488 chain/completed，全部 10 张卡 done），但卡片上仍挂着两条红色条目：
「清理异常：feature worktree preserved …」与「⚠ 审计发现 1 条待处理问题：contract-publication …」。
这两条都不是新故障，而是**旧事实在新的完成语义下没有被重新分类**。

- 根因四（清理留痕被当成阻塞告警）：清理失败按新语义已不阻断完成（根因三的修法），
  但客户端仍把 `[merge-cleanup-failed]` 评论塞进 `mergeWarnings`（红色告警位）。同一事件
  在「链未完成」时是阻塞项，在「链已完成」时只是现场留痕——客户端没有按链状态分类。
- 根因五（审计记录只写不闭环）：`chain/audit-warning` 是单向写入的。事件账本显示
  seq=6477 留下的 contract-publication 发现，之后 seq=6478/6484 两次收尾审计复核都
  通过（audit-verified），seq=6488 链完成——但审计记录没有任何闭环事件，旧发现永远
  挂在卡片上。审计快照是「最近一次审计的结果」，不是「永久待处理清单」。
- 证据（事件账本）：6468/6473/6474/6477 四次 audit-warning；6475/6478/6484 三次
  audit-verified（审计通过）；6488 chain/completed。清理评论 6483/6487。
- 修法：
  1. `src/domain/projection.ts`：收尾审计复核通过（`chain/closeout-stage` stage=audit-verified，
     带证据摘要）时闭环该链未确认的审计发现（新增 resolvedAt/resolvedSeq/resolvedBy），
     与人工确认（confirmedAt）分开：复核闭环是机器结论，人工确认是人的决定。
  2. `client/workflow-model.ts`：清理失败按链状态分类——链已完成 → 中性留痕
     「临时资源已保留（不影响完成）」；链未完成 → 仍是阻塞告警。收尾状态同步改为
     「远端已合入，本地已同步，临时资源已保留」。
  3. `client/WorkflowRail.tsx` + `client/kanban.css`：闭环后的审计与现场留痕用中性样式
     （`dsh-kb-chain__note`）渲染，不再占用红色告警位；已完成链的状态胶囊改用成功色。
- 验证（真实账本重放，部署产物 lib/）：链状态 completed；`mergeWarnings=[]`；
  `closeoutNotices=[临时资源已保留（不影响完成）：…]`；`closeoutStatus=远端已合入，本地已同步，临时资源已保留`；
  审计 `warnedSeq=6477 → resolvedAt=1796718940374, resolvedBy=system`。
- 遗留（已知、不在本次范围）：运行中进程里的新审计警告走 `emit()` 的 seq=-1 预提交路径，
  与重放路径的 seq 语义不同，实时闭环判定应改用事件顺序而非 seq 比较（3 行改动，待部署窗口）。
