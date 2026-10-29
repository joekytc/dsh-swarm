// src/services/tdd-bootstrap.ts
/** TddPlan bootstrap 执行器：只写计划声明的文件、只跑计划内的本地安装与 probe；任一步失败回滚。
 *  进程执行由注入的 exec 提供（生产走 {@link nodeBootstrapDeps}），本模块不做框架选择。 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TddPlanPayload } from '../domain/tdd-plan.js';

export interface BootstrapDeps {
  exec(argv: string[], opts: { cwd: string; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;
  removeFile(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface BootstrapResult {
  ok: boolean;
  mode: 'verified' | 'fallback' | 'noop';
  files: string[];
  deps: string[];
  installCommand?: string[];
  probeCommand?: string[];
  error?: string;
  rolledBack: boolean;
}

export interface TddBootstrap {
  run(plan: TddPlanPayload, repoDir: string, meta?: { stack?: string }): Promise<BootstrapResult>;
}

export interface TddBootstrapOptions {
  /** Optional known-stack hint. It never blocks an approved plan from execution. */
  verifiedStacks?: readonly string[];
  enabled?: boolean;
  timeoutMs?: number;
}

const DEFAULT_VERIFIED_STACKS: readonly string[] = ['vite-vue', 'vite-react'];
const DEFAULT_TIMEOUT_MS = 600_000;
const MANIFEST = 'package.json';
const LOCK_FILES: readonly string[] = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
/** 防御性拒绝：argv 本该不经 shell，出现控制字符一律视为计划可疑。 */
const SHELL_META_RE = /[;&|<>$`\\'"\n\r()[\]{}!]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** 安装命令里非依赖名的固定词。 */
const INSTALL_SKIP: ReadonlySet<string> = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'install', 'i', 'add', 'ci', '--save', '--save-dev', '--save-prod',
  '--save-optional', '--save-peer', '--save-exact', '-D', '-E',
]);

interface CheckedPlan {
  files: TddPlanPayload['writeFiles'];
  deps: string[];
  install: string[];
  probe: string[];
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function isSafePath(p: string): boolean {
  if (!p || p.startsWith('/') || p.startsWith('-') || /^[A-Za-z]:/.test(p)) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(p)) return false;
  return !p.split('/').some((segment) => segment === '..' || segment === '');
}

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

function checkArgv(argv: unknown, label: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(argv) || argv.length === 0) return { ok: false, error: `${label} must be a non-empty argv array` };
  const out: string[] = [];
  for (const [i, token] of argv.entries()) {
    if (typeof token !== 'string' || !token.trim()) return { ok: false, error: `${label}[${i}] must be a non-empty string` };
    if (SHELL_META_RE.test(token)) return { ok: false, error: `${label}[${i}] contains shell metacharacters (got: ${JSON.stringify(token)})` };
    out.push(token.trim());
  }
  return { ok: true, value: out };
}

/** 执行前校验：路径、内容与 hash、argv、依赖集合（超集在此被挡）。 */
function checkPlan(plan: TddPlanPayload): { ok: true; value: CheckedPlan } | { ok: false; error: string } {
  if (!Array.isArray(plan.writeFiles)) return { ok: false, error: 'plan.writeFiles must be an array' };
  const seen = new Set<string>();
  for (const [i, file] of plan.writeFiles.entries()) {
    if (!file || typeof file.path !== 'string' || !isSafePath(file.path)) {
      return { ok: false, error: `plan.writeFiles[${i}].path must be a safe relative path (got: ${JSON.stringify(file?.path)})` };
    }
    if (typeof file.content !== 'string' || !file.content.length) {
      return { ok: false, error: `plan.writeFiles[${i}].content must be a non-empty string` };
    }
    if (typeof file.sha256 !== 'string' || !SHA256_RE.test(file.sha256) || file.sha256 !== sha256(file.content)) {
      return { ok: false, error: `plan.writeFiles[${i}].sha256 does not match content` };
    }
    if (seen.has(file.path)) return { ok: false, error: `plan.writeFiles has duplicate path: ${file.path}` };
    seen.add(file.path);
  }

  const install = checkArgv(plan.installCommand, 'plan.installCommand');
  if (!install.ok) return install;
  for (const token of install.value) {
    if (token === 'sudo' || token === '-g' || token === '--global' || token.startsWith('--global=')) {
      return { ok: false, error: `plan.installCommand must be project-local argv (forbidden token: ${token})` };
    }
  }
  const probe = checkArgv(plan.probeCommand, 'plan.probeCommand');
  if (!probe.ok) return probe;

  const declared = Object.keys(plan.devDependencies ?? {}).map((name) => name.trim()).filter(Boolean).sort();
  const requested = installDependencyNames(install.value);
  const planned = new Set(declared);
  const extra = requested.filter((name) => !planned.has(name));
  if (extra.length > 0) {
    return { ok: false, error: `plan.installCommand installs dependencies outside plan.devDependencies: ${extra.join(', ')}` };
  }
  const missing = declared.filter((name) => !requested.includes(name));
  if (missing.length > 0) {
    return { ok: false, error: `plan.devDependencies not covered by plan.installCommand: ${missing.join(', ')}` };
  }

  return {
    ok: true,
    value: { files: plan.writeFiles, deps: declared, install: install.value, probe: probe.value },
  };
}

export function createTddBootstrap(deps: BootstrapDeps, opts: TddBootstrapOptions = {}): TddBootstrap {
  const enabled = opts.enabled !== false;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const readOrNull = async (path: string): Promise<string | null> => {
    try {
      return await deps.readFile(path);
    } catch {
      return null;
    }
  };
  const existsOrFalse = async (path: string): Promise<boolean> => {
    try {
      return await deps.exists(path);
    } catch {
      return false;
    }
  };

  const alreadyApplied = async (checked: CheckedPlan, repoDir: string): Promise<boolean> => {
    for (const file of checked.files) {
      const current = await readOrNull(join(repoDir, file.path));
      if (current === null || sha256(current) !== file.sha256) return false;
    }
    const manifest = await readOrNull(join(repoDir, MANIFEST));
    if (manifest === null) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest);
    } catch {
      return false;
    }
    if (typeof parsed !== 'object' || parsed === null) return false;
    const record = parsed as Record<string, unknown>;
    const present = new Set<string>();
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const block = record[field];
      if (typeof block === 'object' && block !== null && !Array.isArray(block)) {
        for (const name of Object.keys(block)) present.add(name);
      }
    }
    return checked.deps.every((name) => present.has(name));
  };

  return {
    async run(plan, repoDir, meta) {
      const checked = checkPlan(plan);
      if (!checked.ok) {
        return { ok: false, mode: 'fallback', files: [], deps: [], error: checked.error, rolledBack: false };
      }
      const { files, deps: depNames, install, probe } = checked.value;
      const base = {
        files: files.map((file) => file.path),
        deps: depNames,
        installCommand: install,
        probeCommand: probe,
      };

      if (!enabled) return { ok: true, mode: 'fallback', ...base, rolledBack: false };
      if (!(await existsOrFalse(join(repoDir, MANIFEST)))) {
        return { ok: false, mode: 'verified', ...base, error: `${MANIFEST} not found; local dependency install skipped`, rolledBack: false };
      }
      if (await alreadyApplied(checked.value, repoDir)) {
        return { ok: true, mode: 'noop', ...base, rolledBack: false };
      }

      const snapshot = new Map<string, string | null>();
      for (const name of [MANIFEST, ...LOCK_FILES]) {
        const abs = join(repoDir, name);
        snapshot.set(abs, await readOrNull(abs));
      }
      const plannedSnapshots = new Map<string, string | null>();
      for (const file of files) {
        const abs = join(repoDir, file.path);
        plannedSnapshots.set(file.path, await readOrNull(abs));
      }
      let observedAfterCommand = new Map<string, string | null>();
      const captureAfterCommand = async (): Promise<void> => {
        observedAfterCommand = new Map<string, string | null>();
        for (const [abs] of snapshot) observedAfterCommand.set(abs, await readOrNull(abs));
      };

      const rollback = async (): Promise<'rolled-back' | 'conflict'> => {
        let conflict = false;
        for (const file of files) {
          const abs = join(repoDir, file.path);
          try {
            const current = await readOrNull(abs);
            if (current !== file.content) {
              conflict = true;
              continue;
            }
            const original = plannedSnapshots.get(file.path) ?? null;
            if (original === null) await deps.removeFile(abs);
            else await deps.writeFile(abs, original);
          } catch { conflict = true; }
        }
        for (const [abs, content] of snapshot) {
          try {
            const current = await readOrNull(abs);
            const produced = observedAfterCommand.get(abs);
            if (current !== produced) {
              conflict = true;
              continue;
            }
            if (current === content) continue;
            if (content === null) await deps.removeFile(abs);
            else await deps.writeFile(abs, content);
          } catch { conflict = true; }
        }
        return conflict ? 'conflict' : 'rolled-back';
      };

      const failure = (error: string, rollbackState: 'rolled-back' | 'conflict'): BootstrapResult => ({
        ok: false,
        mode: 'verified',
        ...base,
        error: rollbackState === 'conflict'
          ? `rollback-conflict: concurrent changes were preserved; ${error}`
          : error,
        rolledBack: rollbackState === 'rolled-back',
      });

      try {
        for (const file of files) {
          await deps.writeFile(join(repoDir, file.path), file.content);
        }
        const installReply = await deps.exec(install, { cwd: repoDir, timeoutMs });
        if (installReply.code !== 0) {
          await captureAfterCommand();
          const rollbackState = await rollback();
          return failure(`installCommand failed (exit ${installReply.code})${detail(installReply)}`, rollbackState);
        }
        const probeReply = await deps.exec(probe, { cwd: repoDir, timeoutMs });
        if (probeReply.code !== 0) {
          await captureAfterCommand();
          const rollbackState = await rollback();
          return failure(`probeCommand failed (exit ${probeReply.code})${detail(probeReply)}`, rollbackState);
        }
      } catch (err) {
        await captureAfterCommand();
        const rollbackState = await rollback();
        return failure(`bootstrap step threw: ${errText(err)}`, rollbackState);
      }

      return { ok: true, mode: 'verified', ...base, rolledBack: false };
    },
  };
}

/** 错误摘要：取 stderr 优先的尾部，便于人工判断（不整段回传）。 */
function detail(reply: { stdout: string; stderr: string }): string {
  const text = (reply.stderr || reply.stdout || '').trim();
  if (!text) return '';
  const tail = text.length > 500 ? text.slice(text.length - 500) : text;
  return `: ${tail}`;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : String(err);
}

/** 生产装配：execFile 直连（参数数组，不经 shell）；文件操作走 fs。 */
export function nodeBootstrapDeps(): BootstrapDeps {
  return {
    exec: (argv, opts) => new Promise((resolve) => {
      const [bin, ...args] = argv;
      execFile(
        bin ?? '',
        args,
        { cwd: opts.cwd, timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const raw = err === null ? 0 : (err as { code?: unknown }).code;
          resolve({
            code: typeof raw === 'number' ? raw : 1,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
          });
        },
      );
    }),
    readFile: async (path) => {
      try {
        return await readFile(path, 'utf8');
      } catch {
        return null;
      }
    },
    writeFile: async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, 'utf8');
    },
    removeFile: async (path) => {
      await rm(path, { force: true });
    },
    exists: async (path) => {
      try {
        await stat(path);
        return true;
      } catch {
        return false;
      }
    },
  };
}
