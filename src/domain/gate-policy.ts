// src/domain/gate-policy.ts
/** kanban_complete 闸派生（纯函数，零 IO）。
 * 2026-10-17 执行闸 v2（§9 用户裁决）：闸**真执行** D 声明的测试命令，§1 的三重核验降级为**前置门 + 留痕层**：
 *  - execute：前置门全过（argv 可解析 + test_files 合法 + source 出处锚成立）→ 交装配层执行，由执行结果裁决
 *  - bounce：命令不可 argv 化（注入面）/ test_files 路径非法 / 出处不可证实 / 分支不一致 / 执行未通过
 *  - alarm-skip：核验不可得（legacy 卡缺 command/source、source 锚未核验）→ task/gate-skipped 留痕放行
 *  - silent-skip：不适用（gates disabled / 非 d-execute / 旧卡无 worktree）
 * 事实（diff、source 锚核验、执行结果、日志闸留痕、工作区差异）由装配层取，本层只裁决——
 * 沿用 diffFiles 既有的两段式；**日志闸（session-tree + matchSessionRun）只进 detail 留痕，不参与判据**（E3）。 */
import { isAbsolute } from 'node:path';
import { isTestFile } from './tdd-classify.js';
import { parseArgvCommand } from './tdd-command.js';
import { splitVerificationSource, type VerificationDeclarationV1 } from './verification.js';

/** 执行计划（前置门全过后交装配层执行；留痕口径：命令 / 出处 / runner / 声明测试文件 / 执行目录）。 */
export interface ExecutePlan {
  command: string;
  source: string;
  runner: string | null;
  testFiles: string[] | null;
  workdir: string;
}

export type GateOutcome =
  | { kind: 'execute'; plan: ExecutePlan }
  | { kind: 'bounce'; reason: string }
  | { kind: 'alarm-skip'; reason: string }
  | { kind: 'silent-skip'; reason: string };

/** source 锚核验事实（装配层读 worktree 文件后传入）。 */
export interface GateSourceCheck { ok: boolean; reason?: string }

/** 一次命令执行的客观事实（与执行器实现无关；provider 直接透传 runTddCommand 的结果）。 */
export interface GateRunFact {
  kind: 'pass' | 'fail' | 'env';
  reason: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  outputTail: string;
}

/** 留痕钩子（**不参与判定**）：日志闸留痕 + 工作区告警。 */
export interface GateHooks { sessionTrace?: string; workspaceDelta?: string }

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
 * 另限字符 allowlist [A-Za-z0-9._/-]：命令由宿主 ShellExecutor 以 `bash -c` 形态执行（A2），
 * 白名单同时挡住旗标/元字符混入声明——路径必须落在 worktree 内。 */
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
    return { kind: 'alarm-skip', reason: 'legacy 声明缺 tdd.command/source，未执行（留痕放行）——新链须声明 runner/command/source' };
  // ① 前置门：命令可 argv 化（宿主以 bash -c 执行，shell 构造既是注入面也是不可核验面）
  const parsed = parseArgvCommand(command);
  if (!parsed.ok) return { kind: 'bounce', reason: '命令不可核验：' + parsed.reason };
  const files = Array.isArray(tdd?.test_files)
    ? tdd.test_files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    : [];
  if (!files.every(isSafeRelativeTestFile))
    return { kind: 'bounce', reason: 'invalid test_files path (relative in-worktree required)' };
  // ② 前置门：source 出处锚（挡住凭空捏造命令）
  if (input.sourceCheck == null) return { kind: 'alarm-skip', reason: 'source 出处锚未核验（核验事实不可得）——留痕放行' };
  if (!input.sourceCheck.ok) return { kind: 'bounce', reason: '命令出处不可证实：' + (input.sourceCheck.reason ?? source) };
  // 前置门全过 → 交装配层执行（执行闸；结果由 resolveGateVerdict 裁决）
  return {
    kind: 'execute',
    plan: {
      command, source,
      runner: typeof tdd?.runner === 'string' && tdd.runner.trim() ? tdd.runner.trim() : null,
      testFiles: files.length > 0 ? files : null,
      workdir: wt.trim(),
    },
  };
}

/** 验证声明闸事实（装配层采集：基线文件存在/内容、当前 diff 状态；闸本身不 spawn）。 */
export interface VerificationGateFacts {
  baselineSha: string | null;
  baselineFileExists(path: string): boolean;
  baselineFileContains(path: string, needle: string): boolean;
  diff: { status: string; path: string }[];
}

/** 基建路径：依赖/锁文件、runner 配置、构建文件（新增即需基线 source 证明，否则 bounce）。 */
const INFRA_BASENAMES: ReadonlySet<string> = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  'go.mod', 'go.sum', 'requirements.txt', 'pyproject.toml', 'poetry.lock', 'Pipfile', 'Pipfile.lock',
  'setup.py', 'setup.cfg', 'tox.ini', 'pytest.ini', 'noxfile.py',
  'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock', 'composer.json', 'composer.lock',
  'pubspec.yaml', 'pubspec.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
  'Makefile', 'makefile', 'GNUmakefile', 'CMakeLists.txt', 'tsconfig.json', 'Dockerfile',
]);
const INFRA_CONFIG_RE = /(^|\/)((jest|vitest|mocha|karma|playwright|cypress|ava|tap)\.config\.[cm]?[jt]s|\.[a-z]+rc(\.[a-z]+)?|\.github\/workflows\/.*)$/i;

function isInfrastructurePath(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return INFRA_BASENAMES.has(base) || INFRA_CONFIG_RE.test(path);
}

/** 新增测试用例（既有 runner 下允许）：test/**、tests/**、**\/*.test.*；目录随文件创建不算基建。 */
function isTestCasePath(path: string): boolean {
  return isTestFile(path) || /(^|\/)(test|tests)\//.test(path);
}

function isAdded(status: string): boolean {
  return status === '??' || status === 'added' || /^A/.test(status);
}

/** 新增基建清单（manual 模式任何新增基建都算；command 模式需与基线 source 同文件才放行）。 */
function addedInfrastructure(diff: { status: string; path: string }[]): string[] {
  return diff.filter((entry) => isAdded(entry.status) && isInfrastructurePath(entry.path) && !isTestCasePath(entry.path))
    .map((entry) => entry.path);
}

/** 验证声明闸（纯函数，不 spawn）：一致性 + 基线 source + 禁自建；ok=true 且 alarms 留痕时由调用方继续执行。
 *  旧链无声明 → alarm-skip:verification-missing（放行，不改变既有执行闸行为）。 */
export function evaluateVerificationGate(
  declaration: VerificationDeclarationV1 | null,
  metadata: Record<string, unknown>,
  facts: VerificationGateFacts,
): { ok: boolean; alarms: string[]; reason?: string } {
  const alarms: string[] = [];
  if (!declaration) return { ok: true, alarms: ['alarm-skip:verification-missing'] };
  const tdd = metadata['tdd'] as { command?: unknown; source?: unknown; skipped?: { reason?: unknown } } | undefined;

  if (declaration.mode === 'manual') {
    const reason = typeof tdd?.skipped?.reason === 'string' ? tdd.skipped.reason.trim() : '';
    const declaredReason = (declaration.reason ?? '').trim();
    if (!reason) return { ok: false, alarms, reason: `manual 验证声明必须带 tdd.skipped{reason}（不执行命令）：期望 reason "${declaredReason}"` };
    if (reason !== declaredReason) return { ok: false, alarms, reason: `tdd.skipped.reason 必须与验证声明逐字一致：声明 "${declaredReason}"，实际 "${reason}"` };
    const infra = addedInfrastructure(facts.diff);
    if (infra.length > 0) return { ok: false, alarms, reason: `manual 声明禁止新增基建：${infra.join(', ')}` };
    if (!facts.baselineSha) alarms.push('alarm-skip:baseline-unresolved');
    return { ok: true, alarms };
  }

  const command = (declaration.command ?? '').trim();
  const source = (declaration.source ?? '').trim();
  const gotCommand = typeof tdd?.command === 'string' ? tdd.command.trim() : '';
  const gotSource = typeof tdd?.source === 'string' ? tdd.source.trim() : '';
  if (gotCommand !== command) return { ok: false, alarms, reason: `tdd.command 必须与验证声明逐字一致：声明 "${command}"，实际 "${gotCommand}"` };
  if (gotSource !== source) return { ok: false, alarms, reason: `tdd.source 必须与验证声明逐字一致：声明 "${source}"，实际 "${gotSource}"` };
  if (!facts.baselineSha) return { ok: false, alarms, reason: '基线不可解析（baselineSha 为空）：command 声明必须有基线提交（baseline-unresolved）' };

  const split = splitVerificationSource(source);
  if (!split) return { ok: false, alarms, reason: `source 格式非法（期望 '<path>#<anchor>'）：${source}` };
  if (!facts.baselineFileExists(split.path)) {
    return { ok: false, alarms, reason: `source 在基线提交 ${facts.baselineSha} 中不存在：${split.path}（新增基建不能充当 source）` };
  }
  if (!facts.baselineFileContains(split.path, command) && !facts.baselineFileContains(split.path, split.anchor)) {
    return { ok: false, alarms, reason: `source 不可证实命令出处：基线 ${split.path} 不含命令 "${command}" 或锚 "${split.anchor}"` };
  }

  const changed = new Set(facts.diff.map((entry) => entry.path));
  const missingTests = (declaration.testFiles ?? []).filter((file) => !changed.has(file));
  if (missingTests.length > 0) {
    return { ok: false, alarms, reason: `test_files 必须出现在当前 diff/worktree：${missingTests.join(', ')}` };
  }

  const infra = addedInfrastructure(facts.diff).filter((path) => path !== split.path);
  if (infra.length > 0) {
    return { ok: false, alarms, reason: `新增基建不在基线 source 内（禁止自建依赖/scripts/测试配置/构建文件）：${infra.join(', ')}` };
  }
  return { ok: true, alarms };
}

/** 执行闸裁决（纯函数）：把「执行计划 + 一次执行事实 + 留痕钩子」判成 gate hook 返回形状。
 *  - run === null（执行器不可用/未执行）→ skipped：留痕放行，不阻断链；
 *  - env（环境类：超时/命令不存在/沙箱不可用…）→ skipped：**不计 D 的账**（不消耗 MAX_GATE_BOUNCES 预算）；
 *  - fail → ok:false：detail 带命令 / 退出码 / 判据理由 / 输出尾部，便于 D 一轮自纠；
 *  - pass → ok:true：detail 带日志闸留痕（sessionTrace）与工作区告警（workspaceDelta）。
 *  **日志闸只进 detail，绝不参与判定**（E3 降级为留痕/告警）。 */
export function resolveGateVerdict(input: {
  plan: ExecutePlan;
  run: GateRunFact | null;
  hooks?: GateHooks;
}): { ok: boolean; detail: string } | { skipped: true; reason: string } {
  const { plan, run } = input;
  if (run === null) return { skipped: true, reason: '执行器不可用/未执行——留痕放行' };
  if (run.kind === 'env') return { skipped: true, reason: `环境类：${run.reason}——不计 D 的账，留痕放行` };
  const trace = typeof input.hooks?.sessionTrace === 'string' && input.hooks.sessionTrace.trim()
    ? input.hooks.sessionTrace.trim()
    : 'session-evidence: unavailable';
  const delta = typeof input.hooks?.workspaceDelta === 'string' && input.hooks.workspaceDelta.trim()
    ? `｜工作区告警：${input.hooks.workspaceDelta.trim()}`
    : '';
  if (run.kind === 'fail') {
    const exit = `退出码 ${run.exitCode === null ? 'null' : run.exitCode}`;
    const signal = run.signal ? `｜信号 ${run.signal}` : '';
    return { ok: false, detail: `执行闸未通过：命令 ${plan.command}｜${exit}${signal}｜${run.reason}｜输出尾部：${run.outputTail}${delta}` };
  }
  return { ok: true, detail: `执行闸通过：命令 ${plan.command}｜退出码 0｜耗时 ${run.durationMs}ms｜${trace}${delta}` };
}
