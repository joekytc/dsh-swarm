/** 会话落盘根目录（DSH_HOME 语义与 storageDir 一致：`$DSH_HOME` 缺省 `~/.dsh`）。 */
export declare function defaultSessionsRoot(): string;
/** cwd → 项目分组目录名（对齐宿主 `dsh-session-persistence-jsonl` 的 projectKey：
 *  路径分隔符折叠为 `-`、非 `[A-Za-z0-9._-]` 码元转 `~HEX4`、首尾各包 `--`、截断 251）。
 *  实测：`/Users/jc/Documents/awsome-dsh-plugins` → `--Users-jc-Documents-awsome-dsh-plugins--`。 */
export declare function sessionSlugForCwd(cwd: string): string;
/** 会话 id → 目录名（对齐宿主 encodeSegment：非 `[A-Za-z0-9._-]` 码元转 `~HEX4`）。 */
export declare function encodeSessionDirName(id: string): string;
/** Decode one session log into plain text; unreadable or oversized logs yield null. */
export declare function decodeSessionLog(file: string): Promise<string | null>;
