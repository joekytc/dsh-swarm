# 0.6.0 P0 · 第 3 轮到限停止（旧台账见 78d4ec50:PROGRESS.md）
- W0 HEAD 78d4ec50，npx vitest run --maxWorkers=2 --minWorkers=1 → Test Files 1 failed | 248 passed (249)，Tests 1 failed | 3801 passed (3802)，skip 0，exit 1。/tmp/dsh-baseline-test.log
- 唯一既有失败 tests/tools/dt-recheck-production.test.ts:292 records a changed-during-run DT recheck without consuming GREEN capacity。单跑三次均 9 passed (9)，原因未定。
- 隔离原版 /private/tmp/swarm060.7c54Dx，contract-tools 10 passed (10)，npm run typecheck、npm run check:prompt 均 exit 0，输出 prompt.log。
- ch_1_mxoiirwg 原版采集 base.json，5 sessions / 63 calls / 5 promptUsageLines。工具错误 13/123，V 0/10，含 V 13/133。
- transcript call→result 口径。DT 84→85 schema 错，89→90 ok:false，94→95 dryRun 通过，99→100 引用错，104→105 正式成功。3 次失败含 2 次 isError。W2 44→45 发布，49→50、54→55 读取失败。
- W1 A1–A4 已集成。W2 B1/B2/B4 按任务书具体分工落地，B3 JSON 4.1% 缺建卡等价证据，只报告。
- W3 首轮 5 项回归已修复。最终 255 files / 3841 passed，skip 0，typecheck、check:prompt、隔离 build 均 exit 0，输出 /private/tmp/swarm-w3.RBqbUi/。
- 第 3 轮复核 49/49，候选与工作树 src/scripts/tests 一致。历史重放 DT 13515→9292，seq 94 提前检出错误。真实链 0/3，收益未验收，按三轮上限停止。
