# 调用方与交接

| 源码边界 | 实际消费者与处理 |
| --- | --- |
| `tools/planning-tools.ts` → `domain/planning-checklist.ts` → `services/planning-evidence-verifier.ts` | 浅层 draft 映射成六段 spec 和 canonical 清单。acceptance 逐条进入用户故事，并成为 V2 policy targets。设计和交互进入 impl_decisions。sources、prdCollection、clarifications、doubts、risks 和 placeholders 保留原语义。findings 的路径、行号和原文由服务核验。 |
| `services/tdd-plan-preflight.ts` → `domain/planning-policy-candidate.ts` | 既有测试事实进入 existingRunner，测试意图进入 spec.testing。Git 基线、文件哈希、能力、必要的 RunnerScan 及策略候选从服务端派生。精确范围、依赖与环境副作用沿 V2 policy 验证。 |
| `tools/planning-tools.ts` → `wiki/page-path.ts` → `tools/main-session-tools.ts` | 命名清单使用真实标题。KB / 临时引用按路径重新读取，存量 hash 页保留。同名新写入查重，编辑显式提供 restoreRef。同进程按目标串行写入，远端 API 不提供条件 PUT。 |
| `tools/main-session-tools.ts` → `services/planning-start-confirmation.ts` → `routes/prefix-router.ts` | 当前清单和快进 SHA 进入同次用户确认。确认后核对清单字节、基线、硬能力、会话、仓库及准入模式。acceptance 复用原收据，open 仍校验 readiness。链与 SpecCard 使用批准的基线。 |
| `routes/prefix-router.ts` → `domain/kanban-service.ts` → `tools/spec-card-tools.ts` | 保留仓库附件和 checklist identity。清单原始来源可能来自 KB 或临时文件，P 的 spec_card_view 通过不可变批准附件取得完整清单；匹配批准规格后才返回。 |
| `roles/toolsets.ts` → `tools/tdd-bootstrap-tool.ts` → `services/tdd-bootstrap.ts` | 旧 D 工具读已批准 SpecCard.tddPlan，核对注册 worktree 后执行历史 plan 的写文件、安装与探针。旧已批准链继续兼容。新语义草稿不接受这些字段，新草稿开工拒绝文件级 bootstrap。P 制定详细方案，D 执行项目方法。 |

## 手动验收

1. 在真实 DSH Web 顶层会话打开目标 Git 仓库，使用包含交互、PRD 链接、可验证验收和既有 runner 的需求。对照实际读取范围与父 Agent 查证结果。
2. 保存并记录调用次数、`source` 和 `ref`。KB 模式核对 basename 等于需求标题。清理会话缓存或重载插件后，用同一个 `ref` 恢复草稿。
3. 在保存和点开开工卡之间，让目标分支发生无关快进。确认卡应展示新 SHA 和原验收。确认一次并重复请求，核对返回同一链和首卡状态。
4. 另取独立草稿，在确认卡打开期间改动相关事实、草稿或权限。旧确认应被拦截。另验取消与不足的 PRD 均无新增链。
5. 在 P 读取 `spec_card_view`，对照来源、交互决定、验收、测试事实与批准 SHA。记录会话、时间、确认次数、清单引用、链号及首卡实际状态。
