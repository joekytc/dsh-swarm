// src/domain/verification.ts
/** 验证声明合同（P0-6 / 设计 §4.5）：声明优先于探测，插件不识别语言/runner。
 * 纯类型与校验（零 IO、零 spawn）；基线事实由 services 采集后注入。 */
import { parseArgvCommand } from './tdd-command.js';

export type VerificationMode = 'command' | 'manual';

export interface VerificationDeclarationV1 {
  version: 1;
  mode: VerificationMode;
  command?: string;
  source?: string;
  testFiles?: string[];
  manual?: string[];
  reason?: string;
  baselineRef?: string;
  baselineSha?: string;
}

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'version', 'mode', 'command', 'source', 'testFiles', 'manual', 'reason', 'baselineRef', 'baselineSha',
]);

/** 安全相对路径：非绝对、无 `..` 段、不以 `-` 开头、字符白名单。 */
function isSafeRelativePath(p: string): boolean {
  if (!p || p.startsWith('/') || p.startsWith('-') || /^[A-Za-z]:/.test(p)) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(p)) return false;
  return !p.split('/').some((segment) => segment === '..');
}

/** `<基线相对路径>#<锚>`：路径安全 + 锚非空。 */
export function splitVerificationSource(source: string): { path: string; anchor: string } | null {
  const idx = source.lastIndexOf('#');
  if (idx <= 0 || idx === source.length - 1) return null;
  const path = source.slice(0, idx);
  const anchor = source.slice(idx + 1).trim();
  if (!isSafeRelativePath(path) || !anchor) return null;
  return { path, anchor };
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function stringList(v: unknown, label: string, errors: string[]): string[] | undefined {
  if (!Array.isArray(v) || v.length === 0) {
    errors.push(`${label} must be a non-empty string array`);
    return undefined;
  }
  const out: string[] = [];
  v.forEach((item, i) => {
    if (!nonEmptyString(item)) {
      errors.push(`${label}[${i}] must be a non-empty string`);
      return;
    }
    out.push(item.trim());
  });
  return out.length === v.length ? out : undefined;
}

/** 声明校验：两态 XOR、未知字段拒绝。返回值可直接落 SpecCard.verification。 */
export function validateVerificationDeclaration(v: unknown):
  | { ok: true; value: VerificationDeclarationV1 }
  | { ok: false; errors: string[] } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, errors: ['verification must be an object'] };
  const raw = v as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`unknown field '${key}' (allowed: ${[...ALLOWED_KEYS].join(', ')})`);
  }
  if (raw['version'] !== 1) errors.push(`version must be 1 (got: ${JSON.stringify(raw['version'])})`);
  const mode = raw['mode'];
  if (mode !== 'command' && mode !== 'manual') errors.push(`mode must be 'command' or 'manual' (got: ${JSON.stringify(mode)})`);

  for (const key of ['baselineRef', 'baselineSha'] as const) {
    if (raw[key] !== undefined && !nonEmptyString(raw[key])) errors.push(`${key} must be a non-empty string when present`);
  }

  const value: VerificationDeclarationV1 = { version: 1, mode: mode === 'manual' ? 'manual' : 'command' };
  if (nonEmptyString(raw['baselineRef'])) value.baselineRef = raw['baselineRef'].trim();
  if (nonEmptyString(raw['baselineSha'])) value.baselineSha = raw['baselineSha'].trim();

  if (mode === 'command') {
    for (const key of ['manual', 'reason'] as const) {
      if (raw[key] !== undefined) errors.push(`command mode forbids '${key}' (two-state XOR)`);
    }
    const command = raw['command'];
    if (!nonEmptyString(command)) errors.push('command mode requires non-empty command');
    else {
      const parsed = parseArgvCommand(command);
      if (!parsed.ok) errors.push(`command must be a single argv command: ${parsed.reason}`);
      else value.command = command.trim();
    }
    const source = raw['source'];
    if (!nonEmptyString(source)) errors.push("command mode requires source '<path>#<anchor>'");
    else if (!splitVerificationSource(source.trim())) errors.push(`source must be '<safe relative path>#<anchor>' (got: ${JSON.stringify(source)})`);
    else value.source = source.trim();
    if (raw['testFiles'] !== undefined) {
      const files = stringList(raw['testFiles'], 'testFiles', errors);
      if (files) {
        const bad = files.filter((f) => !isSafeRelativePath(f));
        if (bad.length) errors.push(`testFiles must be safe relative paths (got: ${JSON.stringify(bad)})`);
        else value.testFiles = files;
      }
    }
  } else if (mode === 'manual') {
    for (const key of ['command', 'source', 'testFiles'] as const) {
      if (raw[key] !== undefined) errors.push(`manual mode forbids '${key}' (two-state XOR)`);
    }
    if (!nonEmptyString(raw['reason'])) errors.push('manual mode requires non-empty reason');
    else value.reason = raw['reason'].trim();
    const manual = stringList(raw['manual'], 'manual', errors);
    if (manual) value.manual = manual;
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** D 紧凑块：逐字执行声明 + 两条固定约束（唯一可执行口径）。 */
export function formatVerificationCompact(v: VerificationDeclarationV1): string {
  const head = v.mode === 'command'
    ? `mode=command command="${v.command ?? ''}" source=${v.source ?? ''} test_files=${v.testFiles?.join(',') || '(none)'}`
    : `mode=manual reason=${v.reason ?? ''} manual=${v.manual?.join(' | ') ?? ''}`;
  return [
    '## Verification declaration (must execute verbatim)',
    head,
    '- 只能执行本声明的命令；不可执行时 kanban_block(reason=verification-unavailable)。',
    '- 禁止新增依赖/scripts/测试配置/构建文件；仅允许在既有 runner 下新增用例文件。',
  ].join('\n');
}

/** P / PT / DT / V：完整声明（人工批准原文）。 */
export function formatVerificationFull(v: VerificationDeclarationV1): string {
  const lines = ['## Verification declaration（人工批准，逐字执行）', `- mode=${v.mode}`];
  if (v.mode === 'command') {
    lines.push(`- command=${v.command ?? ''}`, `- source=${v.source ?? ''}`);
    if (v.testFiles?.length) lines.push(`- test_files=${v.testFiles.join(', ')}`);
  } else {
    lines.push(`- reason=${v.reason ?? ''}`, `- manual=${(v.manual ?? []).join('; ')}`);
  }
  const baseline = v.baselineRef && v.baselineSha ? `${v.baselineRef}@${v.baselineSha}` : v.baselineSha ?? '';
  if (baseline) lines.push(`- baseline=${baseline}`);
  return lines.join('\n');
}

/** W3：只投影 mode + 核对项摘要（W3 只记录，不执行）。 */
export function formatVerificationSummary(v: VerificationDeclarationV1): string {
  const lines = ['## Verification declaration', `- mode=${v.mode}`];
  if (v.mode === 'manual') lines.push(`- manual: ${(v.manual ?? []).join('; ')}`);
  else lines.push(`- command: ${v.command ?? ''}`);
  return lines.join('\n');
}
