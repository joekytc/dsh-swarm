export type ParseArgvResult = {
    ok: true;
    bin: string;
    args: string[];
} | {
    ok: false;
    reason: string;
};
/** 命令 argv 化：拒绝 shell 元字符/重定向与换行，产出 { bin, args }（仅用于可核验性判定，不执行）。 */
export declare function parseArgvCommand(cmd: string): ParseArgvResult;
export interface SourceCheck {
    ok: boolean;
    reason?: string;
}
/** source 锚核验：`<worktree 内相对路径>#<锚>` 路径安全 + 文件可读 + 文中含命令出处。
 *  **分档判定（F5：裸单词不算锚）**——保持语言无关、不做 JSON/Makefile 语法解析：
 *   ① 命中**完整 command 串**（最强）；
 *   ② 命中 `bin + 首个非选项参数`（`go test` / `vitest run` / `npx vitest`）；
 *   ③ 命中 `bin` **且** `anchor` 的**结构段**也全命中（`package.json#scripts.test` → 文件里
 *     `scripts` 与 `test` 两段同现，而非任意含 `test` 的文本）；
 *   其余不通过（reason 写明期望的三种形态）。
 * 失败 reason 带期望路径与实际（便于 agent 一轮自纠）。readFile 返回 null 表示不可读。 */
export declare function checkCommandSource(worktreeDir: string, source: string, command: string, readFile: (p: string) => Promise<string | null>): Promise<SourceCheck>;
export interface SessionMatch {
    state: 'hit-ok' | 'hit-failed' | 'none';
    callId?: string;
    seq?: number;
    note?: string;
}
/** 会话事件里找该命令的 bash 调用并按 H2 判定结果——**本函数只服务留痕（E3）**：
 *  执行闸 v2 起判据由「闸自己执行的结果」给出（`run-verdict.classifyRunVerdict`），
 *  本函数的结果**只拼进 detail 文本/告警**（`kanban-provider.collectSessionTrace`），**绝不参与 verdict**、
 *  不再作为打回依据（「命令逐字一致」的旧核验语义已退役）。
 *  与 `run-verdict.RUN_FAIL_MARK_RE` 的分工：本函数判「D 会话日志里那次执行是否失败」（日志文本线索，无结构化
 *  退出码字段），后者判「闸自己执行的结果」——两者语义不同，**不合并**（各自标记形态也刻意不同）。
 *  - 命中多条取**最后一条调用**（实测同命令会多跑：先失败后成功）；
 *  - 成功 = `isError !== true` 且结果文本不含 `[exit code: 非0]`（日志无结构化 exitCode 字段，不去找它）；
 *  - 仅有调用无结果（后台任务/结果缺失）→ 保守判 `hit-failed`（不把不可证当通过）。 */
export declare function matchSessionRun(events: ReadonlyArray<unknown>, command: string): SessionMatch;
