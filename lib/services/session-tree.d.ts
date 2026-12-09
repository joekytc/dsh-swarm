export interface LiveSessionLike {
    events?: unknown[];
    snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): unknown[];
    /** 会话 header（宿主形态 `agent.session.header`）：活会话的父子链与 cwd 真源（见文件头 F2 依据）。 */
    header?: {
        id?: unknown;
        parentSession?: unknown;
        cwd?: unknown;
    };
}
export interface LiveAgentLike {
    id: string;
    session?: LiveSessionLike;
}
export interface SessionTreeDeps {
    /** 根会话 id（D 角色会话，形如 `kbn-<taskId>`）。 */
    rootSessionId: string;
    /** 活会话注册表（装配层经 `ctx.get('agents').list()` 取）；命中优先于落盘。 */
    liveAgents?: ReadonlyArray<LiveAgentLike>;
    /** 会话落盘根目录（默认 `$DSH_HOME/sessions`，缺省 `~/.dsh/sessions`）；测试注入 fixture。 */
    sessionsRoot?: string;
    /** D 会话 cwd 提示：命中时免扫描即可定位根会话，并确定「根会话所在桶」（口径见文件头 F1）；空串=无提示。 */
    cwd?: string;
}
export interface SessionTreeResult {
    /** 根会话 + 全部子孙委派会话的事件流（按会话顺序拼接）。 */
    events: unknown[];
    /** false = D 子树取数不完整（根/根桶不可得，或已发现子孙读不出）→ 调用方不得据此 bounce。 */
    complete: boolean;
    /** 纳入核验范围的会话 id（根在前）。 */
    sessionIds: string[];
    /** 诊断留痕（**不参与降级判定**）：无关桶/无关会话不可读、活会话未暴露父链信息等扫描覆盖缺口。 */
    scanPartial: boolean;
}
/** 会话落盘根目录（DSH_HOME 语义与 storageDir 一致：`$DSH_HOME` 缺省 `~/.dsh`）。 */
export declare function defaultSessionsRoot(): string;
/** cwd → 项目分组目录名（对齐宿主 `dsh-session-persistence-jsonl` 的 projectKey：
 *  路径分隔符折叠为 `-`、非 `[A-Za-z0-9._-]` 码元转 `~HEX4`、首尾各包 `--`、截断 251）。
 *  实测：`/Users/jc/Documents/awsome-dsh-plugins` → `--Users-jc-Documents-awsome-dsh-plugins--`。 */
export declare function sessionSlugForCwd(cwd: string): string;
/** 会话 id → 目录名（对齐宿主 encodeSegment：非 `[A-Za-z0-9._-]` 码元转 `~HEX4`）。 */
export declare function encodeSessionDirName(id: string): string;
/** 收集「根会话 + 全部子孙委派会话」事件流；定位失败返回 null（调用方降级 alarm-skip）。
 * 活会话优先，未命中读落盘；已发现子孙读不出 → complete=false（不完整不得 bounce）。
 * 子会话发现 = 落盘 header 关系 ∪ 活会话 header 关系（F2，子会话未落盘也可纳入）。 */
export declare function collectSessionTreeEvents(deps: SessionTreeDeps): Promise<SessionTreeResult | null>;
/** Decode one session log into plain text; unreadable or oversized logs yield null. */
export declare function decodeSessionLog(file: string): Promise<string | null>;
