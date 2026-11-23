# BLOCKED

- 无可用 DSH Web 会话：真实生产链保存、重载恢复、一次 Ask Me、重复建链与 P 读取未由负责人执行；自动化不能替代。
- 远端 KB 跨进程条件写：当前 KB API 无 revision/ETag；实现同进程串行与写后读回，跨进程竞态仍无法证明无损，保留为已知限制。单进程远端故障回退本地 KB 已实现。
- 无可核实测试方法：语义草稿可保存但 `runnerUnavailable` 不能开工；旧 bootstrap/RunnerScan 草稿需补齐现有测试事实后确认。


