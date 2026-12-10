/** 写操作标记唯一定义：护栏（roles/toolsets）与链审计（dispatcher/chain-auditor）共用。
 *  改这里同时影响两侧；护栏能拦的写操作，审计必须也能识别。 */

/** 直接写工具（无条件视为写能力；只读工具如 read/glob/grep 不算）。 */
export const DIRECT_WRITE_TOOLS = new Set(['write', 'edit', 'rm', 'mv', 'cp', 'mkdir', 'mkfile']);

/** bash 命令中的写操作标记（写证据/写护栏启发式；ls/cat/grep/git show 等只读不算）。
 *  重定向标记用 \s>>?（要求 > 前有空白），避免 2>/dev/null 只读重定向误判；
 *  merge(?!-base) 防 merge-base 查询误判；tag 只认带非 -l/-n 参数的变更形态；
 *  (?:-C\s+\S+\s+)* 支持 `git -C <repo> <动词>`；apply 覆盖 `git apply`。 */
export const BASH_WRITE_RE = /(?:\b(?:touch|mkdir|rm|rmdir|mv|cp|tee|truncate|install|ln|dd|chmod|chown|make|cmake)\b|\bgit\s+(?:-C\s+\S+\s+)*(?:add|commit|push|mv|rm|checkout\s+-b|switch\s+-c|worktree\s+add|merge(?!-base)|rebase|reset|clean|restore|tag\s+(?!-l\b|-n\b)\S+|remote\s+add|apply)\b|\bpnpm\s+(?:add|install|remove|update|link)\b|\bnpm\s+(?:i|install|add|remove|uninstall|update)\b|\byarn\s+(?:add|remove)\b|\bbun\s+(?:add|install|remove)\b|\bsed\s+-i\b|\bperl\s+-i\b|\s>>?)/i;

/** run_code（JS/TS/Python 程序）中的写操作标记：文件写 API / 命令派发写工具。
 *  JS 侧：writeFileSync 全家（writeFile/appendFile/createWriteStream/unlink/rm/mkdir/cp/rename
 *  及其 Sync 变体）；Python 侧：open() 写模式精确版（'w'/'a'/'w+'/'a+' 及 wb/ab 等变体，
 *  读模式 'r' 不命中）、os. 模块写、pathlib Path 写、shutil 复制/移动/删除。 */
export const CODE_WRITE_RE = /(?:\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|unlinkSync|unlink|rmSync|rm|mkdirSync|mkdir|cpSync|renameSync|writeSync|ftruncateSync|ftruncate)\b|\bwriteFile\(|\bfs\s*\.\s*(?:write|append|createWrite)|\bopen(?:Sync)?\(\s*['"][^'"\n]*['"]\s*,\s*(?:(?:mode|encoding|errors|buffering|newline|closefd|opener|text)\s*=\s*)?['"][wa][^'"\n]*['"]|\bos\s*\.\s*(?:remove|unlink|write|rmdir|makedirs|rename)\b|\.(?:write_text|write_bytes|unlink|mkdir|rename)\(|shutil\s*\.\s*(?:copy|move|rmtree))/i;

/** 源码/配置文件（改这些文件 = 改代码）：只读角色（PT/DT/W）的写闸门据此判定
 *  「代码文件」——仓库内任何写都拒（交付物即仓库内容），仓库外的代码/配置文件同样拒
 *  （danger-full-access 会话不得改其它仓库源码），仓库外的非代码文件放行（临时草稿）。
 *  配置文件计入：package.json / tsconfig.json / *.lock 改动会改构建结果。 */
export const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|[cm]js|vue|svelte|astro|py|go|rs|rb|php|java|kt|kts|swift|[mc]?c(?:c|pp)?|h(?:pp)?|cs|fs|vb|scala|sh|bash|zsh|fish|ps1|sql|graphql|gql|proto|css|scss|sass|less|styl|html?|xml|json5?|ya?ml|toml|ini|env|lock)$/i;

/** 非 JS 语言工具链的构建/测试动词（mvn/gradle/go/pip/poetry/cargo/dotnet/xcodebuild/flutter）。
 *  **仅服务链审计**（dispatcher/chain-auditor 的越权写识别）：这些动词会写产物（target/、build/、
 *  依赖缓存、模拟器产物），属审计意义上的写能力。**不得**并入 buildReadOnlyWriteGuard 的拦截路径
 *  ——否则 DT/W/PT 在 Go/Flutter 项目里连 `go test` 取证都会被拒（只读护栏只拦真实文件写与 git mutation）。 */
export const AUDIT_TOOLCHAIN_RE = /(?:\bmvn\b|\bgradlew?\b|\bgo\s+(?:build|test|mod)\b|\bpip3?\b|\bpoetry\b|\bcargo\b|\bdotnet\b|\bxcodebuild\b|\bflutter\b)/i;
