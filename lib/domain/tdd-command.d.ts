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
/** source 锚核验：`<worktree 内相对路径>#<锚>` 路径安全 + 文件可读 + 文中含命令/脚本名/锚段。
 * 失败 reason 带期望路径与实际（便于 agent 一轮自纠）。readFile 返回 null 表示不可读。 */
export declare function checkCommandSource(worktreeDir: string, source: string, command: string, readFile: (p: string) => Promise<string | null>): Promise<SourceCheck>;
export interface SessionMatch {
    state: 'hit-ok' | 'hit-failed' | 'none';
    callId?: string;
    seq?: number;
    note?: string;
}
/** 会话事件里找该命令的 bash 调用并按 H2 判定结果：
 *  - 命中多条取**最后一条调用**（实测同命令会多跑：先失败后成功）；
 *  - 成功 = `isError !== true` 且结果文本不含 `[exit code: 非0]`（日志无结构化 exitCode 字段，不去找它）；
 *  - 仅有调用无结果（后台任务/结果缺失）→ 保守判 `hit-failed`（不把不可证当通过）。 */
export declare function matchSessionRun(events: ReadonlyArray<unknown>, command: string): SessionMatch;
