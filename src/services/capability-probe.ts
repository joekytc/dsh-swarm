// src/services/capability-probe.ts
/** 建链 preflight 探测：只读环境事实，不安装、不联网（execFile 可注入，测试不真 spawn）。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import type { CapabilityInput, CapabilityProbe } from '../domain/capability.js';
import { listInstalledSkills } from '../roles/skill-installer.js';
import { PRESET_IDS } from '../roles/preset-installer.js';
import { MCP_SERVERS } from '../domain/capability.js';
import { OCR_PACKAGE, OCR_PACKAGE_VERSION, probeOcr } from './ocr-cli.js';

export interface CapabilityProbeDeps {
  execFileFn?: typeof execFile;
  exists?: (path: string) => boolean;
  installedSkills?: () => string[];
  registeredPresets?: () => string[];
  mcpServers?: (repo: string) => string[] | Promise<string[]>;
  ocrCliPresent?: (repo: string) => boolean | Promise<boolean>;
  requiredPresets?: string[];
  hardMcpDependencies?: string[];
  ocrPackage?: { packageName: string; version: string } | null;
  versionTimeoutMs?: number;
}

export interface RuntimeCapabilityFacts {
  mcpServers: string[];
  registeredPresets: string[];
  failedPresets: string[];
}

export interface StartupCapabilityTable extends RuntimeCapabilityFacts {
  openspecCli: { present: boolean; version?: string };
  ocrCli: { installed: boolean; version: string };
}

const firstLine = (text: string): string => (text.split('\n')[0] ?? '').trim();

function probeCli(bin: string, deps: CapabilityProbeDeps): Promise<{ present: boolean; version?: string }> {
  const exec = deps.execFileFn ?? execFile;
  return new Promise((resolve) => {
    try {
      exec(bin, ['--version'], { timeout: deps.versionTimeoutMs ?? 5_000 }, (err, stdout) => {
        if (err) { resolve({ present: false }); return; }
        const version = firstLine(String(stdout));
        resolve(version ? { present: true, version } : { present: true });
      });
    } catch {
      resolve({ present: false });
    }
  });
}

export function createCapabilityProbe(deps: CapabilityProbeDeps = {}): CapabilityProbe {
  const exists = deps.exists ?? existsSync;
  const listSkills = deps.installedSkills ?? (() => listInstalledSkills());
  const listPresets = deps.registeredPresets ?? (() => []);
  const mcpServers = deps.mcpServers ?? (() => []);
  const ocrPresent = deps.ocrCliPresent ?? (async (repo) => (await probeOcr({
    cwd: repo,
    execFileFn: deps.execFileFn,
    versionTimeoutMs: deps.versionTimeoutMs,
  })).installed);
  return {
    async probe(repo, opts = {}) {
      const workspaceDir = opts.workspaceDir ?? null;
      // 项目本地安装优先：装到 devDependencies 后 CLI 不在 PATH 上
      const localBin = join(repo, 'node_modules', '.bin', 'openspec');
      const cli = await probeCli(exists(localBin) ? localBin : 'openspec', deps);
      const input: CapabilityInput = {
        workspaceDir,
        hasNodeToolchain: exists(join(repo, 'package.json')),
        openspec: { cli, layout: exists(join(repo, 'openspec', 'changes')) },
        installedSkills: listSkills(),
        registeredPresets: [...(opts.registeredPresets ?? listPresets())],
        mcpServers: [...(opts.mcpServers ?? await mcpServers(repo))],
        requiredPresets: [...(opts.requiredPresets ?? deps.requiredPresets ?? PRESET_IDS)],
        hardMcpDependencies: [...(opts.hardMcpDependencies ?? deps.hardMcpDependencies ?? [])],
        ocr: { cliPresent: await ocrPresent(repo) },
        ocrPackage: opts.ocrPackage ?? deps.ocrPackage ?? { packageName: OCR_PACKAGE, version: OCR_PACKAGE_VERSION },
      };
      return input;
    },
  };
}

/** Read public, current-scope DSH registration facts; broken presets are never counted as available. */
export async function readRuntimeCapabilityFacts(source: unknown): Promise<RuntimeCapabilityFacts> {
  const value = source && typeof source === 'object' ? source as Record<string, unknown> : {};
  const isContext = Context.is(source);
  const context = isContext ? source : value['ctx'] as { get?: (name: string) => unknown } | undefined;
  if (typeof context?.get !== 'function') {
    throw new Error('runtime capability probe requires a Cordis Context or an Agent with ctx.get()');
  }
  const tools = context.get('tools');
  const schemasFn = tools && typeof tools === 'object' ? (tools as { schemas?: unknown }).schemas : undefined;
  if (typeof schemasFn !== 'function') throw new Error('runtime capability probe requires tools.schemas()');
  const readSchemas = schemasFn as (scope?: object) => Array<{ name?: unknown }>;
  const schemas = isContext ? readSchemas.call(tools) : readSchemas.call(tools, value);
  const mcpServers = new Set<string>();
  for (const schema of schemas) {
    const name = typeof schema?.name === 'string' ? schema.name : '';
    const match = /^mcp__([A-Za-z0-9_-]+)__/.exec(name);
    if (match && (MCP_SERVERS as readonly string[]).includes(match[1]!)) mcpServers.add(match[1]!);
  }

  const registry = context.get('agentPresets');
  const list = registry && typeof registry === 'object' ? (registry as { list?: unknown }).list : undefined;
  if (typeof list !== 'function') throw new Error('runtime capability probe requires agentPresets.list()');
  const rows = await (list as () => Promise<Array<{ id?: unknown; broken?: unknown }>>).call(registry);
  const registeredPresets: string[] = [];
  const failedPresets: string[] = [];
  for (const row of rows) {
    if (typeof row?.id !== 'string') continue;
    if (row.broken) failedPresets.push(`${row.id}: ${typeof row.broken === 'string' ? row.broken : 'broken'}`);
    else registeredPresets.push(row.id);
  }
  return {
    mcpServers: [...mcpServers].sort(),
    registeredPresets: registeredPresets.sort(),
    failedPresets: failedPresets.sort(),
  };
}

/** Startup snapshot is informational only; requirement hard gates run again in the clarification session. */
export async function probeStartupCapabilities(source: unknown, deps: CapabilityProbeDeps = {}): Promise<StartupCapabilityTable> {
  const runtime = await readRuntimeCapabilityFacts(source);
  const openspecCli = await new Promise<{ present: boolean; version?: string }>((resolve) => {
    try {
      const exec = deps.execFileFn ?? execFile;
      exec('openspec', ['--version'], { timeout: deps.versionTimeoutMs ?? 5_000 }, (err, stdout) => {
        if (err) { resolve({ present: false }); return; }
        const version = firstLine(String(stdout));
        resolve(version ? { present: true, version } : { present: true });
      });
    } catch { resolve({ present: false }); }
  });
  const ocr = await probeOcr({ execFileFn: deps.execFileFn, versionTimeoutMs: deps.versionTimeoutMs });
  return { ...runtime, openspecCli, ocrCli: { installed: ocr.installed, version: ocr.version } };
}
