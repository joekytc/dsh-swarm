# KB ref / fallback fix

## 问题

- 旧 KB ref `projects/dsh-dashboard-copy/checklists/简知企微管家优化V1.3` 无 `.md`，当前开工入口拒绝。
- DSH Web 重启后内存丢失，当前恢复顺序过度依赖内存/workspace，而不是精确 `restoreRef`。
- 远端 KB 不可用时，当前只在 remote/local 配置模式间二选一，未运行时回退本地 llm-wiki KB。
- `source:'kb'` 未区分 remote/local，无法判断真实落点。
- `checklist-ref-invalid` / `draft-write-uncertain` 诊断过粗，Agent 容易继续盲试。

## 实施方案

- 精确 `restoreRef` 为最高权威；读取成功即按该 ref 内容继续。
- 旧 checklist ref 可无 `.md`；合法 checklist 命名空间内允许原地读写。
- 开工恢复先读 ref，从机读清单的 `manifest.repo.localPath` 推导仓库，再核对当前 cwd。
- 保存写入优先级：配置远端 KB → 本地 llm-wiki KB → 临时草稿。
- 返回增加 `kbBackend: 'remote' | 'local' | 'temp'`、`remotePending`、`fallbackReason`。
- 错误细化为 `temp-checklist-expired`、`checklist-readback-path-mismatch`、`legacy-ref-unsupported`、`workspace-unknown-after-ref-read`。

## 验收标准

- 旧无后缀 KB ref 可读可更新，更新后仍返回同一 ref。
- 重启内存丢失后，仅凭新 ref 能恢复并建链。
- 远端 KB 可用 → `source:'kb'`、`kbBackend:'remote'`。
- 远端不可用、本地 KB 可用 → `source:'kb'`、`kbBackend:'local'`、`remotePending:true`。
- 两边不可用 → `source:'temp'`、`kbBackend:'temp'`，不得假报 KB。
- 手改/并发写入导致内容变化 → `draft-write-conflict`，不自动覆盖。
- 相关 tests、typecheck、build、git diff --check 全绿；OCR 三文件保持不变。

