# 0.6.0 P0 · 第 3 轮到限停止，真实链验收未完成

- 候选构建后在原 smoke 工作区按 session 文件修改时间核查，原始输出 candidate-built 2026-12-15T17:56:16.954Z changed task/V sessions 0。真实同型样本 0/3，两个中位数、acceptance、DT verdict 均无新结果。保留未部署候选，未据此宣称改善或退化。
- 第 3 轮 diff -qr 分别比对 src、scripts、tests 与隔离候选，均无差异，exit 0。npm run typecheck、npm run check:prompt、git diff --check 均 exit 0。
- npx vitest run tests/tools/contract-tools.test.ts tests/tools/p0-review.test.ts tests/roles/p0-read.test.ts tests/dispatcher/p0-*.test.ts --maxWorkers=2 --minWorkers=1 → Test Files 7 passed (7) / Tests 49 passed (49)，exit 0。测试宿主打印 systemPrompt.getSectionOrder is not a function，走提示词降级路径，未用此结果证明线上实例加载。

- 同型真实链复测缺口。原链 D 的 tool/call seq 133 执行 git commit，179/184 交付 98a0e3c。本任务禁提交且仅允许插件内指定文件改动。现有 host-runner-prompt-live-entry.ts 只派 P，不覆盖 D、DT 和 W3。历史日志只计一次，不当作新样本。未取得三条新链前，验收、DT verdict 与中位数待证。
- 生产日志读取范围见 src/services/kanban-provider.ts:367–381。DT 只准读当前父卡，test 类型被明确拦截。保留此边界。
- 构建产物 lib 有 339 个跟踪文件，按白名单在临时副本构建。现有实例加载状态另计。

## 验证记录（exit 为进程退出码）

### 本地质量门

```text
npm run typecheck
> tsc -p tsconfig.json --noEmit
exit 0
npm run check:prompt
提示词预算（轨 1 相对 + 轨 2 绝对）全部达标。
exit 0
npx vitest run --maxWorkers=2 --minWorkers=1
 Test Files  255 passed (255)
      Tests  3841 passed (3841)
   Duration  357.61s (transform 12.51s, setup 0ms, collect 89.71s, tests 487.21s, environment 8.12s, prepare 42.30s)
exit 0
npm run build
> tsc -p tsconfig.build.json && npm run build:client
> node scripts/build-client.mjs
build:client -> /private/tmp/swarm-w3.RBqbUi/lib/client.js (510002 bytes)
exit 0
```

- 原有失败集合仅 tests/tools/dt-recheck-production.test.ts:292，本次未复现。最终新增失败 0，新增用例 39，跳过 0。
- 首次集成 5 failed | 3836 passed (3841)，exit 1。spec/event 引用被误删、快照绕过 renderTurnDelta。恢复引用和原测量入口后 89 passed (89)，exit 0，随后全量通过。
- 原始日志保存在 /tmp/dsh-baseline-test.log、/private/tmp/swarm060.7c54Dx/{prompt.log,full.log} 和 /private/tmp/swarm-w3.RBqbUi/{final-prompt.log,full.log}。后者是最终候选，未写仓库 lib。

### 反向验证

均使用隔离 DSH_HOME 与 npx vitest run，红 exit 1、绿 exit 0。原版对照使用 HEAD 78d4ec50 的临时副本。

| 范围 | 红 | 绿 |
|---|---|---|
| tests/tools/{contract-tools,p0-review}.test.ts | 3 failed / 11 passed，unexpected contract tool argument；promise resolved instead of rejecting | 14 passed，补 DT 父卡过期用例后 15 passed |
| tests/dispatcher/p0-benchmark.test.ts | 合并失败类别、目录前缀变异各 1 failed；复核发现数值丢失及空链误采 2 failed | 12 passed |
| tests/roles/p0-read.test.ts | 6 failed / 1 passed | 7 passed |
| tests/dispatcher/p0-b1.test.ts | 2 failed；预算 maxLine 213>200 | 3 passed；预算 DT 194 |
| tests/dispatcher/p0-b2.test.ts | 6 failed | 6 passed |
| tests/dispatcher/p0-b4.test.ts | 6 failed | 6 passed |

### 历史链 ch_1_mxoiirwg（未产生新调用）

npx vite-node scripts/prompt-benchmark-collect.mts --chain=ch_1_mxoiirwg --out=/private/tmp/swarm060.7c54Dx/collected.json，exit 0。npx vite-node scripts/prompt-benchmark-report.mts --run=/private/tmp/swarm060.7c54Dx/collected.json --out=/private/tmp/swarm060.7c54Dx/report.md，exit 0。

- 五卡 123 calls / 13 isError (10.6%)，含 V 133 / 13 (9.8%)。13 次完成调用中 completionToolFailures=2，completionPreflightFailures=1，合计 3 (23.1%)。promptUsageLines=5，warnings=[]。V JSON 4.1%，缺同计划建卡等价性，B3 暂缓。
- node --input-type=module 历史事件切片重放，exit 0。DT 89 原版/候选均 false 4，94 原 true 0 → invalid-review-references: review.evidenceRefs[5] is not available in the current evidence index，104 按 dryRun 重放均 true 0。snapshot and events unchanged。
- 同输入代码重放按 P/W2/D/DT/W3 排列，首卡 4475/6854/8102/13515/5587 → 4113/6051/7299/9292/4760；五个行动标题由续跑变为本轮行动。引用最长 58/96/96/186/127，整包最长行 193/1036/1036/701/211。DT 有 5 个 runId，无 stdout=runs/ 路径。历史真实快照为 5154/7533/8898/14321/6266，与构建重放口径不同。
- 未取得新实例的三次同型真实链，工具往返变化未知，未触发有实测依据的撤回。未声明 acceptance、DT 或收益达标。

---
历史记录（78d4ec50，非本轮阻塞）

# Blocked

- Vitest execution blocked by native Rollup module code-signature failure after dependency runtime installation. Command: `rtk run './node_modules/.bin/vitest run tests/services/worktree-binding.test.ts tests/services/delivery-worktree.test.ts'`. Original error: `ERR_DLOPEN_FAILED ... rollup.darwin-arm64.node ... code signature ... Team IDs`. Recovery condition: run tests with a trusted matching native dependency installation.
- Vitest is runnable again; the earlier Rollup native-module failure no longer reproduces. `tests/dispatcher/agent-runner.test.ts` and `tests/services/planning-start-confirmation.test.ts` still fail 97 tests on the HEAD baseline worktree, so those failures predate this change.
- Full downstream evidence consumer audit remains incomplete. Impact: cannot claim all contract, DT, W3 and real-chain paths verified.
- Merge follow-up remains a separate phase. `merge-gate.ts` still models `targetBranch` and `featureBranch` separately, while `merge-proof.ts` and `assembly.ts` still use D execution-directory existence during closeout recovery. Do not delete these files or silently reuse them for checkout-mode closeout. Recovery condition: define and test a separate merge/closeout contract.
- In-repo worktree creation lifecycle needs an explicit product decision. With `targetBranch` as the sole D branch authority and approval requiring live checkout branch equality, Git cannot create a second worktree on the same already-checked-out branch. Current implementation accepts an already-created `<repo>/.worktree/<name>` bound to the approved branch and fails closed for missing/unregistered paths. Recovery condition: authorize a lifecycle rule for creating or pre-provisioning the target branch worktree without introducing a second branch authority.

Out of scope per confirmed plan: PR creation/merge, protected-branch release, merge-gate follow-up merge strategy, merge-proof, assembly closeout recovery, unrelated role rewrites, new dependencies, legacy execution compatibility.
