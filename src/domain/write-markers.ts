/** 写操作标记单一真源：护栏（src/roles/toolsets.ts）与链完成审计
 *  （src/dispatcher/chain-auditor.ts）共用。
 *
 *  修改本文件任一模式即同时影响护栏拦截与审计取证两侧。护栏语义是
 *  「拦得住」（安全侧，宁可误拦不可漏拦），审计语义是「看得见」（写证据
 *  不漏报）；共享超集保证审计覆盖恒不弱于护栏——护栏能识别的写操作，
 *  审计必定也能识别。历史上两份正则各自维护已发生漂移（审计侧缺
 *  `git -C`、`git apply` 与 JS 写 API，导致越权写漏报），抽本模块根治。
 */

/** 直接写工具（无条件视为写能力；只读工具如 read/glob/grep 不算）。 */
export const DIRECT_WRITE_TOOLS = new Set(['write', 'edit', 'rm', 'mv', 'cp', 'mkdir', 'mkfile']);

/** bash 命令中的写操作标记（写证据/写护栏启发式；ls/cat/grep/git show 等只读不算）。
 *  重定向标记用 \s>>?（要求 > 前有空白），避免 2>/dev/null 只读重定向误判。
 *  git 细化（2026-09-08）：merge(?!-base) 防 merge-base 查询被误判；tag 只认带非 -l/-n 参数的
 *  变更形态（tag -l/-n/裸 为列表查询）；(?:-C\s+\S+\s+)* 支持 `git -C <repo> <动词>` 前缀；
 *  apply 覆盖 `git apply` 补丁写操作。 */
export const BASH_WRITE_RE = /(?:\b(?:touch|mkdir|rm|rmdir|mv|cp|tee|truncate|install|ln|dd|chmod|chown|make|cmake)\b|\bgit\s+(?:-C\s+\S+\s+)*(?:add|commit|push|mv|rm|checkout\s+-b|switch\s+-c|worktree\s+add|merge(?!-base)|rebase|reset|clean|restore|tag\s+(?!-l\b|-n\b)\S+|remote\s+add|apply)\b|\bpnpm\s+(?:add|install|remove|update|link)\b|\bnpm\s+(?:i|install|add|remove|uninstall|update)\b|\byarn\s+(?:add|remove)\b|\bbun\s+(?:add|install|remove)\b|\bsed\s+-i\b|\bperl\s+-i\b|\s>>?)/i;

/** run_code（JS/TS/Python 程序）中的写操作标记：文件写 API / 命令派发写工具。
 *  JS 侧：writeFileSync 全家（writeFile/appendFile/createWriteStream/unlink/rm/mkdir/cp/rename
 *  及其 Sync 变体）；Python 侧：open() 写模式精确版（'w'/'a'/'w+'/'a+' 及 wb/ab 等变体，
 *  读模式 'r' 不命中）、os. 模块写、pathlib Path 写、shutil 复制/移动/删除。 */
export const CODE_WRITE_RE = /(?:\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|unlink|rmSync|rm|mkdirSync|mkdir|cpSync|renameSync)\b|\bwriteFile\(|\bfs\s*\.\s*(?:write|append|createWrite)|\bopen\(\s*['"][^'"\n]*['"]\s*,\s*(?:(?:mode|encoding|errors|buffering|newline|closefd|opener|text)\s*=\s*)?['"][wa][^'"\n]*['"]|\bos\s*\.\s*(?:remove|unlink|write|rmdir|makedirs|rename)\b|\.(?:write_text|write_bytes|unlink|mkdir|rename)\(|shutil\s*\.\s*(?:copy|move|rmtree))/i;
