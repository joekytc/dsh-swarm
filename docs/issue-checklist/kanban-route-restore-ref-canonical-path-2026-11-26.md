# kanban_route restoreRef 回读路径不一致（2026-11-26）

## 问题与运行时事实

- 会话：`session-d6d48201-d6c4-4f12-a17e-22ed177a73ce`
- 用户报告：`kanban_route` 返回 `checklist-readback-path-mismatch`，未创建实施链；此前 KB 页面可读取。
- 本地持久事件与 dispatcher 日志未找到该会话记录；运行时证据来自用户提供的会话轨迹。源码确认工具存在对应拒绝分支。

## 根因

`kanban_route` 恢复清单时先读取 `restoreRef`，随后在建链确认期间再次读取。两处都用字符串完全相等比较请求 ref 与 Wiki 回包 `page.path`。同一页面若以可信 URL 或规范化路径返回，会被当作不同页面拒绝。拒绝发生在 OpenSpec 审批流程之前，属于工具层路径处理问题。

## 修复范围

- 接受配置 Wiki 下指向当前仓库 `checklists/` 的页面路径或 `#/page/` 链接。
- 初次读取和确认期间回读都按规范化页面身份核对；只有同一页面才继续。
- 跨域、跨仓库、非清单路径和不同页面继续拒绝。
- 后续仍校验清单机读内容、仓库归属及既有启动审批。
- 普通实施计划 Markdown 若不含保存清单所需的机读数据，不能单独作为 `restoreRef`。

## 验收记录

- `tests/tools/main-session-tools.test.ts`：62/62 通过。
- TypeScript build：退出码 0，无诊断输出。
- `git diff --check`：退出码 0，无输出。
- `lib/tools/main-session-tools.js` 已从当前源码构建并同步。
- Host 重载与真实会话验收待执行。
