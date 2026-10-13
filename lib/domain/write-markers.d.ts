/** 写操作标记唯一定义：护栏（roles/toolsets）与链审计（dispatcher/chain-auditor）共用。
 *  改这里同时影响两侧；护栏能拦的写操作，审计必须也能识别。 */
/** 直接写工具（无条件视为写能力；只读工具如 read/glob/grep 不算）。 */
export declare const DIRECT_WRITE_TOOLS: Set<string>;
/** bash 命令中的写操作标记（写证据/写护栏启发式；ls/cat/grep/git show 等只读不算）。
 *  重定向标记用 \s>>?（要求 > 前有空白），避免 2>/dev/null 只读重定向误判；
 *  merge(?!-base) 防 merge-base 查询误判；tag 只认带非 -l/-n 参数的变更形态；
 *  (?:-C\s+\S+\s+)* 支持 `git -C <repo> <动词>`；apply 覆盖 `git apply`。 */
export declare const BASH_WRITE_RE: RegExp;
/** run_code（JS/TS/Python 程序）中的写操作标记：文件写 API / 命令派发写工具。
 *  JS 侧：writeFileSync 全家（writeFile/appendFile/createWriteStream/unlink/rm/mkdir/cp/rename
 *  及其 Sync 变体）；Python 侧：open() 写模式精确版（'w'/'a'/'w+'/'a+' 及 wb/ab 等变体，
 *  读模式 'r' 不命中）、os. 模块写、pathlib Path 写、shutil 复制/移动/删除。 */
export declare const CODE_WRITE_RE: RegExp;
