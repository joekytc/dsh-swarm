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
import { activeTddCommand, deriveTddTestScope, matchesTddTestPattern, splitTddSource, type TddPlanV1 } from './tdd-plan.js';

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

interface TddDecl {
  command?: unknown; source?: unknown; runner?: unknown; test_files?: unknown; skipped?: unknown;
  red?: unknown; green?: unknown; unavailableApproved?: unknown;
}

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

/** TDD 计划闸事实（装配层采集：基线/当前文件内容、diff、提交顺序；闸本身不 spawn）。 */
export interface TddGateFacts {
  baselineSha: string | null;
  baselineFileExists(path: string): boolean;
  baselineFileContains(path: string, needle: string): boolean;
  diff: { status: string; path: string }[];
  /** 基线/当前文件内容（可选）；缺失时跳过依赖与 scripts 超集复核。 */
  baselineFileContent?(path: string): string | null;
  currentFileContent?(path: string): string | null;
  /** a 是否不晚于 b；null/缺省表示提交顺序不可判定。 */
  isAncestor?(commit: string, of: string): boolean | null;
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

interface ManifestLike { dependencies?: unknown; devDependencies?: unknown; scripts?: unknown }

function parseManifest(raw: string | null): ManifestLike | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as ManifestLike) : null;
  } catch { return null; }
}

function sectionOf(manifest: ManifestLike | null, key: 'dependencies' | 'devDependencies' | 'scripts'): Record<string, unknown> {
  const value = manifest?.[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** package.json 锚的结构化解析结果：命中的键与其所属段（段名决定该键是 scripts 脚本还是依赖）。 */
interface ManifestAnchorHit {
  section: 'scripts' | 'dependencies' | 'devDependencies';
  key: string;
  value: unknown;
}

/** package.json 锚：`<段>.<键>`，键可含冒号（npm script 名如 `test:run`）。
 *  段名是 `scripts`/`dependencies`/`devDependencies` 时，锚点之后的**整段**都是键名
 *  （`scripts.test:run` → scripts 段的键 `test:run`），不按点号再拆层级——
 *  否则含冒号的单键脚本会被误判成不存在的嵌套键。
 *  依赖段的前缀只用来剥掉段名，不限定归属段：`dependencies.vitest` 与 `devDependencies.vitest`
 *  指同一个依赖名，声明在任一依赖段即算命中（与执行层 source 锚同口径）。 */
function manifestAnchorHit(manifest: ManifestLike | null, anchor: string): ManifestAnchorHit | null {
  if (!manifest) return null;
  if (anchor.startsWith('scripts.')) {
    const key = anchor.slice('scripts.'.length);
    if (!key) return null;
    const scripts = sectionOf(manifest, 'scripts');
    if (!Object.hasOwn(scripts, key)) return null;
    return { section: 'scripts', key, value: scripts[key] };
  }
  // Bare manifest anchors still mean a dependency name (legacy and current
  // prompts use both `package.json#vitest` and `package.json#devDependencies.vitest`).
  const dependency = anchor.startsWith('devDependencies.') ? anchor.slice('devDependencies.'.length)
    : anchor.startsWith('dependencies.') ? anchor.slice('dependencies.'.length)
      : !anchor.startsWith('scripts.') ? anchor : null;
  if (dependency === null || !dependency) return null;
  for (const section of ['dependencies', 'devDependencies'] as const) {
    const entries = sectionOf(manifest, section);
    if (!Object.hasOwn(entries, dependency)) continue;
    return { section, key: dependency, value: entries[dependency] };
  }
  return null;
}

/** package.json 依赖/scripts 相对基线的变更（不可读时返回 null，由调用方跳过）。 */
function packageDelta(facts: TddGateFacts): { deps: string[]; scripts: string[] } | null {
  const readBaseline = facts.baselineFileContent;
  const readCurrent = facts.currentFileContent;
  if (!readBaseline || !readCurrent) return null;
  const before = parseManifest(readBaseline('package.json'));
  const after = parseManifest(readCurrent('package.json'));
  if (!after) return { deps: [], scripts: [] };
  const deps = new Set<string>();
  for (const key of ['dependencies', 'devDependencies'] as const) {
    const prev = sectionOf(before, key);
    const next = sectionOf(after, key);
    for (const [name, version] of Object.entries(next)) {
      if (prev[name] !== version) deps.add(name);
    }
  }
  const prevScripts = sectionOf(before, 'scripts');
  const nextScripts = sectionOf(after, 'scripts');
  const scripts = Object.keys(nextScripts).filter((name) => prevScripts[name] !== nextScripts[name]);
  return { deps: [...deps].sort(), scripts: scripts.sort() };
}

/** 纯文档/配置路径：docs/**、*.md、*.json|*.yml|*.yaml|*.toml（package.json 依赖/scripts 另行复核）。 */
function isDocsOnlyPath(path: string): boolean {
  return path.startsWith('docs/') || DOC_CONFIG_EXT.has(extOf(path));
}

const RED_FORMS = '合法形态：①测试提交早于实现提交 ②同提交且 red.exit 非 0 且有失败输出 ③无提交顺序时由 DT 核对 RED 输出';

function redVerdict(
  metadata: Record<string, unknown>,
  tdd: TddDecl | undefined,
  facts: TddGateFacts,
): { ok: boolean; alarms: string[]; reason?: string } {
  const raw = tdd?.red;
  if (typeof raw !== 'object' || raw === null) return { ok: false, alarms: [], reason: '缺少 RED 证据；' + RED_FORMS };
  const red = raw as Record<string, unknown>;
  const redCommit = typeof red['commit'] === 'string' ? red['commit'].trim() : '';
  const implCommit = typeof metadata['commit_hash'] === 'string' ? metadata['commit_hash'].trim() : '';
  const failedRun = typeof red['exit'] === 'number' && red['exit'] !== 0
    && typeof red['output'] === 'string' && red['output'].trim().length > 0;
  const sameCommit = redCommit !== '' && redCommit === implCommit;
  if (sameCommit && failedRun) return { ok: true, alarms: [] };
  const earlier = redCommit && implCommit && facts.isAncestor ? facts.isAncestor(redCommit, implCommit) : null;
  if (earlier === true) {
    if (!sameCommit) return { ok: true, alarms: [] };
    return { ok: false, alarms: [], reason: 'RED 与实现同提交时必须记录 red.exit 非 0 与失败输出' };
  }
  if (earlier === false && !sameCommit) {
    return { ok: false, alarms: [], reason: `RED 提交 ${redCommit} 不早于实现提交 ${implCommit}，且不满足同提交失败证据` };
  }
  return { ok: true, alarms: ['alarm-verify:tdd-red-dt'] };
}

/** 新增基建清单（manual 模式任何新增基建都算；command 模式需与基线 source 同文件才放行）。 */
function addedInfrastructure(diff: { status: string; path: string }[]): string[] {
  return diff.filter((entry) => isAdded(entry.status) && isInfrastructurePath(entry.path) && !isTestCasePath(entry.path))
    .map((entry) => entry.path);
}

/** TDD 计划闸（纯函数，不 spawn）：计划 ↔ 声明一致性 + source 归属/基线 + bootstrap 超集 + RED/GREEN 证据。
 *  旧链无计划 → alarm-skip:tdd-plan-missing（放行，不改变既有执行闸行为）。 */
export function evaluateTddGate(
  plan: TddPlanV1 | null,
  metadata: Record<string, unknown>,
  facts: TddGateFacts,
): { ok: boolean; alarms: string[]; reason?: string; classification?: 'plan-review-required' } {
  const alarms: string[] = [];
  if (!plan) return { ok: true, alarms: ['alarm-skip:tdd-plan-missing'] };
  const tdd = metadata['tdd'] as TddDecl | undefined;
  const delta = packageDelta(facts);

  if (plan.mode === 'unavailable') {
    if (!plan.unavailable || !plan.unavailable.reason || plan.unavailable.evidence.length === 0) {
      return { ok: false, alarms, reason: 'unavailable 计划必须带 reason 与非空 evidence' };
    }
    // DT 在 D 完成后审批；此处只留痕，审批由 DT 交接的 tddUnavailableApproved 强制。
    return {
      ok: true,
      alarms: [tdd?.unavailableApproved === true ? 'alarm-skip:tdd-unavailable' : 'alarm-verify:tdd-unavailable-pending-dt'],
    };
  }

  if (plan.docsOnly) {
    const skipped = typeof tdd?.skipped === 'object' && tdd.skipped !== null ? tdd.skipped as Record<string, unknown> : null;
    const reason = typeof skipped?.['reason'] === 'string' ? skipped['reason'].trim() : '';
    if (reason !== 'docs-only') {
      return { ok: false, alarms, reason: `docs-only 计划必须声明 tdd.skipped{reason:"docs-only"}（实际 reason: ${JSON.stringify(reason)}）` };
    }
    const infra = addedInfrastructure(facts.diff);
    if (infra.length > 0) return { ok: false, alarms, classification: 'plan-review-required', reason: `docs-only 计划与实际新增基建不一致：${infra.join(', ')}` };
    const code = facts.diff.filter((entry) => !isDocsOnlyPath(entry.path)).map((entry) => entry.path);
    if (code.length > 0) return { ok: false, alarms, classification: 'plan-review-required', reason: `docs-only 计划与实际代码范围不一致：${code.join(', ')}` };
    if (delta && (delta.deps.length > 0 || delta.scripts.length > 0)) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `docs-only 计划与实际依赖/scripts 范围不一致：${[...delta.deps, ...delta.scripts].join(', ')}` };
    }
    return { ok: true, alarms };
  }

  if (tdd?.skipped) return { ok: false, alarms, reason: '代码变更不得声明 tdd.skipped（纯文档/配置请把计划标为 docsOnly）' };
  const active = activeTddCommand(plan);
  if (!active) return { ok: false, alarms, reason: 'tdd 计划缺 existingRunner/plan（无可执行 runner）' };

  const command = active.command.join(' ');
  const source = active.source;
  // command/source 是执行者的回报字段，不是执行授权。执行层一律用冻结卡里的 canonical
  // command/source；文字不同不应打回，也绝不能据此执行 agent 自报的替代命令。
  const split = splitTddSource(source);
  if (!split) return { ok: false, alarms, reason: `source 格式非法（期望 '<path>#<anchor>'）：${source}` };
  const runner = plan.existingRunner;
  if (runner) {
    if (!facts.baselineSha) return { ok: false, alarms, classification: 'plan-review-required', reason: '基线不可解析（baselineSha 为空）：existingRunner 的 source 必须有基线提交' };
    if (!facts.baselineFileExists(split.path)) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `source 在基线提交 ${facts.baselineSha} 中不存在：${split.path}（新增基建不能充当 source）` };
    }
    const anchored = sourceAnchorResolves(facts, split.path, split.anchor, command);
    if (!anchored.ok) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: anchored.reason };
    }
  } else if (plan.plan) {
    const writePaths = new Set(plan.plan.writeFiles.map((file) => file.path));
    const depKey = split.path === 'package.json' && split.anchor.startsWith('devDependencies.')
      ? split.anchor.slice('devDependencies.'.length)
      : '';
    const inDeps = depKey !== '' && Object.hasOwn(plan.plan.devDependencies, depKey);
    if (!writePaths.has(split.path) && !inDeps) {
      return { ok: false, alarms, reason: `plan.source 必须属于 writeFiles 或 devDependencies：${source}` };
    }
  }

  const changed = new Set(facts.diff.map((entry) => entry.path));
  if (plan.plan) {
    const missingTests = plan.plan.testFiles.filter((file) => !changed.has(file));
    if (missingTests.length > 0) {
      return { ok: false, alarms, reason: `test_files 必须出现在当前 diff/worktree：${missingTests.join(', ')}` };
    }
    const allowedAdded = new Set([
      ...plan.plan.writeFiles.map((file) => file.path),
      ...plan.plan.testFiles,
      ...(plan.plan.implementationFiles ?? []),
    ]);
    const outside = facts.diff.filter((entry) => isAdded(entry.status) && !allowedAdded.has(entry.path))
      .map((entry) => entry.path);
    if (outside.length > 0) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `新增文件超出冻结计划（bootstrap/test/implementation）：${outside.join(', ')}` };
    }
    const actualTests = Array.isArray(tdd?.test_files)
      ? tdd.test_files.filter((file): file is string => typeof file === 'string' && file.trim().length > 0)
      : [];
    if (!sameStringSet(actualTests, plan.plan.testFiles)) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `test_files 超出或遗漏冻结测试范围：计划 [${plan.plan.testFiles.join(', ')}]，实际 [${actualTests.join(', ')}]` };
    }
  } else if (runner) {
    const declared = Array.isArray(tdd?.test_files)
      ? tdd.test_files.filter((file): file is string => typeof file === 'string' && file.trim().length > 0)
      : [];
    const scope = deriveTddTestScope(runner);
    if (scope.kind === 'explicit-files' && !sameStringSet(declared, scope.files)) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `test_files 超出或遗漏冻结测试范围：计划 [${scope.files.join(', ')}]，实际 [${declared.join(', ')}]` };
    }
    const allowedPatterns = scope.kind === 'explicit-patterns' ? scope.patterns : runner.testPattern;
    const unmatched = declared.filter((file) => !matchesTddTestPattern(file, allowedPatterns));
    if (unmatched.length > 0) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `test_files 超出冻结测试范围（${allowedPatterns.join(', ')}）：${unmatched.join(', ')}` };
    }
  }

  if (delta) {
    const planned = plan.plan?.devDependencies ?? {};
    const outsideDeps = delta.deps.filter((name) => !Object.hasOwn(planned, name));
    if (outsideDeps.length > 0) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `依赖超出冻结计划（需确认后修订）：${outsideDeps.join(', ')}` };
    }
    if (delta.scripts.length > 0) {
      return { ok: false, alarms, classification: 'plan-review-required', reason: `存在计划外 scripts 变更（需确认后修订）：${delta.scripts.join(', ')}` };
    }
  }

  const red = redVerdict(metadata, tdd, facts);
  if (!red.ok) return { ok: false, alarms, reason: red.reason ?? 'RED 证据不足' };
  alarms.push(...red.alarms);
  // GREEN 由下游 ShellExecutor 的实跑退出码判定；agent 自报字段缺失/不一致不应覆盖系统实测。

  const allowed = runner
    ? new Set([split.path])
    : new Set((plan.plan?.writeFiles ?? []).map((file) => file.path));
  const infra = addedInfrastructure(facts.diff).filter((path) => !allowed.has(path));
  if (infra.length > 0) {
    return { ok: false, alarms, classification: 'plan-review-required', reason: `新增基建超出冻结计划（需确认后修订）：${infra.join(', ')}` };
  }
  return { ok: true, alarms };
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && new Set(left).size === new Set(right).size
    && left.every((value) => new Set(right).has(value));
}

/** source 锚在基线里的落地核验（纯事实裁决，不 IO）：
 *  ① package.json 走**结构化 manifest 解析**——锚是 `scripts.<键>` 时按整键查，
 *    含冒号的单键脚本（`scripts.test:run` → 键 `test:run`）必须命中；
 *  ② 结构化命中后仍要**与命令对账**：命令里必须出现该脚本键（或该依赖名），
 *    否则「锚指向 A、命令跑 B」会被误放行；
 *  ③ 非 manifest 文件或结构化不可得时回落**文本包含**（命令串或锚字面串）。
 *  放行条件与 preflight / 执行层 source 锚同口径，避免三层锚语义分叉。 */
function sourceAnchorResolves(
  facts: TddGateFacts,
  path: string,
  anchor: string,
  command: string,
): { ok: boolean; reason: string } {
  const manifest = path === 'package.json' ? parseManifest(facts.baselineFileContent?.(path) ?? null) : null;
  if (manifest) {
    const hit = manifestAnchorHit(manifest, anchor);
    if (hit) {
      const tokens = command.split(/\s+/).filter(Boolean);
      const invoked = hit.section === 'scripts'
        ? tokens.includes(hit.key)
        : tokens.some((token) => token === hit.key || token === hit.key.split('/').at(-1));
      if (!invoked) {
        return {
          ok: false,
          reason: `source 锚 ${anchor} 指向 ${hit.section} 的 "${hit.key}"，但冻结命令 "${command}" 没有调用它`,
        };
      }
      return { ok: true, reason: '' };
    }
    // A parseable package.json is authoritative. Falling back to a text hit
    // here would let a nonexistent anchor pass merely because the same command
    // appears elsewhere in the manifest.
    return { ok: false, reason: `source 锚 ${anchor} 未在 package.json 中结构化命中（含冒号的脚本键按整键匹配）` };
  }
  if (!facts.baselineFileContains(path, command) && !facts.baselineFileContains(path, anchor)) {
    return {
      ok: false,
      reason: `source 不可证实命令出处：基线 ${path} 不含命令 "${command}" 或锚 "${anchor}"`,
    };
  }
  return { ok: true, reason: '' };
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
