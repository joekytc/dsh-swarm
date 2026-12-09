# 收尾复查与清理候选

## 复查结论

- 上轮误覆盖后，W3 的在途发布检查被错误地留在 W2 分支中。已恢复共用检查；`tests/services/contract-publication-production.test.ts` 33/33 通过，exit 0。此前把两个 W3 测试失败归为旧基线的结论错误。
- 已找回误覆盖前 14:37 的 Git 暂存快照 `261e263336b4bfd3e1991f2cb89eee4337c4747a`。与该快照逐文件比较，`assembly.ts` 仅格式和注释不同；`contract-publication.ts` 的在途检查作用域及重试读取顺序已恢复，剩余差异为声明位置、注释和排版。该快照不能证明 14:37 之后、误覆盖之前没有其他未保存改动。
- 自动合入尚未完成安全验收：空会话列表不能证明工作区无其他进程；陈旧锁回收存在并发交错风险；首次审计失败后的重试入口未证明可达。这些是待单独验证或修复的功能风险，不属于本轮死代码删除。
- `runMergeGate` 仍是一个约 200 行函数，当前只有阶段注释，并未拆成三个独立函数；同输入的结果、事件和评论尚无完整对照验证。

## 后续处理

- 工作区静默证明不足时，生产合入入口不传入不可靠的会话列表证明；工作区存在时在推送前停止并保留现场。宿主缺少可信证明，当前不能宣称自动合入闭环可用。
- 陈旧锁回收增加独立的跨进程回收锁；无法识别的锁保持停止。回收锁本身若因进程崩溃残留，需人工排查，不自动删除。
- 看板在收尾异常时提供“重试收尾”；服务端校验浏览器身份与 V2 链状态，并重新执行原有收尾核验，不记录虚假的人工合入确认。
- 已清理局部 `unique`、局部 `sameIdentity`、`discoverPatternFiles` 和 `readAt`；其余候选继续保留，避免未经充分验证扩大清理范围。

## 清理候选（待用户确认）

| 位置 | 候选 | 依据及验证 |
|---|---|---|
| `src/dispatcher/contract-context.ts` | 局部 `unique` | TypeScript 未引用检查及本文件引用复查未发现调用；运行角色合同测试。 |
| `src/dispatcher/task-context.ts` | `hasPlanParent` 未使用的局部计算 | TypeScript 检出，检查初始化及 W2/W3 判定后再删；运行角色上下文测试。 |
| `src/domain/runtime-projection.ts` | 局部 `sameIdentity` | 本文件只有定义，其他文件同名实现仍在使用；运行运行时投影测试。 |
| `src/domain/kanban-service.ts` | 局部 `currentReworkQualityWindow`、未调用的私有 `humanAcceptanceScenariosOf` 方法 | 本文件调用关系显示无引用；同名领域函数及 `expectedAcceptanceScenarios` 仍有调用，必须保留；运行返工预算和人工验收测试。 |
| `src/services/contract-production.ts` | `discoverPatternFiles` | 未发现调用；其依赖的文件范围与模式匹配辅助函数仍在使用，不能一并删除；运行受控执行测试。 |
| `src/services/tdd-plan-preflight.ts` | 局部 `readAt` | 未发现调用，其他文件读取路径不应删除；运行 TDD 预检测试。 |
| `src/tools/planning-tools.ts` | `readWikiPageWithAbort`、`writeWikiPageWithAbort`、仅供二者使用的 `withAbort`、`assertWikiPageRead`、`sha256`、`remoteChecklistRefToLocal` | 未发现生产调用；删除前逐项检查取消处理和 KB 恢复真实入口，再跑相关测试。 |
| `src/services/tdd-bootstrap.ts` | `DEFAULT_VERIFIED_STACKS` | 未发现引用；删除前确认运行时默认值来源，再跑 bootstrap 测试。 |
| `scripts/prompt-attention-report.mts` | 局部 `asTextMetric` | TypeScript 未引用检查检出；删除前检查脚本入口及输出快照。 |
| 多处源码与测试 | 未引用的类型、导入和局部变量 | TypeScript `--noUnusedLocals --noUnusedParameters` 检出；逐项排查变量初始化是否有副作用，不按名称批量删除。 |

## 暂缓清理

- `src/routes/prefix-router.ts` 的 `rejectChecklistConfirmationConflict` 没有调用，但其注释描述需求确认冲突闸门。定向测试 1/4 通过、3/4 失败（exit 1）：直接和内存入口先返回 `execution-contract-v2-required`，不能据此断言当前 V2 路径已覆盖或失效。先用真实 V2 夹具核验，再决定修复还是删除。
- `src/services/kanban-provider.ts` 的额外 lint 相关私有方法无生产调用，但测试和探针仍直接调用；应先核对当前 V2 验证范围和测试迁移，再单列处理。
- 旧版需求链的历史读取、事件投影和恢复兼容代码不因为 V2 唯一执行就自动视为可删除。

## 范围与局限

本轮对源码、客户端和测试运行 TypeScript 未使用声明扫描，并对高价值候选做名称和调用点检索；扫描并不证明动态调用、运行时反射及所有注释均已覆盖。尚未实施上述清理，须先确认清单。工作区包含其他会话的大量未提交修改，不应通过重置、清理或批量暂存处理。
