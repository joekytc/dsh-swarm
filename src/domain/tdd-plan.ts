// src/domain/tdd-plan.ts
/** TDD 计划合同：澄清阶段冻结，闸与角色只对账、不猜语言/runner。
 * 已有 runner 优先；无 runner 时按 bootstrap 计划创建 source；环境确实不可用才申报 unavailable。 */
import { createHash } from 'node:crypto';
import { parseArgvCommand } from './tdd-command.js';
export { tddPlanSha256 } from './tdd-plan-fingerprint.js';

export type TddMode = 'tdd' | 'unavailable';

export interface ExistingRunner {
  runner: string;
  command: string[];
  source: string;
  testPattern: string[];
  evidence: string[];
}

export type TddTestScope =
  | { kind: 'explicit-files'; files: string[] }
  | { kind: 'explicit-patterns'; patterns: string[] }
  | { kind: 'runner-default'; patterns: string[] };

export interface TddPlanPayload {
  runner: string;
  command: string[];
  source: string;
  devDependencies: Record<string, string>;
  writeFiles: Array<{ path: string; content: string; sha256: string }>;
  testFiles: string[];
  /** 新增业务源码路径；bootstrap 不写入这些文件，闸只允许本清单声明的新文件。 */
  implementationFiles?: string[];
  testSkeleton: string;
  installCommand: string[];
  probeCommand: string[];
}

export interface TddPlanV1 {
  version: 1;
  mode: TddMode;
  existingRunner?: ExistingRunner;
  plan?: TddPlanPayload;
  docsOnly?: boolean;
  unavailable?: { reason: string; evidence: string[] };
}

const TOP_KEYS: ReadonlySet<string> = new Set(['version', 'mode', 'existingRunner', 'plan', 'docsOnly', 'unavailable']);
const RUNNER_KEYS: ReadonlySet<string> = new Set(['runner', 'command', 'source', 'testPattern', 'evidence']);
const PLAN_KEYS: ReadonlySet<string> = new Set([
  'runner', 'command', 'source', 'devDependencies', 'writeFiles', 'testFiles', 'implementationFiles', 'testSkeleton', 'installCommand', 'probeCommand',
]);
const WRITE_FILE_KEYS: ReadonlySet<string> = new Set(['path', 'content', 'sha256']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const PLACEHOLDER_RE = /^\{[A-Za-z0-9_.-]+\}$/;
const INSTALL_SKIP: ReadonlySet<string> = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'install', 'i', 'add', 'ci', '--save', '--save-dev', '--save-prod',
  '--save-optional', '--save-peer', '--save-exact', '-D', '-E',
]);

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '{') {
      const closing = pattern.indexOf('}', i + 1);
      const alternatives = closing < 0 ? [] : pattern.slice(i + 1, closing).split(',');
      if (alternatives.length > 1 && alternatives.every(alternative => /^[A-Za-z0-9_.-]+$/.test(alternative))) {
        out += '(?:' + alternatives.map(alternative => alternative.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|') + ')';
        i = closing;
      } else out += '\\{';
    } else if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { out += '(?:[^/]+/)*'; i += 2; }
        else { out += '.*'; i += 1; }
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += /[\\^$.*+?()[\]{}|]/.test(ch) ? '\\' + ch : ch;
  }
  return new RegExp(out + '$');
}

export function matchesTddTestPattern(path: string, patterns: readonly string[]): boolean {
  if (path.split('/').some(segment => segment === '..')) return false;
  return patterns.some((pattern) => globToRegExp(pattern).test(path));
}

/** The frozen argv is the source of truth for the test scope. */
export function deriveTddTestScope(runner: ExistingRunner): TddTestScope {
  const files: string[] = [];
  const patterns: string[] = [];
  for (const token of runner.command.slice(1)) {
    if (runner.testPattern.includes(token)) {
      patterns.push(token);
      continue;
    }
    if (!token.startsWith('-') && matchesTddTestPattern(token, runner.testPattern)) files.push(token);
  }
  if (files.length > 0) return { kind: 'explicit-files', files: [...new Set(files)] };
  if (patterns.length > 0) return { kind: 'explicit-patterns', patterns: [...new Set(patterns)] };
  return { kind: 'runner-default', patterns: runner.testPattern };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** 安全相对路径：非绝对、无 `..` 段、不以 `-` 开头、字符白名单。 */
function isSafeRelativePath(p: string): boolean {
  if (!p || p.startsWith('/') || p.startsWith('-') || /^[A-Za-z]:/.test(p)) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(p)) return false;
  return !p.split('/').some((segment) => segment === '..');
}

/** 测试匹配模式：允许 glob 字符，其余同安全相对路径。 */
function isSafePattern(p: string): boolean {
  if (!p || p.startsWith('/') || p.startsWith('-') || /^[A-Za-z]:/.test(p)) return false;
  if (!/^[A-Za-z0-9._/*?[\]{},-]+$/.test(p)) return false;
  return !p.split('/').some(segment => segment === '..'
    || (/^\{[^{}]*\}$/.test(segment) && segment.slice(1, -1).split(',').includes('..')));
}

/** `<安全相对路径>#<锚>`。 */
export function splitTddSource(source: string): { path: string; anchor: string } | null {
  const idx = source.lastIndexOf('#');
  if (idx <= 0 || idx === source.length - 1) return null;
  const path = source.slice(0, idx);
  const anchor = source.slice(idx + 1).trim();
  if (!isSafeRelativePath(path) || !anchor) return null;
  return { path, anchor };
}

function checkUnknown(raw: Record<string, unknown>, allowed: ReadonlySet<string>, label: string, errors: string[]): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) errors.push(`unknown field '${key}' in ${label} (allowed: ${[...allowed].join(', ')})`);
  }
}

/** argv 数组：元素非空、无换行；非占位符部分复用命令语法的 shell 构造拒绝。 */
function checkArgv(v: unknown, label: string, errors: string[]): string[] | undefined {
  if (!Array.isArray(v) || v.length === 0) {
    errors.push(`${label} must be a non-empty argv array`);
    return undefined;
  }
  const out: string[] = [];
  let bad = false;
  v.forEach((item, i) => {
    if (!nonEmptyString(item) || /[\n\r]/.test(item)) {
      errors.push(`${label}[${i}] must be a non-empty single-line string`);
      bad = true;
      return;
    }
    out.push(item.trim());
  });
  if (bad) return undefined;
  const literal = out.filter((token) => !PLACEHOLDER_RE.test(token)).join(' ');
  if (literal) {
    const parsed = parseArgvCommand(literal);
    if (!parsed.ok) {
      errors.push(`${label} must be a single argv command: ${parsed.reason}`);
      return undefined;
    }
  }
  return out;
}

function checkStringList(v: unknown, label: string, errors: string[]): string[] | undefined {
  if (!Array.isArray(v) || v.length === 0) {
    errors.push(`${label} must be a non-empty string array`);
    return undefined;
  }
  const out: string[] = [];
  let bad = false;
  v.forEach((item, i) => {
    if (!nonEmptyString(item)) {
      errors.push(`${label}[${i}] must be a non-empty string`);
      bad = true;
      return;
    }
    out.push(item.trim());
  });
  return bad ? undefined : out;
}

function checkSafePaths(v: unknown, label: string, errors: string[], pattern: boolean): string[] | undefined {
  const list = checkStringList(v, label, errors);
  if (!list) return undefined;
  const check = pattern ? isSafePattern : isSafeRelativePath;
  const bad = list.filter((item) => !check(item));
  if (bad.length > 0) {
    errors.push(`${label} must be ${pattern ? 'safe relative glob patterns' : 'safe relative paths'} (got: ${JSON.stringify(bad)})`);
    return undefined;
  }
  return list;
}

function checkDevDependencies(v: unknown, errors: string[]): Record<string, string> | undefined {
  if (!isPlainObject(v)) {
    errors.push('plan.devDependencies must be an object');
    return undefined;
  }
  const out: Record<string, string> = {};
  let bad = false;
  for (const [name, version] of Object.entries(v)) {
    if (!name.trim() || !nonEmptyString(version)) {
      errors.push(`plan.devDependencies['${name}'] must have a non-empty version string`);
      bad = true;
      continue;
    }
    out[name] = version.trim();
  }
  return bad ? undefined : out;
}

/** `pkg@version` / `@scope/pkg@version` → 包名。 */
function packageNameOf(spec: string): string {
  const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@');
  return at === -1 ? spec : spec.slice(0, at);
}

function installDependencyNames(argv: string[]): string[] {
  return argv
    .slice(1)
    .filter((token) => !token.startsWith('-') && !INSTALL_SKIP.has(token))
    .map(packageNameOf)
    .sort();
}

function hashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function checkWriteFiles(v: unknown, errors: string[]): TddPlanPayload['writeFiles'] | undefined {
  if (!Array.isArray(v)) {
    errors.push('plan.writeFiles must be an array');
    return undefined;
  }
  const out: TddPlanPayload['writeFiles'] = [];
  let bad = false;
  v.forEach((raw, i) => {
    const label = `plan.writeFiles[${i}]`;
    if (!isPlainObject(raw)) {
      errors.push(`${label} must be an object`);
      bad = true;
      return;
    }
    checkUnknown(raw, WRITE_FILE_KEYS, label, errors);
    const path = raw['path'];
    const content = raw['content'];
    const sha256 = raw['sha256'];
    if (!nonEmptyString(path) || !isSafeRelativePath(path)) {
      errors.push(`${label}.path must be a safe relative path`);
      bad = true;
    }
    if (!nonEmptyString(content)) {
      errors.push(`${label}.content must be a non-empty string`);
      bad = true;
    }
    if (!nonEmptyString(sha256) || !SHA256_RE.test(sha256)) {
      errors.push(`${label}.sha256 must be 64 lowercase hex characters`);
      bad = true;
    } else if (nonEmptyString(content) && sha256 !== hashOf(content)) {
      errors.push(`${label}.sha256 does not match the actual sha256 of content`);
      bad = true;
    }
    if (!bad) out.push({ path: (path as string).trim(), content: content as string, sha256: sha256 as string });
  });
  return bad ? undefined : out;
}

function checkExistingRunner(v: unknown, errors: string[]): ExistingRunner | undefined {
  if (!isPlainObject(v)) {
    errors.push('existingRunner must be an object');
    return undefined;
  }
  checkUnknown(v, RUNNER_KEYS, 'existingRunner', errors);
  const runner = nonEmptyString(v['runner']) ? v['runner'].trim() : '';
  if (!runner) errors.push('existingRunner.runner must be a non-empty string');
  const command = checkArgv(v['command'], 'existingRunner.command', errors);
  const source = nonEmptyString(v['source']) ? v['source'].trim() : '';
  if (!source) errors.push("existingRunner.source must be '<safe relative path>#<anchor>'");
  else if (!splitTddSource(source)) errors.push(`existingRunner.source must be '<safe relative path>#<anchor>' (got: ${JSON.stringify(source)})`);
  const testPattern = checkSafePaths(v['testPattern'], 'existingRunner.testPattern', errors, true);
  const evidence = checkStringList(v['evidence'], 'existingRunner.evidence', errors);
  if (!runner || !command || !source || !testPattern || !evidence) return undefined;
  return { runner, command, source, testPattern, evidence };
}

function checkPlanPayload(v: unknown, errors: string[]): TddPlanPayload | undefined {
  if (!isPlainObject(v)) {
    errors.push('plan must be an object');
    return undefined;
  }
  checkUnknown(v, PLAN_KEYS, 'plan', errors);
  const before = errors.length;
  const runner = nonEmptyString(v['runner']) ? v['runner'].trim() : '';
  if (!runner) errors.push('plan.runner must be a non-empty string');
  const command = checkArgv(v['command'], 'plan.command', errors);
  const source = nonEmptyString(v['source']) ? v['source'].trim() : '';
  const split = source ? splitTddSource(source) : null;
  if (!source) errors.push("plan.source must be '<safe relative path>#<anchor>'");
  else if (!split) errors.push(`plan.source must be '<safe relative path>#<anchor>' (got: ${JSON.stringify(source)})`);
  const devDependencies = checkDevDependencies(v['devDependencies'], errors);
  const writeFiles = checkWriteFiles(v['writeFiles'], errors);
  const testFiles = checkSafePaths(v['testFiles'], 'plan.testFiles', errors, false);
  const implementationFiles = v['implementationFiles'] === undefined
    ? undefined
    : Array.isArray(v['implementationFiles']) && v['implementationFiles'].length === 0
      ? []
      : checkSafePaths(v['implementationFiles'], 'plan.implementationFiles', errors, false);
  const testSkeleton = nonEmptyString(v['testSkeleton']) && isSafeRelativePath(v['testSkeleton'].trim())
    ? v['testSkeleton'].trim()
    : '';
  if (!testSkeleton) errors.push('plan.testSkeleton must be a safe relative path');
  const installCommand = checkArgv(v['installCommand'], 'plan.installCommand', errors);
  if (installCommand) {
    for (const token of installCommand) {
      if (token === 'sudo' || token === '-g' || token === '--global' || token.startsWith('--global=')) {
        errors.push(`plan.installCommand must be project-local argv (forbidden token: ${token})`);
      }
    }
  }
  const probeCommand = checkArgv(v['probeCommand'], 'plan.probeCommand', errors);
  if (!runner || !command || !split || !devDependencies || !writeFiles || !testFiles || !testSkeleton || !installCommand || !probeCommand) {
    return undefined;
  }
  if (v['implementationFiles'] !== undefined && !implementationFiles) return undefined;
  if (implementationFiles) {
    const setupAndTestFiles = new Set([...writeFiles.map((file) => file.path), ...testFiles]);
    const seenImplementationFiles = new Set<string>();
    for (const path of implementationFiles) {
      if (seenImplementationFiles.has(path)) errors.push(`plan.implementationFiles has duplicate path: ${path}`);
      if (setupAndTestFiles.has(path)) errors.push(`plan.implementationFiles overlaps bootstrap/test path: ${path}`);
      seenImplementationFiles.add(path);
    }
  }
  if (installCommand) {
    const declared = installDependencyNames(installCommand);
    const expected = Object.keys(devDependencies).sort();
    if (declared.join(',') !== expected.join(',')) {
      errors.push(`plan.installCommand dependencies must match plan.devDependencies keys (install: [${declared.join(', ')}], devDependencies: [${expected.join(', ')}])`);
    }
  }
  const sourceInWriteFiles = writeFiles.some((file) => file.path === split.path);
  const devKey = split.path === 'package.json' && split.anchor.startsWith('devDependencies.')
    ? split.anchor.slice('devDependencies.'.length)
    : '';
  const sourceInDeps = (devKey !== '' && Object.prototype.hasOwnProperty.call(devDependencies, devKey))
    || Object.prototype.hasOwnProperty.call(devDependencies, split.path);
  if (!sourceInWriteFiles && !sourceInDeps) {
    errors.push(`plan.source must belong to plan.writeFiles or plan.devDependencies (got: ${source})`);
  }
  if (errors.length > before) return undefined;
  return {
    runner, command, source, devDependencies, writeFiles, testFiles,
    ...(implementationFiles ? { implementationFiles } : {}),
    testSkeleton, installCommand, probeCommand,
  };
}

/** 计划校验：三态、未知字段拒绝、source/hash/argv/依赖一致性。返回值可直接落 SpecCard.tddPlan。 */
export function validateTddPlan(v: unknown):
  | { ok: true; value: TddPlanV1 }
  | { ok: false; errors: string[] } {
  if (!isPlainObject(v)) return { ok: false, errors: ['tddPlan must be an object'] };
  const errors: string[] = [];
  checkUnknown(v, TOP_KEYS, 'tddPlan', errors);
  if (v['version'] !== 1) errors.push(`version must be 1 (got: ${JSON.stringify(v['version'])})`);
  const mode = v['mode'];
  if (mode !== 'tdd' && mode !== 'unavailable') errors.push(`mode must be 'tdd' or 'unavailable' (got: ${JSON.stringify(mode)})`);

  const hasRunner = v['existingRunner'] !== undefined;
  const hasPlan = v['plan'] !== undefined;
  const existingRunner = hasRunner ? checkExistingRunner(v['existingRunner'], errors) : undefined;
  const plan = hasPlan ? checkPlanPayload(v['plan'], errors) : undefined;
  const docsOnly = v['docsOnly'];
  if (docsOnly !== undefined && typeof docsOnly !== 'boolean') errors.push(`docsOnly must be a boolean when present (got: ${JSON.stringify(docsOnly)})`);

  const value: TddPlanV1 = { version: 1, mode: mode === 'unavailable' ? 'unavailable' : 'tdd' };
  if (existingRunner) value.existingRunner = existingRunner;
  if (plan) value.plan = plan;
  if (typeof docsOnly === 'boolean') value.docsOnly = docsOnly;

  if (value.mode === 'tdd') {
    if (v['unavailable'] !== undefined) errors.push("mode 'tdd' forbids 'unavailable'");
    if (value.docsOnly === true) {
      if (hasRunner || hasPlan) errors.push('docsOnly forbids existingRunner/plan (pure docs/config change)');
    } else if (!hasRunner && !hasPlan) {
      errors.push("mode 'tdd' requires existingRunner or plan (docs/config changes use docsOnly=true)");
    }
  } else {
    if (hasRunner || hasPlan) errors.push("mode 'unavailable' forbids existingRunner/plan");
    if (value.docsOnly === true) errors.push("mode 'unavailable' forbids docsOnly");
    const raw = v['unavailable'];
    if (!isPlainObject(raw)) {
      errors.push("mode 'unavailable' requires unavailable { reason, evidence }");
    } else {
      checkUnknown(raw, new Set(['reason', 'evidence']), 'unavailable', errors);
      const reason = nonEmptyString(raw['reason']) ? raw['reason'].trim() : '';
      if (!reason) errors.push('unavailable.reason must be a non-empty string');
      const evidence = checkStringList(raw['evidence'], 'unavailable.evidence', errors);
      if (reason && evidence) value.unavailable = { reason, evidence };
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** 当前生效的 runner（existingRunner 优先）：闸与投影共用同一优先级。 */
export function activeTddCommand(plan: TddPlanV1): { runner: string; command: string[]; source: string } | null {
  if (plan.existingRunner) return plan.existingRunner;
  if (plan.plan) return plan.plan;
  return null;
}

/** D 紧凑块：冻结测试策略；闸执行 canonical command，计划变更需人工确认。 */
export function formatTddPlanCompact(plan: TddPlanV1): string {
  if (plan.mode === 'unavailable') {
    return [
      '## TddPlan (approved disposition)',
      `mode=unavailable reason=${plan.unavailable?.reason ?? ''} evidence=${(plan.unavailable?.evidence ?? []).join('; ')}`,
      '- 本卡没有可执行测试命令；在 kanban_complete 中如实留证，由 DT 复核，不要因 unavailable 自行 kanban_block。',
    ].join('\n');
  }
  if (plan.docsOnly) {
    return [
      '## TddPlan (approved disposition)',
      'mode=tdd docs_only=true',
      '- 仅允许纯文档/配置变更；kanban_complete 必须声明 tdd.skipped{reason:"docs-only"}。',
      '- 禁止新增代码、依赖、scripts、测试配置或构建文件。',
    ].join('\n');
  }
  const runner = plan.existingRunner;
  const head = runner
    ? `mode=tdd runner=${runner.runner} command="${runner.command.join(' ')}" source=${runner.source} test_pattern=${runner.testPattern.join(',')}`
    : `mode=tdd runner=${plan.plan?.runner ?? ''} command="${(plan.plan?.command ?? []).join(' ')}" source=${plan.plan?.source ?? ''} test_files=${(plan.plan?.testFiles ?? []).join(',')} implementation_files=${(plan.plan?.implementationFiles ?? []).join(',')} bootstrap=writeFiles(${plan.plan?.writeFiles.length ?? 0}) install=${(plan.plan?.installCommand ?? []).join(' ')} probe=${(plan.plan?.probeCommand ?? []).join(' ')}`;
  return [
    '## TddPlan (approved verification goals and scope)',
    head,
    '- 测试目标、验证层次与批准范围保持不变。优先读取 Policy.runnerConstraintKinds：project-recommendation 表示依据当前项目证据的建议方法；user-requirement 表示必须遵守的用户要求；历史策略未标注时按 user-requirement 处理。',
    '- 对 project-recommendation，只有现有项目规范能够证明的 runner 才可作为候选；不得添加依赖、scripts、测试配置或环境影响，也不得超出已批准测试目标、文件范围和选择规则。准确记录实际 runner、来源、命令、测试文件与结果。',
    '- 若当前受控执行工具不能安全运行候选方法，不能用手工自述替代系统执行记录，也不能声称测试通过；保留错误和项目依据，经有限排查仍无法推进时转运行时中断并交接可选处理办法。不要把此情形写成需求 blocked 或申请整份计划二次批准。',
    '- 用户要求的方法仍须遵守；确需改变验收目标、测试层次、范围、依赖或环境影响时，按对应确认边界处理。',
    '- existingRunner 的命令列出具体测试文件时，tdd.test_files 必须完全相同；命令只列模式/runner 默认范围时，tdd.test_files 的每个文件都必须落在批准模式内。',
    '- plan 模式新增业务源码必须在 implementation_files；bootstrap 只写 writeFiles，测试路径按 test_files；计划外依赖/scripts/测试配置/构建文件会被拒绝。',
  ].join('\n');
}

/** P / PT / DT：完整计划（人工批准原文）。 */
export function formatTddPlanFull(plan: TddPlanV1): string {
  const lines = ['## TddPlan（人工批准，范围冻结）', `- mode=${plan.mode}`];
  if (plan.docsOnly) lines.push('- docs_only=true（纯文档/配置变更）');
  if (plan.existingRunner) {
    const r = plan.existingRunner;
    lines.push(`- runner=${r.runner}`, `- command=${r.command.join(' ')}`, `- source=${r.source}`, `- test_pattern=${r.testPattern.join(', ')}`, `- evidence=${r.evidence.join('; ')}`);
  }
  if (plan.plan) {
    const p = plan.plan;
    lines.push(`- runner=${p.runner}`, `- command=${p.command.join(' ')}`, `- source=${p.source}`);
    lines.push(`- test_files=${p.testFiles.join(', ')}`, `- test_skeleton=${p.testSkeleton}`);
    lines.push(`- implementation_files=${(p.implementationFiles ?? []).join(', ') || '(none)'}`);
    lines.push(`- dev_dependencies=${Object.entries(p.devDependencies).map(([k, v]) => `${k}@${v}`).join(', ') || '(none)'}`);
    lines.push(`- bootstrap_files=${p.writeFiles.map((f) => f.path).join(', ') || '(none)'}`);
    lines.push(`- install=${p.installCommand.join(' ')}`, `- probe=${p.probeCommand.join(' ')}`);
  }
  if (plan.unavailable) {
    lines.push(`- reason=${plan.unavailable.reason}`, `- evidence=${plan.unavailable.evidence.join('; ')}`);
  }
  if (plan.mode === 'unavailable') {
    lines.push('- 澄清阶段未确认 runner 不代表可以跳过检查：D 应先核对当前项目规范与受控执行能力；若仍找不到安全、范围匹配的方法，记录尝试、证据和选项，经有限排查后作为运行时中断交接。unavailable 本身不证明需求 blocked，也不证明验证通过。');
  } else if (!plan.docsOnly) {
    lines.push('- 执行契约：以批准目标、验证层次与范围为准；实际 runner 约束按当前 Policy.runnerConstraintKinds 区分。project-recommendation 仍须由受控执行器支持并留存实跑记录，user-requirement 及未标注历史约束保持原样。',
      '- bootstrap 计划中新增的依赖、文件、scripts、测试配置和启动影响仍受原批准限制；方法调整不授权这些额外变更。');
  }
  return lines.join('\n');
}

/** W3：runner + D handoff 自报 RED/GREEN 摘要（只作声明留痕，不是系统闸的实跑证明）。 */
export function formatTddPlanSummary(plan: TddPlanV1, runtime?: unknown): string {
  const active = activeTddCommand(plan);
  const lines = ['## TddPlan'];
  if (active) lines.push(`- runner=${active.runner}`);
  else if (plan.docsOnly) lines.push('- mode=tdd docs_only=true');
  else lines.push(`- mode=unavailable reason=${plan.unavailable?.reason ?? ''}`);
  for (const phase of ['red', 'green'] as const) {
    const raw = typeof runtime === 'object' && runtime !== null
      ? (runtime as Record<string, unknown>)[phase]
      : undefined;
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const facts = [
      typeof record['exit'] === 'number' ? `exit=${record['exit']}` : '',
      typeof record['commit'] === 'string' && record['commit'] ? `commit=${record['commit']}` : '',
    ].filter(Boolean);
    if (facts.length) lines.push(`- D-reported ${phase}: ${facts.join(' ')}`);
  }
  return lines.join('\n');
}

/** Human UI approval bound to the normalized candidate and the current card revision. */
export interface TddPlanAmendmentApproval {
  source: 'userQuestions';
  chainId: string;
  specCardId: string;
  revision: number;
  planSha256: string;
}
