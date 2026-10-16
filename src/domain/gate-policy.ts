// src/domain/gate-policy.ts
/** kanban_complete 闸派生（纯函数，零 IO）。
 * 2026-10-16 判据层语言无关化：闸**零执行**——插件侧不再跑任何命令，改为「D 受约束声明 + 三重机械核验」：
 *  - verify：三重核验全过（命令可 argv 化 + source 出处锚成立 + D 会话树日志里确有其 bash 调用且无失败标记）
 *  - bounce：命令不可核验 / 出处不可证实 / 声明与实际执行不符 / 分支不一致（同会话 throw 修复重交）
 *  - alarm-skip：核验不可得（legacy 卡缺 command/source、会话日志缺失或不完整）→ task/gate-skipped 留痕放行
 *  - silent-skip：不适用（gates disabled / 非 d-execute / 旧卡无 worktree）
 * 事实（diff、source 锚核验、会话核验）由装配层取，本层只裁决——沿用 diffFiles 既有的两段式。 */
import { isAbsolute } from 'node:path';
import { isTestFile } from './tdd-classify.js';
import { parseArgvCommand } from './tdd-command.js';

/** 核验通过的检查项（留痕口径：命令 / 出处 / runner / 会话证据）。 */
export interface GateChecks {
  command: string;
  source: string;
  runner: string | null;
  testFiles: string[] | null;
  /** 命中的会话 id（D 会话或其后代委派会话）与事件 seq。 */
  sessionId: string;
  seq: number | null;
}

export type GateOutcome =
  | { kind: 'verify'; checks: GateChecks }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string }
  | { kind: 'silent-skip'; reason: string };

/** source 锚核验事实（装配层读 worktree 文件后传入）。 */
export interface GateSourceCheck { ok: boolean; reason?: string }

/** 会话日志核验事实（装配层取 D 会话树后传入；null=不可得 → alarm-skip）。 */
export interface GateSessionCheck {
  match: 'hit-ok' | 'hit-failed' | 'none';
  /** 会话树是否完整可读（false = 部分子会话不可读 → 不得据此 bounce）。 */
  complete: boolean;
  sessionId: string;
  seq?: number;
  note?: string;
}

export type SkippedVerdict =
  | { action: 'allow-alarm'; reason: string }
  | { action: 'bounce'; reason: string }
  | { action: 'proceed' };

/** 文档/配置扩展白名单——对齐 D 卡 body 既有口径「纯文档/配置变更则带 tdd={skipped:{reason}}」（v-orchestrator d 模板）。 */
const DOC_CONFIG_EXT: ReadonlySet<string> = new Set(['md', 'txt', 'json', 'yml', 'yaml', 'toml']);

function extOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : '';
}

function isDocOrConfig(path: string): boolean {
  return DOC_CONFIG_EXT.has(extOf(path));
}

/** ④ tdd.skipped 声明互证：diff 实况三分支（改声明 / tdd 先行 / 放行留痕）。
 * 返回类型排除 proceed（proceed 仅为 test_files 对称核验的"放行"语义）。 */
export function classifySkippedDeclaration(diffFiles: string[] | null): Exclude<SkippedVerdict, { action: 'proceed' }> {
  if (diffFiles === null) return { action: 'allow-alarm', reason: 'tdd skipped by declaration (diff unavailable, 保守放行)' };
  if (diffFiles.some(isTestFile)) {
    return { action: 'bounce', reason: '声明 tdd.skipped 但本次变更包含测试文件：请改声明 tdd.test_files（闸门将实测）' };
  }
  const hasCodeChange = diffFiles.some((f) => !isTestFile(f) && !isDocOrConfig(f));
  if (hasCodeChange) {
    return { action: 'bounce', reason: 'tdd 先行：本次变更含代码文件，必须声明 tdd.test_files（纯文档/配置变更才允许 skipped）' };
  }
  return { action: 'allow-alarm', reason: 'tdd skipped by declaration: pure docs/config change' };
}

/** 对称核验：声明 tdd.test_files 但 diff 零测试变更（拿旧测试交差）→ bounce。
 * 注：2026-10-16 起 deriveGatePlan 不再调用本函数（判据改为「command + source + 会话日志」核验），
 * 保留导出供既有调用方/回归测试；test_files 仅作声明形状与路径合法性校验。 */
export function classifyTestFilesDeclaration(diffFiles: string[] | null): SkippedVerdict {
  if (diffFiles === null)
    return { action: 'allow-alarm', reason: 'diff 基准不可得（TARGET_BRANCH 缺失/规格卡未声明/git 失败）——test_files 对称核验未执行（alarm 留痕放行）' };
  if (diffFiles.some(isTestFile)) return { action: 'proceed' };
  return { action: 'bounce', reason: 'tdd 先行：本次变更未包含测试文件（新增或修改测试文件后重交）' };
}

/** 分支名白名单（targetBranch 创建校验与 body 解析共用）：仅 [A-Za-z0-9._/-] 且不以 `-` 开头——
 *  拒 git 旗标注入（`--output=/x` 可写任意路径文件）。空串返回 false（调用方决定空值语义）。 */
export const isSafeBranchName = (v: string): boolean =>
  v.length > 0 && /^[A-Za-z0-9._/-]+$/.test(v) && !v.startsWith('-');

/** 从 D 卡 body 解析 diff base（`TARGET_BRANCH=<分支名>`）。
 *  upstreamBranch（规格卡 targetBranch 字段）非空白且合法 → 优先采用；否则回落 body 解析。 */
export function resolveDiffBase(body: string, upstreamBranch?: string | null): string | null {
  const up = typeof upstreamBranch === 'string' ? upstreamBranch.trim() : '';
  if (up && isSafeBranchName(up)) return up;
  const m = /TARGET_BRANCH[=:]\s*([^\s，,。；]+)/.exec(body ?? '');
  const base = m ? m[1] : null;
  return base && isSafeBranchName(base) ? base : null;
}

export function branchMatches(current: string | null, declared: unknown): boolean {
  return typeof declared === 'string' && declared.trim().length > 0 && current === declared;
}

interface TddDecl { command?: unknown; source?: unknown; runner?: unknown; test_files?: unknown; skipped?: unknown }

/** 相对路径 + 不得含 .. 段（含 a/../b 形式，一并拒绝，从简从严）。
 * 另限字符 allowlist [A-Za-z0-9._/-]：2026-10-16 起 test_files **不再被拼进 bash -c**（闸零执行），
 * 白名单改为「声明形状校验」——路径必须落在 worktree 内、不得带旗标或 shell 元字符，避免坏声明混过留痕。 */
const isSafeRelativeTestFile = (f: string): boolean =>
  /^[A-Za-z0-9._/-]+$/.test(f) && !isAbsolute(f) && !f.split(/[/\\]/).includes('..')
  && !f.startsWith('-'); // 拒绝以 - 开头的条目：防旗标注入（如 --passWithNoTests 使 0 tests matched 也 exit 0）

export function deriveGatePlan(input: {
  assignee: string; mode: string;
  handoff: { metadata?: Record<string, unknown> };
  config: { enabled: boolean };
  /** 装配层 git diff --name-only base...HEAD 结果；undefined/null=不可得（保守）。 */
  diffFiles?: string[] | null;
  /** source 锚核验事实（装配层读 worktree 文件）；null/缺省=未核验。 */
  sourceCheck?: GateSourceCheck | null;
  /** 会话日志核验事实（装配层取 D 会话树）；null/缺省=不可得。 */
  sessionCheck?: GateSessionCheck | null;
}): GateOutcome {
  const m = input.handoff.metadata ?? {};
  const diff = input.diffFiles ?? null;
  if (!input.config.enabled) return { kind: 'silent-skip', reason: 'gates disabled' };
  if (!(input.assignee === 'd' && input.mode === 'execute'))
    return { kind: 'silent-skip', reason: 'not d/execute' };
  const wt = m['worktree_dir'];
  if (typeof wt !== 'string' || !wt.trim())
    return { kind: 'silent-skip', reason: 'worktree_dir missing (legacy card)' };
  const tdd = m['tdd'] as TddDecl | undefined;
  if (tdd?.skipped) {
    const v = classifySkippedDeclaration(diff);
    return v.action === 'allow-alarm' ? { kind: 'alarm-skip', reason: v.reason } : { kind: 'bounce', reason: v.reason };
  }
  const command = typeof tdd?.command === 'string' ? tdd.command.trim() : '';
  const source = typeof tdd?.source === 'string' ? tdd.source.trim() : '';
  if (!command || !source)
    return { kind: 'alarm-skip', reason: 'legacy 声明缺 tdd.command/source，未核验（留痕放行）——新链须声明 runner/command/source' };
  // ① 语法可核验性（argv 形式单条命令才能与会话日志逐字对账）
  const parsed = parseArgvCommand(command);
  if (!parsed.ok) return { kind: 'bounce', reason: '命令不可核验：' + parsed.reason };
  const files = Array.isArray(tdd?.test_files)
    ? tdd.test_files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : [];
  if (!files.every(isSafeRelativeTestFile))
    return { kind: 'bounce', reason: 'invalid test_files path (relative in-worktree required)' };
  // ② source 出处锚
  if (input.sourceCheck == null) return { kind: 'alarm-skip', reason: 'source 出处锚未核验（核验事实不可得）——留痕放行' };
  if (!input.sourceCheck.ok) return { kind: 'bounce', reason: '命令出处不可证实：' + (input.sourceCheck.reason ?? source) };
  // ③ 会话日志实跑
  const session = input.sessionCheck;
  if (session == null)
    return { kind: 'alarm-skip', reason: `会话日志不可得，命令 '${command}' 是否实跑未核验——留痕放行` };
  if (session.match === 'none' && !session.complete)
    return { kind: 'alarm-skip', reason: `D 会话树不完整（部分子会话不可读），未核验命令 '${command}' 是否实跑——留痕放行` };
  if (session.match === 'hit-ok') {
    return {
      kind: 'verify',
      checks: {
        command, source,
        runner: typeof tdd?.runner === 'string' && tdd.runner.trim() ? tdd.runner.trim() : null,
        testFiles: files.length > 0 ? files : null,
        sessionId: session.sessionId,
        seq: session.seq ?? null,
      },
    };
  }
  const where = `会话 ${session.sessionId} seq ${session.seq ?? '?'}`;
  if (session.match === 'hit-failed')
    return { kind: 'bounce', reason: `声明与实际执行不符：${where} 中命令 '${command}' 执行未通过${session.note ? '（' + session.note + '）' : ''}——先在会话里跑通再重交` };
  return { kind: 'bounce', reason: `声明与实际执行不符：D 会话树（根 ${session.sessionId}，含子孙委派会话）全树可读但无命令 '${command}' 的执行记录——请实际执行后重交` };
}
