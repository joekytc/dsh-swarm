import { resolveCaller, type ToolExecContext } from '../tools/tool-caller.js';
import { guardToolDefinition } from '../tools/tool-call-guard.js';
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KanbanService } from '../domain/kanban-service.js';
import type { KanbanProvider } from '../services/kanban-provider.js';
import { WikiVaultClient } from '../wiki/wiki-vault-client.js';
import type { BoardState, Role, Task } from '../domain/types.js';
import type { RoleContractRole } from '../domain/role-contract.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { isInsideKbRoot, ensureLocalKbRoot } from '../wiki/local-kb.js';
import { LocalWikiClient } from '../wiki/local-kb-client.js';
import type { ConfigProvider } from '../services/config-provider.js';
import { isStandaloneReviewNamespacePath } from '../domain/ocr-review.js';
import { getSessionComposition, isRoleComposed } from '../dispatcher/session-identity.js';
import { headerPresetOf } from '../dispatcher/session-preset.js';
import { roleForTask } from '../dispatcher/contract-view.js';
import { ESCALATION_PARAM_KEYS } from './clean-fs-tools.js';
import { BASH_WRITE_RE, CODE_FILE_RE, CODE_WRITE_RE, DIRECT_WRITE_TOOLS } from '../domain/write-markers.js';
import { runtimeAttemptKey, runtimeTargetKey } from '../domain/runtime-execution.js';
import { isHistoricalChain } from '../domain/execution-contract-version.js';
import { analyzeBashWrite, effectiveCommandCwd } from './bash-write-analysis.js';
export { isRoleComposed };
import { buildKanbanTools, type ToolCaller } from '../tools/kanban-tools.js';
import { buildSpecCardTools } from '../tools/spec-card-tools.js';
import { buildContractPublicationTool, buildWikiTools } from '../tools/wiki-tools.js';
import { buildPrefetchTools } from '../tools/prefetch-tools.js';
import { buildOcrReviewTool } from '../tools/ocr-review-tools.js';
import { WikiWorker } from './wiki-worker.js';
import { buildRepoSlug } from '../domain/memory.js';

/** DIRECT_WRITE_TOOLS / BASH_WRITE_RE 定义见 src/domain/write-markers.ts（护栏与审计共用）。
 *  护栏只认 bash 入口：蜂群各角色 preset 显式 native（run_code 不存在），
 *  ptc 会令直呼 bash/fs/kanban_* 全部 UNKNOWN_TOOL，故角色会话不存在 run_code 入口。 */

/** git 只读动词白名单：命中则 git 命令放行；其余 git 动词（含 checkout/branch/stash/merge/commit/push 等）一律拒绝。
 *  反选比枚举 mutation 更全：新增 mutation 动词无需维护。config/remote 兼具读写语义但仅改 .git 元数据不改源码，
 *  故不列入白名单（拒绝）；纯读子命令（status/log/show/diff/diff-tree/rev-parse/rev-list/merge-base/ls-files/ls-tree/grep/
 *  blame/describe/shortlog/help/version/count-objects/fsck）放行。
 *  diff-tree 是纯读管道命令（比较两个树对象的差异），真实 DT 卡用它核对交付文件清单时
 *  被护栏误拒；它带 --output 时会把差异写进文件，故同时列入 GIT_FILE_OUTPUT_VERBS。 */
const GIT_READ_VERBS = new Set(['status','log','show','diff','diff-tree','rev-parse','rev-list','merge-base','ls-files','ls-tree','grep','blame','describe','shortlog','help','version','count-objects','fsck']);
const GIT_FILE_OUTPUT_VERBS = new Set(['log', 'show', 'diff', 'diff-tree']);

/** git 只读护栏的拒绝文案（2026-12-10 补可执行指引）：
 *  真实 DT 卡被拒后连续 20+ 次改写方式绕过（update-index / git show > / tee / dd / git apply…），
 *  白烧预算；文案要直接指向正确出口——如实报告并请人工还原，不要自己动仓库。 */
const GIT_READ_DENY = 'Git 只读护栏：仅允许 status/log/show/diff 等只读命令；'
  + '评审角色不得改 git 索引、工作区或提交。若工作区已被污染，如实报告并请人工还原，不要自行改写仓库。';

/** 只读 git 动词带了输出写文件选项时的拒绝文案（与 shell 形态同一口径）。 */
const GIT_OUTPUT_DENY = 'Git 只读护栏：不允许通过 Git 输出参数写文件或创建 lost-found';

/** git 命令词之后的选项 token（去掉引号；路径分隔符 `--` 之前的部分）。 */
function gitOptionTokens(tail: string): string[] {
  const beforePathspec = tail.split(/\s+--\s+/, 1)[0] ?? '';
  return (beforePathspec.match(/'[^']*'|"[^"]*"|\S+/g) ?? [])
    .map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
}

/** 只读动词是否带「把输出写进文件」的选项（--output/-o）。 */
function writesOutputFileOption(verb: string, tokens: readonly string[]): boolean {
  if (!GIT_FILE_OUTPUT_VERBS.has(verb)) return false;
  return tokens.some((option) => option === '--output'
    || option.startsWith('--output=') || option === '-o' || (option.startsWith('-o') && option.length > 2));
}

function hasGitWriteOutputOption(segment: string, match: RegExpMatchArray): boolean {
  const tail = segment.slice((match.index ?? 0) + match[0].length);
  const tokens = gitOptionTokens(tail);
  return writesOutputFileOption(match[1]!, tokens)
    || (match[1] === 'fsck' && tokens.includes('--lost-found'));
}

/**
 * 内联脚本（node -e / python3 -c …）里的 git 输出写文件选项。
 * 内联脚本不经过 shell 分段，写文件只能靠 git 自己的 --output/-o 选项，
 * 所以只读动词 + 输出选项仍然是一次文件写，必须与 shell 形态同样拒绝。
 */
function inlineCodeWritesOutputFile(body: string): boolean {
  const checks: Array<{ verb: string; tail: string }> = [];
  for (const match of body.matchAll(/\bgit\s+([a-zA-Z][\w-]*)/g)) {
    checks.push({ verb: match[1]!, tail: body.slice(match.index! + match[0].length) });
  }
  for (const match of body.matchAll(/['"]git['"]\s*,\s*['"]([a-zA-Z][\w-]*)['"]/g)) {
    checks.push({ verb: match[1]!, tail: body.slice(match.index! + match[0].length) });
  }
  return checks.some(check => writesOutputFileOption(check.verb, inlineOptionTokens(check.tail)));
}

/** 内联脚本正文里的选项 token：引号/逗号/括号都是分隔符（python 的
 *  `['git','diff-tree','--output=/tmp/x']` 与 node 的 `execSync('git diff-tree --output=x')`
 *  都要把 --output 单独切出来），否则输出写选项会藏在一个大 token 里被漏掉。 */
function inlineOptionTokens(tail: string): string[] {
  return tail.split(/[\s,;'"\[\](){}=]+/).filter(token => token.length > 0);
}

/** git 命令词判定：git 之前不得是路径/文件名字符（`.git/HEAD`、`foo.git`、`src/git` 不是 git 命令）。
 *  只用 `\bgit\b` 会把 `cat .git/HEAD` 这类纯只读命令误判为 git 命令——提取不到动词后按 fail-closed 拒绝。 */
const GIT_COMMAND_RE = /(?<![\w.\/\\-])git\b/;

/** 纯文本 shell 段（echo/printf/logger）：内容不执行，含命令替换时仍按命令扫描。
 *  否则 `echo "=== git branch ... ==="` 会被当成 git 命令误拒（实测 1 次）。 */
const INERT_SHELL_TEXT_RE = /^(?:echo|printf|logger)\b/;

function isInertShellTextSegment(segment: string): boolean {
  if (!INERT_SHELL_TEXT_RE.test(segment.trim())) return false;
  return !/\$\(|`/.test(segment);
}

/** 按 shell 分隔符切段，但引号内的分隔符不算（`python3 -c "a; b"` 是一段）。
 *  原按裸分隔符切会把内联脚本从中间劈开，后半段里的 `['git','show']` 就成了「裸 git 命令」
 *  被误当 git 调用拒掉（真实 DT 卡实测误拒）。 */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (quote) {
      current += char;
      if (char === quote && command[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if ((char === '&' && command[index + 1] === '&') || (char === '|' && command[index + 1] === '|')) {
      segments.push(current); current = ''; index++; continue;
    }
    if (char === ';' || char === '|' || char === '\n') {
      segments.push(current); current = ''; continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map(segment => segment.trim()).filter(segment => segment.length > 0);
}

/** 解释器内联脚本（`node -e` / `python3 -c` …）的正文：第一个引号串。 */
function inlineScriptBody(segment: string): string | null {
  const trimmed = segment.trim();
  if (!/^(?:node|python3?|perl|ruby|php|sh|bash)\s+-[ec]\b/.test(trimmed)) return null;
  const match = /-[ec]\s+(['"])([\s\S]*?)\1/.exec(trimmed);
  return match ? match[2]! : null;
}

/** 提取命令中所有解释器内联脚本文本（可出现在 `cd ... &&` / `do ...` 之后）。 */
function inlineScriptBodies(command: string): string[] {
  return [...command.matchAll(/\b(?:node|python3?|perl|ruby|php|sh|bash)\s+-[ec]\s+(['"])([\s\S]*?)\1/gi)]
    .map(match => match[2]!);
}

/** 内联脚本里出现的 git 动词：`git <verb>` 与 `['git','<verb>']` 两种形态都取。
 *  只读动词放行（脚本只是读取 git 输出）；变更动词拒绝；提到 git 却提不出动词 → fail-closed 拒。 */
function inlineCodeGitVerdict(body: string): 'clean' | 'read' | 'mutation' {
  if (!GIT_COMMAND_RE.test(body)) return 'clean';
  const verbs: string[] = [];
  for (const match of body.matchAll(/\bgit\s+([a-zA-Z][\w-]*)/g)) verbs.push(match[1]!);
  for (const match of body.matchAll(/['"]git['"]\s*,\s*['"]([a-zA-Z][\w-]*)['"]/g)) verbs.push(match[1]!);
  if (!verbs.length) return 'mutation';
  return verbs.every(verb => GIT_READ_VERBS.has(verb)) ? 'read' : 'mutation';
}

/** Shared PT/DT/W shell boundary: only parsed Git read verbs may execute.
 *  allowGitVerb 供调用方按会话用途追加只读形态（缺省不影响既有护栏）。 */
function readOnlyGitDenyReason(
  execution: { name?: string; arguments?: unknown },
  allowGitVerb?: (segment: string, verb: string, match: RegExpMatchArray) => boolean,
): string | undefined {
  if (execution.name !== 'bash') return undefined;
  const args = execution.arguments as { command?: unknown } | undefined;
  const command = typeof args?.command === 'string' ? args.command : '';
  for (const segment of splitShellSegments(command)) {
    if (isInertShellTextSegment(segment)) continue;
    // 解释器内联脚本不是 shell git 命令：`python3 -c "...['git','show',...]"`
    // 只是读取 git 输出，却会被原样扫描成 git 命令而误拒（真实 DT 卡实测误拒）。
    // 这里改按脚本里的 git 动词判定：只读动词放行，变更动词仍拒。
    const inline = inlineScriptBody(segment);
    if (inline !== null) {
      if (inlineCodeGitVerdict(inline) === 'mutation') return GIT_READ_DENY;
      if (inlineCodeWritesOutputFile(inline)) return GIT_OUTPUT_DENY;
      continue;
    }
    if (!GIT_COMMAND_RE.test(segment)) continue;
    const match = segment.match(/\bgit(?:\s+(?:--no-pager|-p|-v|--bare|--literal-pathspecs|--no-replace-objects|-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--namespace=\S+))*\s+([a-zA-Z][\w-]*)/);
    if (!match || !(GIT_READ_VERBS.has(match[1]!) || allowGitVerb?.(segment, match[1]!, match) === true)) return GIT_READ_DENY;
    if (hasGitWriteOutputOption(segment, match)) return 'Git 只读护栏：不允许通过 Git 输出参数写文件或创建 lost-found';
  }
  return undefined;
}

/** 判定 wiki 路径是否位于 DT 评审命名空间 projects/<repoSlug>/<chainId>/review/
 *  （repoSlug=[a-z0-9-]+ 通配，chainId 精确匹配；拒绝 ../、绝对路径、跨链、旧格式直挂根）。 */
export function isReviewNamespacePath(pagePath: string, chainId: string, repoSlug?: string, prefix = 'projects/'): boolean {
  const p = String(pagePath ?? '');
  if (!p || p.startsWith('/') || p.includes('..') || !p.startsWith(prefix)) return false;
  const chain = chainId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const repo = repoSlug ? repoSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[a-z0-9-]+';
  return new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${repo}\\/${chain}\\/review\\/`).test(p);
}

/**
 * DT 写护栏 = PT 只读护栏（源码/git/写标记 bash 拒绝）+ wiki_write 仅 review namespace 收窄。
 * repoRoot 为 D 目标仓库；chainId 用于 wiki 评审命名空间校验。
 *
 * 写面语义（2026-12-10 纠正）：DT 闸门保护的是**交付仓库与代码文件**，不是「禁止一切写」。
 * DT 要独立复核交付证据，必须能跑只读探查（`node -e "fs.readFileSync(...)"` 断言脚本等），
 * 旧闸门把「解释器 -e/-c」一律当写意图，于是把只读复核命令误拒（真实卡 t_1_mxgxes6g 被拦 38 次）。
 * 故 DT 用 repo-code 闸门：仓库内任何写 + 仓库外代码文件写 → 拒；只读探查与仓库外临时文件 → 放行。
 */
export function buildDTWriteGuard(repoRoot: string, chainId: string, prefix: string | (() => string) = 'projects/'): (execution: { name?: string; arguments?: unknown }) => string | undefined {
  const base = buildReadOnlyWriteGuard(repoRoot, { writeScope: 'repo-code' });
  return (execution) => {
    const name = String(execution?.name ?? '');
    if (name === 'wiki_write') {
      const args = execution?.arguments ?? {};
      const pagePath = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['pagePath'] ?? '' : '');
      const currentPrefix = typeof prefix === 'function' ? prefix() : prefix;
      if (!isReviewNamespacePath(pagePath, chainId, undefined, currentPrefix)) return 'wiki-write-outside-review-namespace: DT may only write current chain review namespace';
    }
    return base(execution);
  };
}

/** strict 闸门用增强写意图：BASH_WRITE_RE（写动词 + 带空格重定向）∪ 无空格重定向（fd2 stderr 豁免用 lookbehind：
 *  重定向符前（首个 > 前）字符非 '2' 才算写意图，且禁止从 >> 的第二个 > 起匹配；2>/dev/null、2>&1、
 *  2>>err.log 放行，1>/0>/>file/x> 一律命中）∪ 解释器 -c/-e 单行（node/python3/perl/ruby/sh/bash 等
 *  可直接执行任意文件写 API）∪ 原地编辑器 -i（sed -i / perl -i / awk -i inplace：可越过重定向直达
 *  源码原地改写，P 写护栏硬约束须识别，与 BASH_WRITE_RE 同源）。 */
const GUARD_WRITE_INTENT_RE = /(?:\b(?:touch|mkdir|rm|rmdir|mv|cp|tee|truncate|install|ln|dd|chmod|chown|make|cmake)\b|\b(?:sed|perl|awk)\s+-i\b|\b(?:node|python|python3|perl|ruby|php|sh|bash)\s+-[ec]\b|(?<!2)>>|(?<!2)(?<!>)>)/i;

/** 去掉引号内的字面文本再判写意图：awk `NR>=60`、grep 的 `"a>b"` 不是重定向/写动词。
 *  单引号恒为字面量；双引号含命令替换（$() / 反引号）时保持原文，避免漏判可执行内容。 */
function stripInertQuotedText(command: string): string {
  let out = command.replace(/'[^']*'/g, "''");
  if (!/\$\(|`/.test(out)) out = out.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  return out;
}

/** 只读角色写闸门的目标判定：
 *  - 落在批准仓库内 → 受保护（交付物就是仓库内容，改动任何文件都会让交付证据失效）；
 *  - 仓库外的代码/配置文件 → 受保护（danger-full-access 会话不得改其它仓库的源码）；
 *  - 仓库外的非代码文件 → 不受保护（临时草稿/笔记不是交付物，允许）。
 *  目标无法解析 → 按受保护处理（fail-closed，不猜）。 */
function isProtectedWriteTarget(target: string, repoRoot: string, cwd: string): boolean {
  const raw = target.trim();
  if (!raw) return true;
  const root = repoRoot ? resolve(repoRoot).replace(/\/+$/, '') : '';
  if (!root || root === '/') return true;
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  if (resolved === root || resolved.startsWith(root + '/')) return true;
  return CODE_FILE_RE.test(resolved);
}

/** 直接写工具的写目标参数（write/edit 的 file_path、mv/cp 的两端等）。 */
function writeToolTargets(args: Record<string, unknown>): string[] {
  const keys = ['file_path', 'filePath', 'path', 'source', 'destination', 'from', 'to', 'src', 'dest'];
  const targets: string[] = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) targets.push(value.trim());
  }
  return targets;
}

export function buildReadOnlyWriteGuard(
  repoRoot: string,
  opts: {
    skipGitCheck?: boolean;
    allowGitVerb?: (segment: string, verb: string, match: RegExpMatchArray) => boolean;
    /**
     * 写面范围：
     *  - 'strict'（默认，PT/W/独立会话）：fs 写全名拦截 + bash 写标记即拒（任何写都不放行）。
     *  - 'repo-code'（DT）：闸门保护交付仓库与代码文件——仓库内任何写、仓库外代码文件写 → 拒；
     *    只读探查（解释器 -e/-c 内无写 API）与仓库外非代码文件写 → 放行。
     */
    writeScope?: 'strict' | 'repo-code';
    /** swarm 主会话专用：strict 写面下把解释器 -e/-c 改为内容感知判定。 */
    contentAwareInline?: boolean;
  } = {},
): (execution: { name?: string; arguments?: unknown }) => string | undefined {
  const writeScope = opts.writeScope ?? 'strict';
  return (execution) => {
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    if (!opts.skipGitCheck) {
      const gitReason = readOnlyGitDenyReason(execution, opts.allowGitVerb);
      if (gitReason) return gitReason;
    }
    if (writeScope === 'strict') {
      // 全名拦截——只读会话（W/PT）fs 写无条件拒绝：W 是 danger-full-access（无 workspace-write
      // sandbox 兜底），可写 repo 外任意路径（~/x、/tmp/x、其他项目源码），故必须工具级全名拦截封死。
      if (DIRECT_WRITE_TOOLS.has(name)) return 'write-to-repo-source-denied: read-only reviewer must not modify repo sources';
      if (name === 'bash') {
        const cmd = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['command'] ?? '' : '');
        // 写意图统一走共享分析器：解释器 -e/-c 只有代码里确有写 API 才算写；
        // 再叠加 BASH_WRITE_RE（写动词 / git mutation / 包管理器变更）与无空格重定向。
        // 引号内字面量先剥离：`awk 'NR>=60'` 的比较符不是重定向（实测误拒）。
        const scan = stripInertQuotedText(cmd);
        const strictInline = /\b(?:node|python3?|perl|ruby|php|sh|bash)\s+-[ec]\b/i.test(scan);
        const inlineWrite = opts.contentAwareInline
          && inlineScriptBodies(cmd).some(body => CODE_WRITE_RE.test(body) || analyzeBashWrite(body).isWrite);
        const isWrite = opts.contentAwareInline
          ? inlineWrite || analyzeBashWrite(cmd).isWrite || BASH_WRITE_RE.test(scan)
            || GUARD_WRITE_INTENT_RE.test(scan.replace(/\b(?:node|python3?|perl|ruby|php|sh|bash)\s+-[ec]\b/gi, 'interpreter'))
          : strictInline || BASH_WRITE_RE.test(scan) || GUARD_WRITE_INTENT_RE.test(scan);
        if (cmd && isWrite) return 'write-to-repo-source-denied: ' + name + ' with write marker';
      }
      return undefined;
    }
    // repo-code 闸门（DT）：保护交付仓库与代码文件，不是「禁止一切写」。
    //  - 直接写工具：目标在批准仓库内 → 拒（交付物即仓库内容）；仓库外的代码文件 → 拒；
    //    仓库外的非代码文件（临时草稿）→ 放行。
    //  - bash：写意图按内容判定（解释器 -e/-c 只在代码里确有写 API 时才算写），
    //    写目标再按同一规则判定；目标不可解析 → fail-closed。
    // 非写工具（read/glob/grep/wiki_* 等）照常放行。
    if (DIRECT_WRITE_TOOLS.has(name)) {
      const args = execution?.arguments ?? {};
      const targets = writeToolTargets(args && typeof args === 'object' ? (args as Record<string, unknown>) : {});
      if (!targets.length) {
        return 'write-to-repo-source-denied: 无法确认写入目标（只读角色不得修改交付仓库或代码文件）';
      }
      const offending = targets.find(target => isProtectedWriteTarget(target, repoRoot, repoRoot));
      if (offending) {
        return `write-to-repo-source-denied: 写目标 "${offending}" 属于交付仓库或代码文件，只读角色不得修改`;
      }
      return undefined;
    }
    if (name === 'bash') {
      const cmd = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['command'] ?? '' : '');
      if (!cmd.trim()) return undefined;
      // 写意图：共享分析器（与 P 写护栏同源——解释器 -e/-c 只有代码里确有写 API 才算写，
      // heredoc 正文与引号内的 > 不是重定向）∪ BASH_WRITE_RE（git mutation / 包管理器变更）。
      // 引号内字面量先剥离：`awk 'NR>=60'` 的比较符不是重定向（实测误拒）。
      const scan = stripInertQuotedText(cmd);
      const analysis = analyzeBashWrite(cmd);
      const isWrite = analysis.isWrite || BASH_WRITE_RE.test(scan);
      if (!isWrite) return undefined;
      if (!analysis.targets.length) {
        return 'write-to-repo-source-denied: 无法确认该命令的写入目标（只读角色不得修改交付仓库或代码文件）';
      }
      const cwd = effectiveCommandCwd(cmd, repoRoot);
      const offending = analysis.targets.find(target => isProtectedWriteTarget(target, repoRoot, cwd));
      if (offending) {
        return `write-to-repo-source-denied: 写目标 "${offending}" 属于交付仓库或代码文件，只读角色不得修改`;
      }
      return undefined;
    }
    return undefined;
  };
}

/** 本地模式 KB 写护栏：全名只读拦截（base）之上，仅对「实际写目标全部为
 *  库根内绝对路径」的写操作豁免。目标提取不到 / 相对路径 / 越界 → 维持 base 拒绝（fail-closed）。
 *  仅 local 模式对 W/DT 装配；remote 模式仍用 buildReadOnlyWriteGuard（库根写也被拒）。
 *  bash 目标提取走共享分析器（src/roles/bash-write-analysis.ts）：与 P 写护栏同一套
 *  写意图/写目标判定，heredoc 正文与引号内的 `>` 不再被当成重定向。 */
export function buildKbWriteGuard(
  kbRoot: string,
  opts: { writeScope?: 'strict' | 'repo-code' } = {},
): (execution: { name?: string; arguments?: unknown }) => string | undefined {
  const base = buildReadOnlyWriteGuard(kbRoot, { writeScope: opts.writeScope });
  const isKbTarget = (t: string): boolean => isInsideKbRoot(kbRoot, t);
  return (execution) => {
    const baseReason = base(execution);
    if (!baseReason) return undefined;
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    if (DIRECT_WRITE_TOOLS.has(name)) {
      const target = String(a['path'] ?? a['file_path'] ?? '');
      if (target && isKbTarget(target)) return undefined;
      return baseReason;
    }
    if (name === 'bash') {
      const cmd = String(a['command'] ?? '');
      if (!cmd) return baseReason;
      const analysis = analyzeBashWrite(cmd);
      // base 已拒绝（git 变更 / 只读越界）时，只有「全部写目标都在库根内」才能翻案；
      // 没有写意图不构成翻案理由，否则 git 拒绝会被静默放行。
      if (analysis.isWrite && analysis.targets.length > 0 && analysis.targets.every(isKbTarget)) return undefined;
      return baseReason;
    }
    return baseReason;
  };
}

/** P 专用写护栏：读全放行；git mutation 一律拒绝；写仅允许目标仓库 openspec/changes 目录。
 *  直接 fs 写工具 → 路径经 resolve 归一化后须落在 <workspaceRoot>/openspec/changes/ 之下（相邻段对判定）；
 *  bash 命令 → 写意图与写目标分开判定（src/roles/bash-write-analysis.ts）：
 *  重定向目标 / 写 API 实参 / 原位编辑器文件逐条经 resolve+isPlanTarget 校验
 *  （杀 openspec/changes/../.. 穿越写源码），相对路径按命令的有效工作目录解析。
 *  源码/src/lib/tests 等写不入——"禁止改动源码"为工具级硬约束，非 prompt 软约束；
 *  但目标无法解析时只能说"无法确认写入目标"，不得断言越界（2026-11-26 P 卡事故修正）。
 *  execution 以 dsh-tools 形态 { name, arguments } 传入（与 buildReadOnlyWriteGuard 一致）。 */
export function buildPlanWriteGuard(workspaceRoot: string): (execution: { name?: string; arguments?: unknown }) => string | undefined {
  const wsRoot = workspaceRoot.replace(/\/+$/, '');
  /** 目标路径须解析后落在 wsRoot 之下、且含相邻 openspec→changes 段对。
   *  resolve 折叠 ../ 与重复斜杠（杀 .. 穿越）；wsRoot + '/' 边界前缀（杀 /ws/main2 前缀逃逸）；
   *  相对路径（openspec/changes/x.md）经 resolve 归到 wsRoot 之下 → 允许。 */
  const isPlanPath = (p: string): boolean => {
    if (!p) return false;
    const resolved = resolve(wsRoot, p);
    // POSIX 上 \ 是合法文件名字符（如目录名 openspec\changes），反斜杠归一化仅 win32 需要，
    // 否则会把它折叠成相邻 openspec→changes 段对而被误放行。
    const norm = process.platform === 'win32' ? resolved.replace(/\\/g, '/') : resolved;
    if (!norm.startsWith(wsRoot + '/')) return false;
    const segs = norm.split('/');
    const i = segs.indexOf('openspec');
    return i >= 0 && segs[i + 1] === 'changes';
  };
  /** 写目标是否落在允许的 plan 目录内。相对路径按命令的有效工作目录解析：
   *  `cd openspec/changes/x && python3 - <<'EOF' … open('tasks.md','w')` 里的
   *  tasks.md 相对的是 cd 之后的目录，不是仓库根（2026-11-26 P 卡事故实测）。 */
  const isPlanTarget = (target: string, cwd: string): boolean => {
    if (!target) return false;
    const resolved = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
    if (!resolved.startsWith(wsRoot + '/')) return false;
    const segs = resolved.split('/');
    const i = segs.indexOf('openspec');
    return i >= 0 && segs[i + 1] === 'changes';
  };
  return (execution) => {
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
    if (DIRECT_WRITE_TOOLS.has(name)) {
      // Fix（2026-09-02 P 会话 30 连败事故）：P 会话为 danger-full-access（天花板），官方 write/edit
      // schema 仍广播可选参数 sandbox_permissions，模型误填后任何值都触发官方 approveEscalation
      // "not strictly wider" 拒绝（escalation 必须严格更宽，天花板无更宽可升）。此处工具级拦截：
      // 带该参数即拒并返回自解释文案（模型一轮纠偏改用裸 file_path+content），先于路径判定（参数
      // 本身即非法，与目标无关）。
      if (a['sandbox_permissions'] !== undefined) {
        return 'plan-guard: 本会话已是 danger-full-access（权限天花板），禁止附带 sandbox_permissions（任何值都会被拒绝，且无需升级）。请直接用 file_path + content 裸写 openspec/changes/ 下的目标文件，不要重试被拒的带参调用。';
      }
      const target = String(a['path'] ?? a['file_path'] ?? '');
      if (isPlanPath(target)) return undefined;
      return `plan-guard: 写目标 "${target}" 不在 openspec/changes/ 目录内`
        + '（P 角色只允许写 openspec/changes/<change>/ 下的文件；源码、测试与仓库其它文件不可写）。';
    }
    if (name === 'bash') {
      const cmd = String(a['command'] ?? '');
      if (!cmd) return undefined;
      // Git command text uses the same verb + write-capable-option deny policy as PT/DT/W.
      if (readOnlyGitDenyReason({ name: 'bash', arguments: { command: cmd } }, allowPlanGitVerb)) return 'plan-guard: P 禁止 git 操作';
      // 写意图与写目标是两个事实（2026-11-26 P 卡事故修正）：
      //  - 解释器 -e/-c 只有在代码里确实出现写 API 时才算写意图；
      //    `node -e "require('./package.json')"` 是只读探查，不再判越界。
      //  - heredoc 正文与引号内的 `>` 不是 shell 重定向。
      //  - 目标解析不出来只能说「无法确认」，不能说「你改了源码」。
      const analysis = analyzeBashWrite(cmd);
      if (!analysis.isWrite) return undefined;
      const cwd = effectiveCommandCwd(cmd, wsRoot);
      if (analysis.targets.length === 0) {
        // 写意图成立但目标无法确认：fail-closed，但文案必须说清是「无法确认」。
        return 'plan-guard: 无法确认该命令的写入目标（P 角色只允许写 openspec/changes/ 下的文件）；'
          + '请改用 write 工具写 openspec/changes/<change>/ 下的文件，或用只读命令（read/grep/cat）完成探查。';
      }
      for (const target of analysis.targets) {
        if (!isPlanTarget(target, cwd)) {
          return `plan-guard: 写目标 "${target}" 不在 openspec/changes/ 目录内`
            + '（P 角色只允许写 openspec/changes/<change>/ 下的文件；源码、测试与仓库其它文件不可写）。';
        }
      }
    }
    return undefined;
  };
}

/** 工具注册表解析：直取 ctx.tools（官方语义），失败回退 ctx.get('tools')（cordis 服务路径，
 *  与 v-orchestrator setup 取 agentPresets 同款）。宿主/ cordis 版本混装（web profile 实证
 *  0.1.1-rc.2 包 + 4.0.1/4.0.2 peer 并存）下直取路径可能静默 undefined（旧语义），回退路径
 *  保证角色工具面仍能注册。两者皆空时必须告警——静默跳过=角色裸奔且无痕。 */
function resolveToolRegistry(agentCtx: unknown): { register(def: unknown): () => void } | undefined {
  const direct = (agentCtx as { tools?: { register(def: unknown): () => void } }).tools;
  if (direct && typeof direct.register === 'function') return direct;
  const fallback = (agentCtx as { get?(name: string): unknown }).get?.('tools');
  if (fallback && typeof (fallback as { register?: unknown }).register === 'function') {
    console.error('[dsh-swarm][debug] tool registry via ctx.get fallback (direct .tools missing)');
    return fallback as { register(def: unknown): () => void };
  }
  return undefined;
}

function safeKeys(ctx: unknown): string {
  try { return Object.keys(ctx as object).slice(0, 12).join(','); } catch { return '<unkeyed>'; }
}

// The unbound W surface has no phase. A bound V2 W card uses the same phase resolver as its descriptor.
export function roleDescriptorKey(role: Role): RoleContractRole | undefined {
  switch (role) {
    case 'v': return 'v';
    case 'p': return 'p';
    case 'pt': return 'pt';
    case 'd': return 'd';
    case 'dt': return 'dt';
    case 'w': return undefined;
    default: return undefined;
  }
}

/** 按角色在 agent scope 注册工具面（统一注册策略）：
 *  所有 kanban 工具从工具工厂选取；执行身份来自 exec.agent，任务绑定来自装配闭包。
 *  can() 权限兜底仍保留在工具 execute 内（纵深防御第二道）。 */
export async function installRoleTools(agentCtx: Context, role: Role, deps: { kanban: KanbanService; wiki: WikiVaultClient; taskId?: string; chainId?: string; kbMode?: 'remote' | 'local'; getPagePrefix?: () => string; runtimeIdentity?: RuntimeIdentity }): Promise<void> {
  const kbMode = deps.kbMode ?? 'remote';
  const getPagePrefix = deps.getPagePrefix ?? (() => 'projects/');
  console.error('[dsh-swarm][debug] installRoleTools role=' + role + ' task=' + deps.taskId);
  const caller = (exec?: ToolExecContext): ToolCaller => exec === undefined
    ? { actor: role, boundTaskId: deps.taskId } // Bare direct-call compatibility for tests.
    : resolveCaller(exec, deps.taskId, agentCtx);
  const resolvedRegistry = resolveToolRegistry(agentCtx);
  const getAgentService = (agentCtx as { get?: (name: string) => unknown }).get;
  const publication = (typeof getAgentService === 'function' ? getAgentService.call(agentCtx, 'kanban') : undefined) as {
    contractPublicationService?: () => ReturnType<KanbanProvider['contractPublicationService']>;
  } | undefined;
  const taskState = (deps.taskId || deps.chainId) && resolvedRegistry && typeof deps.kanban.snapshot === 'function'
    ? await deps.kanban.snapshot()
    : null;
  const currentTask = deps.taskId && taskState ? taskState.tasks.get(deps.taskId) : undefined;
  const taskChain = currentTask && taskState
    ? taskState.chains.get(currentTask.chainId)
    : (deps.chainId && taskState ? taskState.chains.get(deps.chainId) : undefined);
  if (role === 'w' && typeof publication?.contractPublicationService === 'function'
    && (!currentTask || !taskChain)) {
    throw new Error('contract-v2 publication blocked: trusted task and chain binding is unavailable');
  }
  const publicationService = currentTask && taskChain?.executionContractVersion === 2
    ? publication?.contractPublicationService?.()
    : undefined;
  if (currentTask && taskChain?.executionContractVersion === 2
    && typeof publication?.contractPublicationService === 'function' && !publicationService) {
    throw new Error('contract-v2 publication blocked: publication service is unavailable');
  }

  // 每角色可用的 kanban 工具名（V 额外编排、P/W/D 任务工具）
  // 设计表另有 V 专属 kanban_link/chain_show，src/tools/kanban-tools.ts 未实现这两项，
  // 故保持不注册（不为实现而实现多余工具），与设计表的差异以此注释声明。
  const namesFor: Record<Role, string[]> = {
    // V orchestrates and never owns a deliverable: complete/block/heartbeat would only
    // expose tools the persona tells it never to call. Keep them unregistered on every
    // chain version so the surface cannot contradict the role contract.
    v: ['kanban_create', 'kanban_comment', 'kanban_show', 'kanban_chain', 'kanban_list'],
    p: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    w: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    d: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    // 评审角色（正式装配工具面）：PT/DT 任务工具 + 只读（spec 视图等）
    pt: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
    dt: ['kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'kanban_complete', 'kanban_block', 'kanban_heartbeat', 'kanban_comment'],
  };
  const want = new Set(namesFor[role]);
  // A3 / S3: task state is written only by the server-side FailureFact gate.
  // Do not expose a tool that lets the role model seal its own task into
  // blocked from a free-form reason string.
  want.delete('kanban_block');
  const registry = resolvedRegistry && {
    register(definition: unknown) {
      return resolvedRegistry.register(guardToolDefinition(definition as ToolDefinition, {
        taskId: deps.taskId,
        runtimeManaged: Boolean(deps.runtimeIdentity),
        getTaskUnblockSeq: deps.taskId ? async () => {
          const state = await deps.kanban.snapshot();
          let unblockSeq = -1;
          for (const event of state.events) {
            if (event.taskId === deps.taskId && event.kind === 'task/unblocked') unblockSeq = event.seq;
          }
          return unblockSeq;
        } : undefined,
        onLimit: deps.taskId ? async (reason) => {
          const state = await deps.kanban.snapshot();
          const task = state.tasks.get(deps.taskId!);
          if (!task) return { blocked: false, message: `绑定任务 ${deps.taskId} 不存在，未更改看板状态。` };
          if (task.status !== 'running') return { blocked: false, message: `绑定任务 ${task.id} 当前状态为 ${task.status}，未改写该状态。` };
          await deps.kanban.blockTask(task.id, reason, role, { boundTaskId: task.id });
          return { blocked: true, message: `绑定任务 ${task.id} 已置为 blocked。` };
        } : undefined,
      }));
    },
  };
  if (!registry) {
    throw new Error('[dsh-swarm] tool registry unavailable — role=' + role + ' task=' + (deps.taskId ?? '-') + ' ctxKeys=' + safeKeys(agentCtx));
  }

  const descriptorRole = role === 'w' && taskState && currentTask?.assignee === 'w'
    && taskChain?.executionContractVersion === 2
    ? roleForTask(taskState, currentTask)
    : roleDescriptorKey(role);
  for (const tool of buildKanbanTools(deps.kanban, caller, undefined, descriptorRole)) {
    const name = (tool as { name?: string }).name;
    if (name && want.has(name)) registry.register(tool);
  }
  if (role === 'w') {
    if (kbMode === 'remote') {
      const contractPublicationW = currentTask?.mode === 'kb' && taskChain?.executionContractVersion === 2;
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix, {
        ...(publicationService ? { publication: publicationService } : {}),
      })) {
        const name = (tool as { name?: string }).name;
        if (!contractPublicationW || name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
      if (contractPublicationW && publicationService) {
        registry.register(buildContractPublicationTool(deps.wiki, caller, publicationService));
      }
    }
    if (kbMode === 'local' && deps.taskId && publicationService) {
      const localWriter = defineTool({
        name: 'local_w_write',
        description: 'Write the bound W publication through the contract-v2 local publication service. kanban_complete derives page_path, kb_url and publication from the durable record; metadata may be empty. The receipt also returns page_path_absolute (the file to read) and kb_root, because page_path is relative to the local KB root and is not readable from the agent working directory.',
        parameters: {
          pagePath: { type: 'string', required: true },
          content: { type: 'string', required: true },
        },
        output: { schema: { type: 'json' }, render: (_a, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: { pagePath: string; content: string }, exec?: ToolExecContext) {
          if (!exec) {
            throw new Error('permission denied: local W publication requires an actual execution identity');
          }
          const actual = caller(exec);
          if (actual.actor !== 'w' || actual.boundTaskId !== deps.taskId) {
            throw new Error('permission denied: local W publication requires the bound W task');
          }
          const local = deps.wiki as unknown as {
            write(path: string, content: string): Promise<{ path: string }>;
            read(path: string): Promise<{ path: string; rawMd: string }>;
            locate?(path: string): { absolutePath: string; kbRoot: string };
          };
          const result = await publicationService.publishForTask(deps.taskId!, args.content, {
            baseUrl: '',
            write: local.write.bind(local),
            read: local.read.bind(local),
          });
          if (result.kbUrl !== '') {
            throw new Error('contract-v2 local publication identity mismatch');
          }
          // page_path 是相对本地 KB 库根的记录路径（合同按它核对，不可改成绝对路径）；
          // 模型要读原文用 page_path_absolute，否则按相对路径 read 必然 not found。
          const location = local.locate?.(result.pagePath);
          return {
            path: result.pagePath,
            kb_url: '',
            page_path: result.pagePath,
            ...(location
              ? { page_path_absolute: location.absolutePath, kb_root: location.kbRoot }
              : {}),
            publication: {
              sourceRefs: [...result.publication.sourceRefs],
              contentDigest: result.publication.contentDigest,
              resultRef: result.publication.result,
            },
          };
        },
      });
      registry.register(localWriter);
    }
    // local：除受合同发布服务约束的 local_w_write 外不注册 wiki 三原语；prefetch/spec 视图保留
    // 设计表：W 对规格卡只读（spec_card_view）
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
    const worker = new WikiWorker(deps.kanban, deps.wiki, {
      pagePrefix: getPagePrefix,
      kbMode: deps.kbMode,
      ...(publicationService ? { publication: publicationService } : {}),
    });
    const getTask = async (taskId: string) => {
      const state = await deps.kanban.snapshot();
      const t = state.tasks.get(taskId);
      if (!t) throw new Error('unknown task: ' + taskId);
      return t;
    };
    if (!currentTask || !taskState || wPublicationPhase(currentTask, taskState) !== 'w3') {
      for (const tool of buildPrefetchTools(worker, getTask, caller)) registry.register(tool);
    }
  } else if (role === 'd') {
    // D：只读 KB——注册 wiki_read + wiki_search（均走 can('wiki-read')=w/d 只读兜底）；规格卡只读
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const name = (tool as { name?: string }).name;
        if (name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
    }
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'p') {
    // P：KB 只读（仅 remote 模式）+ spec_card_view；wiki_write 不暴露；openspec 写工具由 base 提供
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const name = (tool as { name?: string }).name;
        if (name === 'wiki_read' || name === 'wiki_search') registry.register(tool);
      }
    }
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'pt') {
    // PT：只读评审——spec_card_view + 任务工具（无 create/wiki/执行）；写护栏在 agent-runner 装配
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  } else if (role === 'dt') {
    // DT：只读评审——spec_card_view + wiki 只读（评审区写由 ToolGuard 收窄）
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
    if (kbMode === 'remote') {
      for (const tool of buildWikiTools(deps.wiki, caller, getPagePrefix)) {
        const n = (tool as { name?: string }).name;
        if (n === 'wiki_read' || n === 'wiki_search' || n === 'wiki_write') registry.register(tool);
      }
    }
    // ocr_review：ocr CLI 三子命令（preview/rule/managed）；未安装/托管未配置在 execute 内降级引导，注册无条件。
    // 目标仓库由 execute 内解析（repo 参数 → exec.agent.session.header.cwd）——不注入 cwd，
    // 避免回退到插件进程目录（非仓库，ocr 必报 not a git repository）。能力快照取任务期冻结值，缺少时按 managed。
    registry.register(buildOcrReviewTool({
      getCaller: caller,
      ocrMode: async (taskId) => {
        if (!taskId) return undefined;
        const state = await deps.kanban.snapshot();
        return state.tasks.get(taskId)?.capabilities?.ocr?.mode;
      },
      commentTask: async (taskId, body) => { await deps.kanban.comment(taskId, body, 'system'); },
      emitProgress: (event) => {
        (agentCtx as unknown as { emit?: (name: string, payload: unknown) => void }).emit?.('tool/progress', event);
      },
    }));
  } else if (role === 'v') {
    for (const tool of buildSpecCardTools(deps.kanban, caller)) {
      if ((tool as { name?: string }).name === 'spec_card_view') registry.register(tool);
    }
  }
}

const ROLE_READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'find', 'wiki_read', 'wiki_search', 'kanban_show', 'kanban_chain', 'kanban_list', 'kanban_completion_descriptor', 'spec_card_view']);
export function isCompletedRoleReadTool(name: string): boolean { return ROLE_READ_TOOLS.has(name); }

type WPublicationPhase = 'w1' | 'w2' | 'w3' | 'unknown';

/** Resolve W's phase only from the persisted task mode and parent role identities. */
function wPublicationPhase(task: Task, state: BoardState): WPublicationPhase {
  if (task.mode === 'file') return 'w1';
  if (task.mode !== 'kb') return 'unknown';
  const parentIds = Array.isArray(task.parents) ? task.parents : [];
  const parents = parentIds.map((parentId) => state.tasks.get(parentId)).filter((parent): parent is Task => parent !== undefined);
  const hasPlanParent = parents.some((parent) => parent.assignee === 'p' && parent.mode === 'openspec');
  const hasDeliveryParent = parents.some((parent) => parent.assignee === 'd' && parent.mode === 'execute');
  if (hasPlanParent === hasDeliveryParent) return 'unknown';
  return hasPlanParent ? 'w2' : 'w3';
}

// ── 角色工具 allowlist（P0-1，设计 §5.1）────────────────────────────────────
// 期望集按角色固定；自有层（kanban_*/wiki_*/prefetch_*/spec_card_view/ocr_review）
// 不写入 allow——宿主 restrict 只裁剪继承面，自有层本就可见。
const ROLE_EXPECTED_TOOLS: Record<Exclude<Role, 'v'>, readonly string[]> = {
  d: ['read', 'write', 'edit', 'bash', 'glob', 'grep', 'todo_write', 'working_directory', 'create_worktree',
    'job_list', 'job_output', 'job_kill', 'subagent', 'subagent_fork', 'list_agents', 'wiki_read', 'wiki_search'],
  p: ['read', 'glob', 'grep', 'bash', 'write', 'wiki_read', 'wiki_search'],
  w: ['read', 'wiki_read', 'wiki_search'],
  pt: ['read', 'glob', 'grep', 'bash', 'wiki_read', 'wiki_search'],
  dt: ['read', 'glob', 'grep', 'bash', 'wiki_read', 'wiki_search', 'ocr_review'],
};

/** 自有层工具：注册在 agent 自身层，restrict 不裁剪，也不得出现在 allow。 */
const ROLE_OWN_TOOL_RE = /^(?:kanban_|wiki_|prefetch_)/;
const ROLE_OWN_TOOL_NAMES = new Set(['spec_card_view', 'ocr_review', 'tdd_bootstrap']);

const DEFAULT_MCP_ALLOW_SERVERS = ['tapd', 'semble', 'codegraph'] as const;
/** 只放开查询类 MCP 工具；create/update/delete/index 等写操作默认关闭。 */
const MCP_QUERY_TOOL_RE = /^mcp__[A-Za-z0-9_-]+__(?:get|list|search|query|read|show|find|count|describe|health|discover|check|inspect|view)[_A-Za-z0-9-]*$/i;
const BIG_TOOL_PREFIX_RE = /^(?:mcp__)?(?:gitlab|chrome|yapi|connector)(?:__|_|$)/i;
const RESTRICT_PROBE_NAME = '__dsh_swarm_restriction_probe__';

type RestrictFilter = { allow?: string[]; deny?: string[] };
type RestrictableTools = { restrict(filter: RestrictFilter): unknown };

function resolveRestrictableTools(agentCtx: unknown): RestrictableTools | undefined {
  const direct = (agentCtx as { tools?: Partial<RestrictableTools> }).tools;
  if (direct && typeof direct.restrict === 'function') return direct as RestrictableTools;
  const fallback = (agentCtx as { get?(name: string): unknown }).get?.('tools');
  return fallback && typeof (fallback as Partial<RestrictableTools>).restrict === 'function' ? fallback as RestrictableTools : undefined;
}

/** 继承可见面（restrictableNames）只能由宿主错误文本给出：restrict 校验失败时
 *  列出 known global tools（未知名字整体抛错，不落地任何限制）。 */
function restrictableNames(tools: RestrictableTools): Set<string> | undefined {
  try {
    tools.restrict({ deny: [RESTRICT_PROBE_NAME] });
    return undefined;
  } catch (error) {
    const match = /known global tools:\s*([^;]*)/.exec(error instanceof Error ? error.message : String(error));
    if (!match) return undefined;
    const listed = match[1]!.trim();
    if (listed === '' || listed === '(none)') return new Set();
    return new Set(listed.split(',').map((name) => name.trim().replace(/^"|"$/g, '')).filter(Boolean));
  }
}

function mcpAllowNames(visible: Set<string>, servers: string[]): string[] {
  return [...visible].filter((name) => {
    const server = /^mcp__([A-Za-z0-9_-]+)__/.exec(name)?.[1];
    return server !== undefined && servers.includes(server) && MCP_QUERY_TOOL_RE.test(name);
  });
}

/** 当前角色（D/P/W/PT/DT）在 setup 期裁剪继承工具面：allow 求交失败退 deny 大件前缀，
 *  再失败保留继承面并告警。返回 mode/names 供留痕；disposer 随 agent scope 释放。 */
export function applyRoleToolRestriction(
  agentCtx: unknown,
  role: Role,
  opts: RoleToolRestrictionOptions = {},
): { mode: 'allow' | 'deny' | 'none'; names: string[] } {
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const expected = role === 'v' ? undefined : ROLE_EXPECTED_TOOLS[role];
  if (!expected || expected.length === 0) return { mode: 'none', names: [] };
  const tools = resolveRestrictableTools(agentCtx);
  if (!tools) {
    warn('[dsh-swarm] role tool restriction skipped for ' + role + ': tools.restrict unavailable');
    return { mode: 'none', names: [] };
  }
  const keep = (dispose: unknown): void => {
    if (typeof dispose !== 'function') return;
    const effect = (agentCtx as { effect?: (run: () => () => void) => unknown }).effect;
    if (typeof effect === 'function') effect(() => dispose as () => void);
  };
  const visible = restrictableNames(tools);
  if (visible) {
    const allow = [...new Set([
      ...expected.filter((name) => visible.has(name) && !ROLE_OWN_TOOL_RE.test(name) && !ROLE_OWN_TOOL_NAMES.has(name)),
      ...mcpAllowNames(visible, opts.mcpAllow ?? [...DEFAULT_MCP_ALLOW_SERVERS]),
    ])];
    if (allow.length > 0) {
      try {
        keep(tools.restrict({ allow }));
        return { mode: 'allow', names: allow };
      } catch (error) {
        warn('[dsh-swarm] role tool allow restriction failed for ' + role + ': ' + String(error));
      }
    }
  }
  const deny = visible ? [...visible].filter((name) => BIG_TOOL_PREFIX_RE.test(name)) : [];
  if (deny.length > 0) {
    try {
      keep(tools.restrict({ deny }));
      return { mode: 'deny', names: deny };
    } catch (error) {
      warn('[dsh-swarm] role tool deny restriction failed for ' + role + ': ' + String(error));
    }
  }
  warn('[dsh-swarm] role tool restriction unavailable for ' + role + '; keeping the inherited surface');
  return { mode: 'none', names: [] };
}

export interface RoleToolRestrictionOptions {
  mcpAllow?: string[];
  warn?: (msg: string) => void;
}

/** Global execution boundary for persisted kbn task sessions and their children. */
export function buildCompletedRoleSessionGuard(
  kanban: KanbanService,
  opts: {
    kbMode?: 'remote' | 'local';
    pagePrefix?: string | (() => string);
    trustedPublication?: boolean;
  } = {},
): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  return (execution) => {
    const agent = execution.agent as { id?: unknown; session?: { header?: { id?: unknown; parentSession?: unknown; cwd?: unknown } } } | undefined;
    const header = agent?.session?.header;
    const ownId = typeof agent?.id === 'string' ? agent.id : header?.id;
    const parentId = header?.parentSession;
    const roleSession = [ownId, parentId].find((id) => typeof id === 'string' && /^kbn-t_/.test(id)) as string | undefined;
    const marker = getSessionComposition(agent);
    const markerTaskId = marker && typeof marker === 'object' ? marker.taskId : undefined;
    if (typeof agent?.id === 'string' && typeof header?.id === 'string' && agent.id.startsWith('kbn-') && header.id.startsWith('kbn-') && agent.id !== header.id) {
      return 'permission denied: conflicting role session identity';
    }
    if (roleSession && markerTaskId && roleSession.slice(4) !== markerTaskId) return 'permission denied: conflicting role task binding';
    if (!roleSession && !markerTaskId) {
      if ([ownId, parentId].some((id) => typeof id === 'string' && id.startsWith('kbn-') && !id.startsWith('kbn-v-'))) {
        return 'permission denied: unknown role session identity';
      }
      return undefined;
    }
    const taskId = roleSession ? roleSession.slice(4) : markerTaskId!;
    const name = String(execution.name ?? '');
    const taskState = kanban.snapshotSync();
    const task = taskState.tasks.get(taskId);
    if (!task) return 'permission denied: unknown bound task';
    const chain = taskState.chains.get(task.chainId);
    if (isHistoricalChain(chain) && !ROLE_READ_TOOLS.has(name)) return 'legacy-chain-read-only';
    if (task.status === 'done' || task.status === 'archived') {
      if (ROLE_READ_TOOLS.has(name)) return undefined;
      return '任务已完成，当前角色会话权限已终止；请走链级工作流/创建获授权新任务。';
    }
    if (task.status === 'blocked' && name !== 'kanban_comment' && !ROLE_READ_TOOLS.has(name)) {
      return '当前任务已 blocked；请用 kanban_comment 转述错误，等待任务级恢复。';
    }
    if (task.assignee !== 'v' && (name === 'kanban_complete' || name === 'kanban_block' || name === 'kanban_heartbeat' || name === 'kanban_comment' || name.startsWith('prefetch_'))) {
      const args = execution.arguments as { taskId?: unknown } | undefined;
      if (args?.taskId !== task.id) return 'permission denied: role session may operate only on its bound task';
    }
    const publicationPhase = task.assignee === 'w' ? wPublicationPhase(task, taskState) : undefined;
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && task.status === 'interrupted'
      && !ROLE_READ_TOOLS.has(name) && name !== 'kanban_comment') {
      return `当前任务 ${task.id} 已处于 runtime interrupted；写与执行工具已冻结，请走任务级恢复或重新派发后继续。`;
    }
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && task.status === 'running') {
      const targetKey = runtimeTargetKey({ kind: 'task', chainId: task.chainId, taskId: task.id });
      const current = taskState.runtime.currentByTarget.get(targetKey);
      const target = { kind: 'task' as const, chainId: task.chainId, taskId: task.id };
      const sessionId = typeof header?.id === 'string' ? header.id : task.sessionId;
      const attempt = current?.attemptId
        ? [...taskState.runtime.attempts.values()].find(candidate =>
          runtimeAttemptKey(candidate.identity) === runtimeAttemptKey({
            target,
            roundId: current.roundId!,
            attemptId: current.attemptId!,
            sessionId,
          }))
        : undefined;
      const liveAttempt = Boolean(current && !current.interruptionId
        && (attempt?.status === 'reserved' || attempt?.status === 'active'));
      const hasAttemptHistory = [...taskState.runtime.attempts.values()].some(candidate =>
        runtimeAttemptKey(candidate.identity).startsWith(runtimeTargetKey(target)));
      if (hasAttemptHistory && !liveAttempt && !ROLE_READ_TOOLS.has(name) && name !== 'kanban_comment') {
        return `当前任务 ${task.id} 的 V2 runtime attempt 已失效；写与执行工具已冻结，请走任务级恢复或重新派发后继续。`;
      }
    }
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && name === 'wiki_write') {
      return `contract-v2-${publicationPhase}-publication-blocked: wiki_write is legacy-only; use ${opts.kbMode === 'local' ? 'local_w_write' : 'contract_publish'}`;
    }
    const trustedPublication = task.assignee === 'w'
      && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1'
      && opts.trustedPublication === true
      && (name === 'wiki_write' || name === 'local_w_write' || name === 'contract_publish');
    if (task.assignee === 'w' && chain?.executionContractVersion === 2
      && publicationPhase !== 'w1' && !trustedPublication) {
      const repoRoot = typeof header?.cwd === 'string' ? header.cwd : '/';
      const isWikiPublication = name === 'wiki_write' || name === 'local_w_write' || name === 'contract_publish';
      const isFilesystemWrite = Boolean(buildReadOnlyWriteGuard(repoRoot)(execution));
      const isRunCodeExecution = name === 'run_code';
      if (isWikiPublication || isFilesystemWrite || isRunCodeExecution) {
        return `contract-v2-${publicationPhase}-publication-blocked: accepted source reader and durable publication checkpoint writer are unavailable`;
      }
    }
    if ((task.assignee === 'w' || task.assignee === 'dt') && name === 'wiki_write' && !trustedPublication) {
      const args = execution.arguments as { pagePath?: unknown } | undefined;
      const pagePath = typeof args?.pagePath === 'string' ? args.pagePath : '';
      const workspaceDir = chain?.workspaceDir;
      if (!workspaceDir) return 'wiki-write-outside-task-namespace: chain workspace unavailable';
      const repoSlug = buildRepoSlug(workspaceDir);
      const prefix = typeof opts.pagePrefix === 'function' ? opts.pagePrefix() : opts.pagePrefix ?? 'projects/';
      if (task.assignee === 'w' && pagePath !== `${prefix}${repoSlug}/${task.chainId}/${task.id}.md`) {
        return 'wiki-write-outside-task-namespace: W may only write its current task page';
      }
      if (task.assignee === 'dt' && !isReviewNamespacePath(pagePath, task.chainId, repoSlug, prefix)) {
        return 'wiki-write-outside-review-namespace: DT may only write its current chain review';
      }
    }
    if (task.assignee === 'pt' || task.assignee === 'dt' || (task.assignee === 'w' && !trustedPublication)) {
      const repoRoot = typeof header?.cwd === 'string' ? header.cwd : '/';
      const reviewer = task.assignee === 'dt'
        ? (opts.kbMode === 'local'
          ? buildKbWriteGuard(ensureLocalKbRoot(), { writeScope: 'repo-code' })
          : buildDTWriteGuard(repoRoot, task.chainId, opts.pagePrefix))
        : task.assignee === 'w' && opts.kbMode === 'local'
          ? buildKbWriteGuard(ensureLocalKbRoot())
          : buildReadOnlyWriteGuard(repoRoot);
      return reviewer(execution);
    }
    return undefined;
  };
}

// ── 0.1.0 delegation：全局子代理写护栏────────────────────────────
// 框架事实：agent.ctx guard 不被子代理继承；toolFilter 对 preset
// scoped 工具零作用。故 DT 子代理只读防线只能在插件全局 ctx 注册 guard（全局
// 生效），按发起 agent 会话 header 的 agentPreset 精准判定（childSessionMeta 在子代理
// join 父组合时记录 preset id）：仅 kanban-dt 系收紧，其余（kanban-d 系、主会话
// 及其子代理）一律放行。

/** DT 任务运行期 taskId → chainId 同步缓存（guard 内 wiki review namespace 校验的
 *  解析源；AgentRunner 在 DT 任务 runTask 生命周期内维护，与 permissionBlockedTasks
 *  同为 module-level 进程内记忆）。 */
const dtTaskChainIds = new Map<string, string>();

export function registerDtTaskChain(taskId: string, chainId: string): void {
  dtTaskChainIds.set(taskId, chainId);
}

export function unregisterDtTaskChain(taskId: string): void {
  dtTaskChainIds.delete(taskId);
}

/** 从 execution.agent 提取 session header（真实形态 agent.session.header，dsh-agent
 *  Session.header；取不到返回 undefined → 放行，DT 父会话 agent.ctx guard 兜底）。 */
function extractSessionHeader(agent: unknown): { id?: string; cwd?: string; parentSession?: string; origin?: string; agentPreset?: string } | undefined {
  const a = agent as { session?: { header?: unknown } } | undefined;
  const h = a?.session?.header;
  return h && typeof h === 'object' ? (h as { id?: string; cwd?: string; parentSession?: string; origin?: string; agentPreset?: string }) : undefined;
}

/** Planning child native read-only tools; this list excludes every workflow/write surface. */
export const PLANNING_CHILD_BASE_TOOLS = ['bash', 'read', 'grep', 'glob', 'working_directory', 'skill', 'web_search', 'web_fetch'] as const;

/** Exact MCP retrieval tools approved for planning children; no MCP write tools. */
export const PLANNING_CHILD_MCP_TOOLS = [
  'mcp__codegraph__codegraph_search',
  'mcp__yapi-auto-mcp__yapi_global_search', 'mcp__yapi-auto-mcp__yapi_search_apis',
  'mcp__yapi-auto-mcp__yapi_get_api_desc', 'mcp__yapi-auto-mcp__yapi_get_categories',
  'mcp__yapi-auto-mcp__yapi_list_projects',
] as const;

/** Huashu CDP read-only tools. Tabs actions are constrained by the planning-child guard. */
export const PLANNING_CHILD_CDP_TOOLS = [
  'mcp__huashu-chrome__tabs', 'mcp__huashu-chrome__navigate', 'mcp__huashu-chrome__read_text',
  'mcp__huashu-chrome__query', 'mcp__huashu-chrome__snapshot', 'mcp__huashu-chrome__scroll',
  'mcp__huashu-chrome__wait', 'mcp__huashu-chrome__screenshot',
] as const;

export const PLANNING_CHILD_ALLOWED_TOOLS = [
  ...PLANNING_CHILD_BASE_TOOLS, ...PLANNING_CHILD_MCP_TOOLS, ...PLANNING_CHILD_CDP_TOOLS,
] as const;

/** 共享只读放行：`git branch` 的只读 flag 白名单（列表/查询形态）。管理形态
 *  （-d/-D/--delete、-m/-M/--move、-c/-C/--copy、--set-upstream-to/--unset-upstream/
 *  --track/--no-track/--edit-description）不在名单内，任何裸位置参数（= 创建分支）也一律拒绝。 */
const PLAN_GIT_BRANCH_READ_FLAGS = new Set([
  '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '-l', '--list', '--show-current',
  '--contains', '--merged', '--no-merged', '--points-at',
]);

/** shell 重定向 token（整词）：`>out`、`2>/dev/null`、`2>&1`——写形态已被写护栏拦截，
 *  此处在解析 branch 参数时跳过，避免 `git branch --show-current 2>/dev/null` 被当成位置参数。 */
const SHELL_REDIRECT_TOKEN_RE = /^\d*(?:>>?|<<?|>&)\S*$/;

function isReadOnlyBranchTail(tail: string): boolean {
  const tokens = (tail.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
  let patternAllowed = false;
  let patternUsed = false;
  for (const token of tokens) {
    if (SHELL_REDIRECT_TOKEN_RE.test(token)) continue;
    if (!token.startsWith('-')) {
      // `--list <pattern>` 的唯一位置参数是过滤模式，不是创建分支（实测误拒）。
      if (patternAllowed && !patternUsed) { patternUsed = true; continue; }
      return false; // 其它裸位置参数 = 创建分支
    }
    if (token === '--list' || token === '-l') patternAllowed = true;
    if (PLAN_GIT_BRANCH_READ_FLAGS.has(token)) continue;
    if (/^--(?:format|sort|contains|merged|no-merged|points-at)=/.test(token)) continue;
    return false; // 未识别 flag fail-closed
  }
  return true;
}

/** `git config` 只读判定：只放 --get/--get-all/--get-regexp/--list/-l，任何写形态一律拒绝。 */
const PLAN_GIT_CONFIG_WRITE_RE = /(?:^|\s)(?:--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|--edit|-e)(?:\s|=|$)/;
const PLAN_GIT_CONFIG_READ_RE = /(?:^|\s)(?:--get|--get-all|--get-regexp|--list|-l)(?:\s|=|$)/;

/** 规划会话（P）追加放行的只读 git 形态（共享白名单不动）：branch 列表/查询、tag 列表、
 *  stash list/show、worktree list、config 只读查询。 */
function allowPlanGitVerb(segment: string, verb: string, match: RegExpMatchArray): boolean {
  const tail = segment.slice((match.index ?? 0) + match[0].length);
  if (verb === 'branch') return isReadOnlyBranchTail(tail);
  if (verb === 'remote') return /^\s*(?:-v|--verbose)?\s*$/.test(tail) || /^\s*(?:show|get-url)\b/.test(tail);
  if (verb === 'tag') return /^\s*(?:-l|--list|-n(?:\s+\d+)?|--contains(?:\s+\S+)?|--merged(?:\s+\S+)?|--no-merged(?:\s+\S+)?|--points-at\s+\S+|--sort(?:=\S+|\s+\S+)|--format(?:=\S+|\s+\S+))*\s*$/.test(tail);
  if (verb === 'stash') return /^\s*(?:list|show)(?:\s+.*)?$/.test(tail);
  if (verb === 'worktree') return /^\s*list(?:\s+.*)?$/.test(tail);
  if (verb === 'config') return PLAN_GIT_CONFIG_READ_RE.test(tail) && !PLAN_GIT_CONFIG_WRITE_RE.test(tail);
  return false;
}


/** 需求调查子代理身份判定的注入面。preset 读面必须由调用方注入统一 activeSessionPresetOf，
 *  不得用含 defaultId 回退的 sessionPresetOf；父代理解析失败即不在范围内（回退宿主 sandbox）。 */
export interface PlanningChildGuardDeps {
  readPreset?(agent: unknown): string;
  readParentPreset?(agent: unknown): string;
  resolveParentAgent?(sessionId: string): unknown;
}

/** 统一身份判定：origin=subagent、child live preset=standard、父会话可解析且
 *  parent live preset=swarm，四者全中才算受 planning child 约束。parentSession 是创建事实。 */
export function isPlanningResearchChild(agent: unknown, deps: PlanningChildGuardDeps): boolean {
  const header = extractSessionHeader(agent);
  if (!header || header.origin !== 'subagent') return false;
  const parentSession = header.parentSession;
  if (typeof parentSession !== 'string' || !parentSession) return false;
  const readPreset = deps.readPreset ?? headerPresetOf;
  if (readPreset(agent) !== 'standard') return false;
  const parent = deps.resolveParentAgent?.(parentSession);
  if (parent === undefined || parent === null) return false;
  const readParentPreset = deps.readParentPreset ?? headerPresetOf;
  return readParentPreset(parent) === 'swarm';
}

/** 全局 planning child 写护栏：身份成立时先复用 swarm 主会话硬闸
 *  （扩权参数、git 反选、只读基座），再按工具白名单及 CDP 参数约束判定，不复制任何 swarm 规则；
 *  身份不成立恒放行，回退宿主 sandbox。 */
export function buildPlanningChildGuard(deps: PlanningChildGuardDeps): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const swarmGuard = buildSwarmSessionGuard({ readPreset: () => 'swarm' });
  const cdpReadTools = new Set<string>(PLANNING_CHILD_CDP_TOOLS);
  const tabsReadActions = new Set(['new', 'select', 'list']);
  return (execution) => {
    if (!isPlanningResearchChild(execution?.agent, deps)) return undefined;
    const swarmReason = swarmGuard(execution);
    if (swarmReason) return swarmReason;
    const name = String(execution?.name ?? '');
    if (!(PLANNING_CHILD_ALLOWED_TOOLS as readonly string[]).includes(name)) {
      return 'planning-child-tool-denied: 调查子代理仅允许清单内只读工具，禁止工作流、写入与继续派生';
    }
    if (name.startsWith('mcp__huashu-chrome__')) {
      if (name === 'mcp__huashu-chrome__screenshot' && execution?.arguments && typeof execution.arguments === 'object' && 'savePath' in execution.arguments) {
        return 'planning-child-tool-denied: Huashu screenshot 禁止写入文件';
      }
      if (name === 'mcp__huashu-chrome__tabs') {
        const args = execution?.arguments;
        const action = args && typeof args === 'object' ? (args as Record<string, unknown>)['action'] : undefined;
        if (typeof action !== 'string' || !tabsReadActions.has(action)) {
          return 'planning-child-tool-denied: Huashu tabs 仅允许 new/select/list 只读动作';
        }
      } else if (!cdpReadTools.has(name)) {
        return 'planning-child-tool-denied: 调查子代理禁止 CDP 页面写入/交互/下载/求值工具';
      }
    }
    return undefined;
  };
}

export interface SubagentGuardDeps {
  /** kbn-<taskId> → chainId 同步解析（缺省用 module 缓存；测试注入用）。 */
  getTaskChainId?(taskId: string): string | undefined;
  /** 会话 preset 读取（生产由 dispatcher 注入 session-preset.ts 的统一实现；缺省回落 header
   *  ——创建事实，仅供测试/未接线场景保留既有行为）。 */
  readPreset?(agent: unknown): string;
  getPagePrefix?(): string;
}

/** 全局子代理写护栏：仅 DT 角色会话的"子代理"（preset === 'kanban-dt' 且
 *  header.parentSession 为 kbn-<taskId> 前缀）应用 buildDTWriteGuard。判据：parentSession
 *  缺失或非 kbn- 前缀 → 放行（DT 父会话自身或无关会话；DT 父会话只读由 agent.ctx guard
 *  兜底，双保险）。repoRoot 取子代理 header.cwd（继承 DT 会话 cwd=评审目标仓库）；缺省
 *  '/'（写标记全拦的保守形态）。chainId 从 parentSession（kbn-<taskId>）解析；解析不到
 *  → 空（wiki_write fail-closed 全拒，源码写拦截不受影响）。
 *  preset 判定经 deps.readPreset（统一实现）：子代理继承父组合，引擎真相同样有答案；
 *  header.parentSession 仍是创建事实（子代理会话由 agent-runner 建，不存在空白期改 preset 的窗口）。 */
export function buildSubagentTreeGuard(deps: SubagentGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    if (!header || readPreset(execution?.agent) !== 'kanban-dt') return undefined;
    // 仅真实子代理（parentSession 为 kbn- 前缀）受全局护栏约束；DT 父会话自身
    // parentSession 是主会话或缺失（非 kbn- 前缀），chainId 解析不到 → 空，若误拦
    // 会把 DT 评审写入（wiki_write projects/<repoSlug>/<chain>/review/...）拒掉 → 直接放行。
    const parent = header.parentSession;
    if (typeof parent !== 'string' || !parent.startsWith('kbn-')) return undefined;
    const repoRoot = header.cwd || '/';
    let chainId = '';
    const taskId = parent.slice('kbn-'.length);
    chainId = deps.getTaskChainId?.(taskId) ?? dtTaskChainIds.get(taskId) ?? '';
    return buildDTWriteGuard(repoRoot, chainId, deps.getPagePrefix?.() ?? 'projects/')(execution);
  };
}

/** 蜂群模式主会话硬闸：全局 guard，按会话 preset==='swarm'
 *  精准判定（先例 buildSubagentTreeGuard）。**必须用统一 preset 读面**：web「蜂群模式」标签会话的
 *  header 落宿主默认 'ptc'（2026-09-17 实测），只读 header 会让本闸对目标会话整体失效。
 *  swarm 会话 = 扩权参数教学拦截（宿主 bash/write/edit
 *  schema 广播 sandbox_permissions/justification，模型带参重试会触发天花板会话 approveEscalation
 *  死循环——独立 DT 同款拦截）+ git 反选（与独立 DT 共用 GIT_MUTATION_VERBS/dualVerbGitDenyReason，
 *  buildPlanWriteGuard 同款分段提取判定，跳过 git 全局选项、提取不到动词 fail-closed，先行判定——
 *  git 变更动词多数同时命中只读基座的写标记，须以 swarm-guard 文案优先返回）+ 只读基座
 *  （buildReadOnlyWriteGuard：直接写工具全名拦截 + bash 写标记）。其余会话恒放行
 *  （角色会话自有 agent scope 护栏兜底，双保险不叠加）。 */
export function buildSwarmSessionGuard(deps: SubagentGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    if (!header || readPreset(execution?.agent) !== 'swarm') return undefined;
    const name = String(execution?.name ?? '');
    const args = execution?.arguments ?? {};
    if (name === 'bash' || name === 'write' || name === 'edit') {
      // 扩权参数教学拦截：swarm 直聊会话是 danger-full-access 天花板（无更宽可升），
      // 模型带参会被宿主 approveEscalation 拒（2026-09-02 P 会话 30 连败同根；swarm 会话
      // 宿主直建、无 agent-runner setup 钩子装不了剥参 shadow，guard 拦截是唯一硬面）。
      if (args && typeof args === 'object' && ESCALATION_PARAM_KEYS.some((k) => (args as Record<string, unknown>)[k] !== undefined)) {
        return 'swarm-guard: 本会话为只读蜂群会话——不要传 sandbox_permissions/justification 扩权参数（天花板会话无可升级权限，带参必被宿主拒绝）；去掉该参数后重试';
      }
      if (name === 'bash') {
        const cmd = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['command'] ?? '' : '');
        if (cmd) {
          const segments = splitShellSegments(cmd);
          for (const seg of segments) {
            // 内联脚本（`python3 -c "…['git','commit']…"`）里的 git 动词按脚本内判定：
            // 变更动词拒，只读动词放行；裸分段会把引号内脚本劈开造成误拒。
            const inline = inlineScriptBody(seg);
            if (inline !== null) {
              if (inlineCodeGitVerdict(inline) === 'mutation') return SWARM_GIT_DENY;
              if (CODE_WRITE_RE.test(inline) || analyzeBashWrite(inline).isWrite) return 'write-to-repo-source-denied: bash with write marker';
              continue;
            }
            if (isInertShellTextSegment(seg)) continue;
            if (!GIT_COMMAND_RE.test(seg)) continue;
            const m = seg.match(GIT_VERB_RE);
            const verb = m?.[1];
            // 反选：仅禁变更动词与双态动词的变更子形态；提取不到动词 fail-closed 拒
            if (!verb || GIT_MUTATION_VERBS.has(verb)) return SWARM_GIT_DENY;
            const sub = dualVerbGitDenyReason(verb, seg.slice((m!.index ?? 0) + m![0].length), SWARM_GIT_DENY);
            if (sub) return sub;
          }
        }
      }
    }
    const baseReason = buildReadOnlyWriteGuard(header.cwd || '/', { skipGitCheck: true, contentAwareInline: true })(execution);
    if (baseReason) return baseReason;
    return undefined;
  };
}

// ── 独立评审（standalone DT）：全局 guard + 评审工具全局注册 ───────────────
// 独立评审 = 用户在 dsh web 以「交付评审官 (DT)」preset 直接对话：无绑定任务、不经
// agent-runner 角色组合（无角色工具面、无 agent-scope guard）。本节在插件全局 ctx
// 注册 buildStandaloneDtGuard（仅对独立 DT 会话收紧）与 registerStandaloneReviewerTools
// （ocr_review + wiki 三原语）；链上组合 DT 会话不受影响（自有 agent-scope guard 兜底）。

/** 只读评审类会话（独立 DT / 蜂群主会话共用）禁用的 git 变更动词（反选：只枚举变更面，其余动词放行）。
 *  决策（2026-09-08）：查询/clone/fetch/裸 checkout·switch 放开，仅禁改动代码与分支状态的
 *  git 操作；双态动词（checkout/switch/branch/tag/stash/remote/worktree/config/reflog/notes）
 *  的变更子形态由 dualVerbGitDenyReason 单独判定，此处只列整词禁用项。 */
const GIT_MUTATION_VERBS = new Set([
  'push', 'merge', 'rebase', 'revert', 'cherry-pick', 'filter-branch', 'filter-repo', 'replace',
  'reset', 'restore', 'clean', 'commit', 'add', 'am', 'apply', 'mv', 'rm',
  'gc', 'prune', 'repack', 'bisect',
]);

/** 独立评审 git 变更拒绝文案（错误文案即模型的 prompt：写明放开面，教模型改用合法形态）。 */
const STANDALONE_GIT_DENY = 'standalone-dt: 独立评审禁止 git 变更操作（push/merge/rebase/reset/commit 等）；查询、clone/fetch 与 checkout/switch 裸切换放行';

/** 蜂群会话 git 变更拒绝文案（同款反选语义；文案点名 swarm-guard 便于测试与日志归因）。 */
const SWARM_GIT_DENY = 'swarm-guard: 蜂群会话禁止 git 变更操作（push/merge/rebase/reset/commit 等，执行由工作流 D 角色完成）；查询与 clone/fetch 放行';

/** git 动词提取：跳过全局选项（与 swarm-guard 同款）；提取不到动词 fail-closed 拒。 */
const GIT_VERB_RE = /\bgit(?:\s+(?:--no-pager|-p|-v|--bare|--literal-pathspecs|--no-replace-objects|-C\s+\S+|-c\s+\S+|--git-dir=\S+|--work-tree=\S+|--namespace=\S+))*\s+([a-zA-Z][\w-]*)/;

/** 双态 git 动词的变更子形态判定（rest = 动词之后的命令原文，deny = 命中时的拒绝文案）。
 *  只认旗标语义不做路径解析；`checkout <path>` 与裸切分支同形（无 `--` 分隔）按放行处理
 *  （评审常在临时 clone 中进行，残留风险可接受）。undefined = 放行。 */
function dualVerbGitDenyReason(verb: string, rest: string, deny: string): string | undefined {
  switch (verb) {
    case 'checkout': // 建分支（-b/-B/--orphan）与 `-- <path>` 丢弃工作区改动拒；裸切换放行
      if (/^\s+(?:-\S+\s+)*(?:-b|-B|--orphan)\b/.test(rest)) return deny;
      if (/^\s+--(?:\s|$)/.test(rest)) return deny;
      return undefined;
    case 'switch': // 建/替换分支拒；裸切换放行
      return /^\s+(?:-\S+\s+)*(?:-c|-C|--create|--orphan)\b/.test(rest) ? deny : undefined;
    case 'branch': { // 仅裸/任意非管理旗标放行；建删改（管理旗标 -m/-M/-c/-C/-d/-D 或位置参数命名）拒
      const flagsOnly = /^(?:\s+-\S+)*\s*$/.test(rest);
      const mgmt = /\s-(?:m|M|c|C|d|D)\b/.test(rest);
      return !mgmt && flagsOnly ? undefined : deny;
    }
    case 'tag': // 仅裸/-l/-n 列表放行
      return /^\s*$|^\s+(?:-l\b|-n\b)/.test(rest) ? undefined : deny;
    case 'stash': // 仅 list/show/find 放行（裸 = 打印帮助）
      return /^\s*$|^\s+(?:list|show|find)\b/.test(rest) ? undefined : deny;
    case 'remote': // 仅裸/-v/--verbose/get-url 放行
      return /^\s*$|^\s+(?:-v\b|--verbose\b)|^\s+get-url\b/.test(rest) ? undefined : deny;
    case 'worktree': // 仅裸/list 放行
      return /^\s*$|^\s+list\b/.test(rest) ? undefined : deny;
    case 'config': // 仅读旗标放行；单/双位置参数写入（含 --global）与 --unset 一律拒
      return /^\s*$|^\s+(?:--get\b|--get-all\b|--get-regexp\b|--list\b|-l\b)/.test(rest) ? undefined : deny;
    case 'reflog': // 仅 delete/expire 拒，其余（裸/show）放行
      return /^\s+(?:delete|expire)\b/.test(rest) ? deny : undefined;
    case 'notes': // 仅裸/list/show 放行
      return /^\s*$|^\s+(?:list|show)\b/.test(rest) ? undefined : deny;
    default:
      return undefined;
  }
}

/** 独立评审（standalone DT）全局硬闸。独立会话判定（同时成立）：
 *  会话 preset === 'kanban-dt'（经 deps.readPreset 统一读面）、未经角色组合标记（!isRoleComposed）、parentSession
 *  非 kbn- 前缀（与 buildSubagentTreeGuard 判据对齐：有 kbn- parentSession 的是链上系
 *  DT 子代理，交由该 guard 管——其 incarnation 可能无组合标记、宿主 id 也可能非 kbn-
 *  前缀，漏判会把链评审写入误当独立模式拒掉）、且（能从 execution.agent 取到 session
 *  id 时）id 非 kbn- 前缀。不满足 → 不走独立规则。
 *  独立模式规则（按序）：
 *  1. kanban 写工具（complete/block/comment/heartbeat/create）→ 拒（独立评审不挂任务链）；
 *  2. bash/write/edit → 扩权参数教学拦截（sandbox_permissions/justification 任一
 *     出现即拒并教模型去参——只读会话无扩权场景，宿主沙箱校验报错文案晦涩）；bash
 *     再过 git 反选（swarm-guard 同款分段提取：&&/||/;/|/换行 分段、跳过全局选项、提取不到
 *     动词 fail-closed 拒）：仅禁变更动词与双态动词的变更子形态（见 GIT_STANDALONE_DENY_VERBS
 *     /standaloneGitDenyReason），查询、clone/fetch、裸 checkout/switch 放行；非 git 段不因
 *     git 规则拒绝；最后挂只读基座 buildReadOnlyWriteGuard（写动词/重定向照拒；clone/fetch
 *     落盘是 git 自身行为，BASH_WRITE_RE 无此二动词天然放行，无需特判）；
 *  3. wiki_write（独立模式）→ 仅放行 projects/<repo>/reviews/<主题>-<日期>/ 命名空间；
 *  4. wiki_write（非独立会话）→ 链上组合会话（isRoleComposed）放行（自有 agent-scope
 *     guard 管，链命名空间写入绝不被本 guard 误拦）；swarm 主会话与 W preset 会话放行
 *     （2026-09-16 放宽，写面由工具内路径白名单约束）；其余（main/未知 GUI）拒绝
 *     ——评审工具全局注册后 wiki_write 收紧到评审/知识会话；
 *  5. 其余工具（read/glob/grep/ocr_review/wiki_read/wiki_search 等）→ 放行。 */
/** wiki_write 会话级放行 preset 默认白名单：与 config.ts wikiWritePresets 默认值同源，
 *  仅供 guard deps 未接线（测试/裸调用）时兜底；生产经 dispatcher 注入热读配置。
 *  'ptc'：普通（PTC 模式）会话亦可写 wiki 命名空间——写面本身由 wiki_write 工具内的
 *  六类命名空间白名单硬约束；2026-09-17 起 preset 判定走统一读面（session-preset.ts），
 *  'ptc' 不再是「蜂群会话被误读成 ptc」的兜底，而是显式放行普通会话。 */
export const DEFAULT_WIKI_WRITE_PRESETS: ReadonlyArray<string> = ['swarm', 'kanban-w', 'ptc'];

export interface StandaloneDtGuardDeps {
  /** wiki_write 放行 preset 白名单热读（dispatcher 注入 () => getEffective().wikiWritePresets；
   *  缺省回落 DEFAULT_WIKI_WRITE_PRESETS——测试与未接线场景保持默认行为）。 */
  getWikiWritePresets?: () => ReadonlyArray<string>;
  /** 会话 preset 读取（生产由 dispatcher 注入 session-preset.ts 的统一实现；缺省回落 header
   *  ——创建事实，仅供测试/未接线场景保留既有行为）。 */
  readPreset?(agent: unknown): string;
  getPagePrefix?(): string;
}

export function buildStandaloneWGuard(deps: StandaloneDtGuardDeps & { kbMode?: 'remote' | 'local' } = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution.agent);
    if (!header || readPreset(execution.agent) !== 'kanban-w' || isRoleComposed(execution.agent)) return undefined;
    const id = (execution.agent as { id?: unknown } | undefined)?.id;
    if ([id, header.parentSession].some((value) => typeof value === 'string' && /^kbn-t_/.test(value))) return undefined;
    return deps.kbMode === 'local'
      ? buildKbWriteGuard(ensureLocalKbRoot())(execution)
      : buildReadOnlyWriteGuard(header.cwd || '/')(execution);
  };
}

export function buildStandalonePtGuard(deps: StandaloneDtGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution.agent);
    if (!header || readPreset(execution.agent) !== 'kanban-pt' || isRoleComposed(execution.agent)) return undefined;
    const id = (execution.agent as { id?: unknown } | undefined)?.id;
    if (typeof id === 'string' && id.startsWith('kbn-')) return undefined;
    if (typeof header.parentSession === 'string' && header.parentSession.startsWith('kbn-')) return undefined;
    if (String(execution.name ?? '').startsWith('kanban_')) return 'standalone-pt: 独立评审模式不使用看板工具';
    return buildReadOnlyWriteGuard(header.cwd || '/')(execution);
  };
}

export function buildStandaloneDtGuard(deps: StandaloneDtGuardDeps = {}): (execution: { name?: string; arguments?: unknown; agent?: unknown }) => string | undefined {
  const readPreset = deps.readPreset ?? headerPresetOf;
  return (execution) => {
    const header = extractSessionHeader(execution?.agent);
    const name = String(execution?.name ?? '');
    const agent = execution?.agent as { id?: unknown } | undefined;
    const sessionId = typeof agent?.id === 'string' ? agent.id : undefined;
    const preset = readPreset(execution?.agent);
    // 链上系 DT 子代理（parentSession 为 kbn-<taskId> 前缀）：交由 buildSubagentTreeGuard 管，
    // 本 guard 不按独立模式收紧、也不在非独立分支拒其 wiki_write（链评审目录写入归该 guard 校验）。
    const isDtChainSubagent = !!header
      && preset === 'kanban-dt'
      && typeof header.parentSession === 'string'
      && header.parentSession.startsWith('kbn-');
    const standalone = !!header
      && preset === 'kanban-dt'
      && !isRoleComposed(execution?.agent)
      && !isDtChainSubagent
      && !(sessionId !== undefined && sessionId.startsWith('kbn-'));
    if (standalone) {
      if (name === 'kanban_complete' || name === 'kanban_block' || name === 'kanban_comment' || name === 'kanban_heartbeat' || name === 'kanban_create') {
        return 'standalone-dt: 独立评审模式不使用看板工具';
      }
      if (DIRECT_WRITE_TOOLS.has(name)) return 'standalone-dt: 独立评审只读，禁止直接写入或编辑文件';
      if (name === 'bash' || name === 'write' || name === 'edit') {
        const args = execution?.arguments ?? {};
        // 扩权参数教学拦截：独立评审只读无扩权场景，宿主 bash/write/edit schema 仍广播
        // sandbox_permissions/justification（组合层行为，会话层改不掉），模型重试惯性带参
        // 会触发宿主沙箱校验错误（invalid justification）——在此拦下并教模型去参重试。
        if (args && typeof args === 'object' && ESCALATION_PARAM_KEYS.some((k) => (args as Record<string, unknown>)[k] !== undefined)) {
          return 'standalone-dt: 独立评审为只读会话——不要传 sandbox_permissions/justification 扩权参数（会触发宿主沙箱校验错误）；去掉该参数后重试';
        }
        if (name === 'bash') {
          const cmd = String((args as Record<string, unknown>)['command'] ?? '');
          if (cmd) {
            const segments = cmd.split(/\s*(?:&&|\|\||;|\||\n)\s*/);
            for (const seg of segments) {
              if (!/\bgit\b/.test(seg)) continue;
              const m = seg.match(GIT_VERB_RE);
              const verb = m?.[1];
              // 反选：仅禁变更动词与双态动词的变更子形态；提取不到动词 fail-closed 拒
              if (!verb || GIT_MUTATION_VERBS.has(verb)) return STANDALONE_GIT_DENY;
              if (hasGitWriteOutputOption(seg, m!)) return STANDALONE_GIT_DENY;
              const sub = dualVerbGitDenyReason(verb, seg.slice((m!.index ?? 0) + m![0].length), STANDALONE_GIT_DENY);
              if (sub) return sub;
            }
          }
          const baseReason = buildReadOnlyWriteGuard(header.cwd || '/', { skipGitCheck: true })(execution);
          if (baseReason) return baseReason;
        }
        return undefined;
      }
      if (name === 'wiki_write') {
        const args = execution?.arguments ?? {};
        const pagePath = String(args && typeof args === 'object' ? (args as Record<string, unknown>)['pagePath'] ?? '' : '');
        const prefix = deps.getPagePrefix?.() ?? 'projects/';
        if (!pagePath.startsWith(prefix) || !isStandaloneReviewNamespacePath('projects/' + pagePath.slice(prefix.length))) return 'wiki-write-outside-reviews-namespace: 独立评审仅可写当前 KB 前缀的 reviews 命名空间';
        return undefined;
      }
      return undefined;
    }
    if (name === 'wiki_write') {
      if (isRoleComposed(execution?.agent) || isDtChainSubagent) return undefined;
      // 放宽（2026-09-16）：swarm 主会话与 W preset 会话可写 wiki——can('wiki-write') 本就含 w
      // （permissions.ts），写面由 wiki_write 工具内 assertAllowedWikiPagePath 六类命名空间
      // 白名单硬约束；local 模式 wiki_write 未全局注册，无工具面即无暴露面。
      // 放行面配置化（硬规则 6）：白名单经 deps 热读 config.wikiWritePresets，宿主 preset
      // 体系演化/部署自定义模式 id 时改配置即可；config 缺字段回 []（fail-closed，仅内置默认兜底测试）。
      const allowed = deps.getWikiWritePresets?.() ?? DEFAULT_WIKI_WRITE_PRESETS;
      if (preset !== '' && allowed.includes(preset)) return undefined;
      // 诊断尾巴：报错带实际 preset（或"无"），用户重试一次即可定位会话模式判定缺口
      return 'wiki-write-restricted-to-reviewer-sessions: wiki_write 仅限 DT 评审会话 / W 角色 / swarm 主会话使用（当前会话 preset=' + (preset || '无') + '）';
    }
    return undefined;
  };
}

/** 独立评审工具全局注册：ocr_review + wiki 三原语（wiki_read/wiki_search/wiki_write）。
 *  独立评审不经 agent-runner 角色组合，角色工具面不存在，故在插件全局 ctx 注册；
 *  caller 从 exec.agent 解析实际身份，wiki_write 的会话级收紧由
 *  buildStandaloneDtGuard 完成（链上组合会话/swarm 主会话/W preset 会话放行，
 *  main/未知 GUI 拒绝）。
 *  wiki 客户端按 kbMode 构造（与 registerMainSessionTools 同源：remote 优先 ctx.get('wiki')
 *  注入（测试 mock），生产热读取 getEffective().wikiVault；local 走 LocalWikiClient）。
 *  local 模式不注册 wiki_write：LocalWikiClient.abs 只接受 wiki/** 形态，而 wiki_write
 *  工具边界只放行 projects/... 命名空间——双锁死（任何路径都写不进）。与链上 DT local
 *  行为一致（走 skill/fs 工具而非 wiki 原语）；wiki_read/wiki_search 不受写路径白名单
 *  约束，照常注册。
 *  registry 缺失会阻止 dispatcher 启动，避免无守卫的独立评审工具面。 */
export function registerStandaloneReviewerTools(
  ctx: Context,
  configProvider: ConfigProvider,
  holdDisposer?: (dispose: () => void) => void,
): () => void {
  const registry = ctx.get('tools') as { register(def: ToolDefinition): () => void } | undefined;
  if (!registry || typeof registry.register !== 'function') throw new Error('standalone reviewer tool registry unavailable');
  const disposers: Array<() => void> = [];
  let disposed = false;
  const disposeRegisteredTools = (): void => {
    if (disposed) return;
    let failed = false;
    let firstError: unknown;
    for (let index = disposers.length - 1; index >= 0; index--) {
      try {
        disposers[index]!();
        disposers.splice(index, 1);
      }
      catch (error) { if (!failed) { failed = true; firstError = error; } }
    }
    disposed = disposers.length === 0;
    if (failed) throw new Error('standalone reviewer tool disposal failed: ' + String(firstError));
  };
  holdDisposer?.(disposeRegisteredTools);
  const register = (definition: ToolDefinition): void => {
    const dispose = registry.register(guardToolDefinition(definition));
    if (typeof dispose !== 'function') throw new Error('standalone reviewer tool registration returned no disposer');
    disposers.push(dispose);
  };
  const caller = (exec?: ToolExecContext): ToolCaller => exec === undefined
    ? { actor: 'dt' } // Bare direct-call compatibility for tests.
    : resolveCaller(exec, undefined, ctx);
  try {
    register(buildOcrReviewTool({
      getCaller: caller,
      emitProgress: (event) => {
        (ctx as unknown as { emit?: (name: string, payload: unknown) => void }).emit?.('tool/progress', event);
      },
    })); // 目标仓库同链上路径：repo 参数 → 会话工作目录（见 ocr-review-tools）
    const kbMode = configProvider.mode;
    const wiki = (kbMode === 'local'
      ? new LocalWikiClient(ensureLocalKbRoot())
      : ((ctx.get('wiki') as WikiVaultClient | undefined) ?? new WikiVaultClient(() => configProvider.getEffective().wikiVault))) as WikiVaultClient;
    for (const tool of buildWikiTools(wiki, caller, () => configProvider.getEffective().wikiVault?.pagePrefix ?? 'projects/')) {
      if (kbMode === 'local' && (tool as { name?: string }).name === 'wiki_write') continue;
      register(tool);
    }
  } catch (error) {
    try { disposeRegisteredTools(); }
    catch (cleanupError) { console.error('[dsh-swarm] partial standalone reviewer tool rollback failed: ' + String(cleanupError)); }
    throw error;
  }
  return disposeRegisteredTools;
}
