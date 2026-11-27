# PROGRESS

- 目标：保存→恢复→一次确认→唯一建链；设计/验收/来源/测试事实交 P；保留授权与验收闸门。
- 顺序：任务0盘点→浅层草稿与标题命名→恢复/幂等→基线/确认绑定→独立审查→修复→验证。
- 基线：`main` ahead 107；OCR 三文件保留。默认 npm/tsc/esbuild 不可用，改用已装 Node 22 + dsh-infra TypeScript + 同版本 esbuild；未改依赖。
- 实施证据：语义草稿、旧清单兼容、精确 restoreRef、KB/temp 区分、快进重绑、确认失效、唯一链、P 不可变快照已落源码与测试。
- 独立审查：主流程与闸门成立；发现 dirty 状态、测试缺口、P3 remote 事实。已补 dirty/remote 捕获及 runnerUnavailable 正反例。
- 验证：typecheck exit 0；定向 Vitest 11 files/343 tests pass，exit 0；build exit 0 且生成 `lib/client.js`。
- 最终核对：build 前后 OCR 三文件 SHA-256 相同；`git diff --check` exit 0；真实 DSH Web 留给用户，见 BLOCKED.md。
- KB ref/fallback 补充：旧无 `.md` ref 原地更新、精确 ref 优先恢复、远端→本地→temp 回退、返回 `kbBackend/remotePending`、ref 错误细化；新增旧 ref 与本地回退测试。
- 补充验证：typecheck exit 0；相关 Vitest 11 files/345 tests pass，exit 0。
- 后端一致性修复：`wikiForRef` 贯穿 openspec 初读、确认复读、写回与候选恢复；local ref 全程走 local KB。新增 local fallback → openspec 建链回归测试。
- 最终验证：typecheck exit 0；相关 Vitest 11 files/346 tests pass，exit 0；build exit 0；OCR SHA 不变；diff check exit 0。
- 完成工具硬闸：runner setup 后必须同时验到 `tools.get('kanban_complete')` 与（宿主提供时）`tools.schemas()` 中的模型可见 schema；任一缺失即 fail-closed，不写 marker、不发 followup。
- 覆盖与验证：新增 P/W/D/PT/DT 正向 + get/schema 缺失反例；负责人复跑 6 files/287 tests pass exit 0；typecheck/build/diff check exit 0；OCR 三文件哈希未变。
- 现场限制：真实 DSH Web 需 reload/重启加载新 `lib` 后验证；旧卡若已 comment-only 收尾，需走正式续跑或重新派发，不能靠 comment 流转。
- P 交付自解释：`kanban_complete` 的 P 工具说明显式提示 `execution_plan.bootstrap` 必须是数组、六类风险各一次、lowRisk 五布尔加 reason、pt_decision.needed 与风险一致且 reason 非空。
- checklist 覆盖：P 的 `targetIds` 可精确命中 `tasks.md` 章节标题或 `dsh-task` 条目正文；普通正文提及不放行，错误文案给出允许来源。
- 本轮验证：typecheck exit 0；8 files/362 tests + 3 prompt files/33 tests pass exit 0；tsc build exit 0；client build exit 0；diff check exit 0；OCR 三文件 SHA-256 前后一致。
- 已知环境限制：`tests/roles/contract-prompt-matrix.test.ts` 因仓库 `node_modules/zod` 不完整而无法收集；这是既有依赖安装问题，未改依赖。真实 DSH Web 仍需用户重载后验收。




