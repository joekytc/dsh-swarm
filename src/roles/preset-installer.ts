// src/roles/preset-installer.ts
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dump as dumpYaml, JSON_SCHEMA, load as loadYaml, Type } from 'js-yaml';
import type { Context } from '@deepseek-ai/cordis';
import { registerRoleRuntimeCleanup } from './runtime-lifecycle.js';

/**
 * 角色裁剪 preset 的双路安装：
 *
 * 路径一 · 目录写（0.1.7-rc.x 宿主的底线）：把包内组合复制到 `$DSH_HOME/.agent-presets/<id>/`，
 * 老宿主的 agent-presets 发现逻辑扫该目录完成装载。0.2.0 宿主不再扫描任何目录，此路不影响新宿主。
 *
 * 路径二 · 运行时注册（0.2.0 起的唯一生效路径）：0.2.0 的 dsh-agent-preset-registry 是纯运行时
 * 服务，preset 定义只经 `agentPresets.register(definition)` 进入（官方 dsh-agent-preset 插件
 * 即在 Service.init 中 yield register(config)），无任何目录发现。本插件经 ctx 取 agentPresets
 * 服务（未就绪则短轮询等待），把与目录写同一份 yml 解析出的定义注册进去，两个路径语义同源。
 *
 * 幂等：目录写覆盖同名文件；角色 preset 的重复注册仅在宿主当前声明与 canonical 内核一致、且 persona 行已挂载可用时视为就绪。
 * 无法检查或发现陈旧/不可用挂载时拒绝安装，让 dispatcher 启动门阻断；非角色 swarm preset 保留 registry 的重复注册语义。
 * 尽力而为：单 preset 目录写/注册失败仅告警不阻断插件启动，后续挂载失败由 runner 降级日志兜底。
 */
export const PRESET_IDS = ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm'] as const;

/** 等待 agentPresets 服务就绪的超时（宿主组合启动期服务装配可能晚于插件 apply）。 */
const REGISTER_WAIT_MS = 60000;

/** 包内组合目录（随包分发）。src/roles/ 与 lib/roles/ 深度一致，均经 ../../ 回到包根。 */
export function packagePresetsDir(): string {
  return fileURLToPath(new URL('../../personas/', import.meta.url));
}

/** $DSH_HOME/.agent-presets（0.1.7-rc.x 宿主用户预设根；DSH_HOME 缺省 ~/.dsh）。 */
export function userPresetsRoot(): string {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), '.agent-presets');
}

/** 上报已安装 preset id（用户目录与包内目录取并集，只读，不改安装语义）。 */
export function listInstalledPresets(opts?: { dstRoot?: string; pkgDir?: string }): string[] {
  const ids = new Set<string>();
  for (const root of [opts?.dstRoot ?? userPresetsRoot(), opts?.pkgDir ?? packagePresetsDir()]) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(root, entry.name, 'agent.cordis.yml'))) ids.add(entry.name);
      }
    } catch {
      // 目录不可读：忽略该来源
    }
  }
  return [...ids].sort();
}

/** 单条 preset 组合行（官方 PresetDefinition.plugins 行的结构面：cordis entry list）。 */
export interface PresetPluginRow {
  readonly id?: string;
  readonly name: string;
  readonly config?: unknown;
  readonly disabled?: unknown;
}

/** 注册给宿主 registry 的 preset 定义（官方 PresetDefinition 的结构面）。 */
export interface PresetDefinitionLike {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly order?: number;
  readonly plugins: readonly PresetPluginRow[];
}

const PERSONA_PLUGIN_NAME = '@deepseek-ai/dsh-persona';
const ROLE_PERSONAS: Readonly<Record<string, string>> = {
  'kanban-v': 'v',
  'kanban-p': 'p',
  'kanban-pt': 'pt',
  'kanban-w': 'w',
  'kanban-d': 'd',
  'kanban-dt': 'dt',
};
const ACTIVE_FIBER_STATE = 2; // Cordis compositionInventory reports FiberState.ACTIVE as 2.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clonePresetValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (Array.isArray(value)) {
    const existing = seen.get(value);
    if (existing !== undefined) return existing as T;
    const clone: unknown[] = [];
    seen.set(value, clone);
    for (const entry of value) clone.push(clonePresetValue(entry, seen));
    return clone as T;
  }
  if (!isRecord(value)) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing as T;
  const clone = Object.create(prototype) as Record<string, unknown>;
  seen.set(value, clone);
  for (const [key, entry] of Object.entries(value)) clone[key] = clonePresetValue(entry, seen);
  return clone as T;
}

function collectPersonaRows(rows: unknown, presetId: string, personas: Array<Record<string, unknown>>): void {
  if (!Array.isArray(rows)) throw new Error(`preset ${presetId} must contain a list of plugin rows`);
  for (const [index, candidate] of rows.entries()) {
    if (!isRecord(candidate) || typeof candidate.name !== 'string' || candidate.name.length === 0) {
      throw new Error(`preset ${presetId} row ${index + 1} is malformed`);
    }
    if (candidate.name === PERSONA_PLUGIN_NAME) personas.push(candidate);
    if (candidate.group === true && candidate.config !== undefined) {
      if (!Array.isArray(candidate.config)) {
        throw new Error(`preset ${presetId} group row ${index + 1} config must be a plugin row list`);
      }
      collectPersonaRows(candidate.config, presetId, personas);
    }
  }
}

/** Clone a preset definition and replace only its unique canonical persona prefix. */
export function composeRoleKernel(definition: PresetDefinitionLike, personaText: string): PresetDefinitionLike {
  if (!isRecord(definition) || !Array.isArray(definition.plugins)) {
    throw new Error('preset definition must contain a plugin row list');
  }
  if (typeof personaText !== 'string') throw new Error('canonical persona text must be a string');

  const composed = clonePresetValue(definition);
  const personaRows: Array<Record<string, unknown>> = [];
  collectPersonaRows(composed.plugins, definition.id, personaRows);
  if (personaRows.length !== 1) {
    throw new Error(`preset ${definition.id} must contain exactly one ${PERSONA_PLUGIN_NAME} row; found ${personaRows.length}`);
  }

  const persona = personaRows[0]!;
  const config = persona.config;
  if (!isRecord(config) || typeof config.prefix !== 'string') {
    throw new Error(`preset ${definition.id} ${PERSONA_PLUGIN_NAME} config.prefix must be a string`);
  }

  persona.config = { ...config, prefix: personaText };
  return composed;
}

/** 宿主 registry 的最小结构面；重复角色只在可检查时接受。 */
export interface PresetRegistryLike {
  register(definition: PresetDefinitionLike): Promise<() => Promise<void>>;
  readDocument?(id: string): Promise<unknown>;
  compositionInventory?(): Promise<unknown>;
}

/** 安装期 ctx 的最小面（只需可选 get）。 */
export interface PresetCtxLike {
  get?(name: string): unknown;
}

// 宿主 entry-list YAML 方言的镜像（@deepseek-ai/cordis-plugin-include 的 entryListSchema）：
// `!!js` 标量解析为 { __jsExpr } 表达式节点，由宿主 Loader 在行激活时求值（组合内
// `disabled: !!js process.platform === 'win32'` 等行依赖此节点形态，禁在解析期求值）。
const JS_EXPR_TAG = new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data: string) => typeof data === 'string',
  construct: (data: string) => ({ __jsExpr: data }),
  predicate: (value: object) => isRecord(value) && typeof value.__jsExpr === 'string',
  represent: (value: object) => (value as { __jsExpr: string }).__jsExpr,
});
const ENTRY_LIST_SCHEMA = JSON_SCHEMA.extend(JS_EXPR_TAG);

/** 镜像宿主 registry 的入口列表形状校验：顶层为带 name 的行数组（组行递归其 config）。 */
function entryListProblem(rows: unknown, at = ''): string | undefined {
  if (!Array.isArray(rows)) return at === '' ? 'composition must be a top-level list of plugin rows' : `group ${at} must hold a list of plugin rows`;
  for (const [index, row] of rows.entries()) {
    const label = at === '' ? `row ${String(index + 1)}` : `${at} row ${String(index + 1)}`;
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return `${label} is not a plugin row`;
    const name = (row as { name?: unknown }).name;
    if (typeof name !== 'string' || name === '') return `${label} names no plugin (a "name" string is required)`;
    const config = (row as { config?: unknown; group?: unknown }).config;
    if ((row as { group?: unknown }).group === true && config !== undefined) {
      const nested = entryListProblem(config, label);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/** 解析包内单个 preset 的组合与元数据为宿主 registry 定义；组合缺失返回 undefined。 */
export function readPresetDefinition(pkgDir: string, id: string): PresetDefinitionLike | undefined {
  const srcFile = join(pkgDir, id, 'agent.cordis.yml');
  if (!existsSync(srcFile)) return undefined;
  let rows: unknown;
  let meta: { name?: unknown; description?: unknown; order?: unknown };
  try {
    rows = loadYaml(readFileSync(srcFile, 'utf8'), { schema: ENTRY_LIST_SCHEMA });
    const metaFile = join(pkgDir, id, 'preset.yml');
    meta = existsSync(metaFile)
      ? loadYaml(readFileSync(metaFile, 'utf8'), { schema: JSON_SCHEMA }) as typeof meta
      : {};
  } catch (err) {
    console.warn('[dsh-swarm] role preset parse failed ' + id + ': ' + String(err));
    return undefined;
  }
  const problem = entryListProblem(rows);
  if (problem !== undefined) {
    console.warn('[dsh-swarm] role preset composition invalid ' + id + ': ' + problem);
    return undefined;
  }
  const definition: { id: string; name?: string; description?: string; order?: number; plugins: readonly PresetPluginRow[] } = {
    id,
    plugins: rows as readonly PresetPluginRow[],
  };
  if (typeof meta.name === 'string') definition.name = meta.name;
  if (typeof meta.description === 'string') definition.description = meta.description;
  if (typeof meta.order === 'number') definition.order = meta.order;
  return definition;
}

/** Both installation paths compose the role definition from the same canonical persona file. */
function readInstallPresetDefinition(pkgDir: string, id: string): PresetDefinitionLike | undefined {
  const definition = readPresetDefinition(pkgDir, id);
  const role = ROLE_PERSONAS[id];
  if (!definition || role === undefined) return definition;
  const personaText = readFileSync(join(pkgDir, `persona-${role}.md`), 'utf8');
  return composeRoleKernel(definition, personaText);
}

/** 路径一：目录写（0.1.7-rc.x 宿主发现根）。返回成功写入的 preset id 列表。 */
function writeUserDirPresets(): string[] {
  const src = packagePresetsDir();
  const dstRoot = userPresetsRoot();
  const written: string[] = [];
  for (const id of PRESET_IDS) {
    const srcFile = join(src, id, 'agent.cordis.yml');
    if (!existsSync(srcFile)) continue;
    try {
      const dstDir = join(dstRoot, id);
      mkdirSync(dstDir, { recursive: true });
      const dstFile = join(dstDir, 'agent.cordis.yml');
      if (ROLE_PERSONAS[id] !== undefined) {
        const definition = readInstallPresetDefinition(src, id);
        if (!definition) continue;
        writeFileSync(dstFile, dumpYaml(definition.plugins, {
          schema: ENTRY_LIST_SCHEMA,
          lineWidth: -1,
          noRefs: true,
        }), 'utf8');
      } else {
        copyFileSync(srcFile, dstFile);
      }
      const meta = join(src, id, 'preset.yml');
      if (existsSync(meta)) copyFileSync(meta, join(dstDir, 'preset.yml'));
      written.push(id);
    } catch (err) {
      // 尽力而为：写入失败（如沙箱/权限拒绝）仅告警，不阻断插件启动
      console.warn('[dsh-swarm] role preset dir write skipped ' + id + ' -> ' + dstRoot + ': ' + String(err));
    }
  }
  return written;
}

/** 路径二：运行时注册全部包内 preset；返回注册成功/失败 id 列表与成功项的撤销句柄（组合缺失的 id 不计）。 */
export async function registerRolePresets(
  registry: PresetRegistryLike,
  ids: readonly string[],
  pkgDir = packagePresetsDir(),
  signal?: AbortSignal,
): Promise<{ registered: string[]; failed: string[]; disposers: Array<() => Promise<void>> }> {
  const registered: string[] = [];
  const failed: string[] = [];
  const disposers: Array<() => Promise<void>> = [];
  for (const id of ids) {
    if (signal?.aborted) break;
    const definition = readInstallPresetDefinition(pkgDir, id);
    if (!definition) continue;
    try {
      const dispose = await registry.register(definition);
      if (signal?.aborted) {
        try { await dispose(); }
        catch (err) {
          disposers.push(dispose);
          console.warn('[dsh-swarm] role preset cancellation cleanup failed ' + id + ': ' + String(err));
        }
        break;
      }
      disposers.push(dispose);
      registered.push(id);
    } catch (err) {
      // 插件重 apply 时定义已在 registry：与首次注册语义等价，按成功计
      if (String(err).includes('Duplicate agent preset')) {
        registered.push(id);
        continue;
      }
      failed.push(id);
      console.warn('[dsh-swarm] role preset runtime register failed ' + id + ': ' + String(err));
    }
  }
  return { registered, failed, disposers };
}

/** 短轮询等待宿主 agentPresets 服务就绪；超时返回 undefined（降级仅目录写）。 */
async function waitForPresets(ctx: PresetCtxLike, timeoutMs: number, signal?: AbortSignal): Promise<PresetRegistryLike | undefined> {
  if (signal?.aborted) return undefined;
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let poll: ReturnType<typeof setInterval>;
    const finish = (registry: PresetRegistryLike | undefined) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      signal?.removeEventListener('abort', onAbort);
      resolve(registry);
    };
    const onAbort = () => finish(undefined);
    poll = setInterval(() => {
      let found: unknown;
      try { found = ctx.get?.('agentPresets'); }
      catch { finish(undefined); return; }
      if (found) {
        finish(found as PresetRegistryLike);
      } else if (Date.now() - started >= timeoutMs) {
        finish(undefined);
      }
    }, 500);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

async function withRegistryInspectionTimeout<T>(
  description: string,
  read: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(description + ' timed out after ' + timeoutMs + 'ms')), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function inspectRegistryWithRetry<T>(description: string, read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + REGISTER_WAIT_MS;
  let lastError: unknown;
  let attempts = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    attempts += 1;
    try { return await withRegistryInspectionTimeout(description, read, remainingMs); }
    catch (error) { lastError = error; }
  }
  const attemptLabel = attempts === 1 ? ' inspection attempt' : ' inspection attempts';
  throw new Error(description + ' failed after ' + attempts + attemptLabel + ' within '
    + REGISTER_WAIT_MS + 'ms: ' + String(lastError ?? 'inspection deadline expired'));
}

async function verifyDuplicateRoleReadiness(
  registry: PresetRegistryLike,
  duplicateIds: readonly string[],
  pkgDir: string,
): Promise<void> {
  const roleIds = duplicateIds.filter(id => ROLE_PERSONAS[id] !== undefined);
  if (roleIds.length === 0) return;
  if (typeof registry.readDocument !== 'function' || typeof registry.compositionInventory !== 'function') {
    throw new Error('cannot verify duplicate role preset readiness: Host registry inspection APIs are unavailable');
  }

  for (const id of roleIds) {
    const expected = readInstallPresetDefinition(pkgDir, id);
    if (!expected) throw new Error('cannot verify duplicate role preset ' + id + ': canonical definition is unavailable');
    let document: unknown;
    try {
      document = await inspectRegistryWithRetry(
        'Host registry readDocument(' + id + ')',
        () => registry.readDocument!(id),
      );
    } catch (error) {
      throw new Error('cannot read duplicate role preset ' + id + ' from Host registry: ' + String(error));
    }
    if (!isRecord(document) || document.agentPreset !== id || typeof document.content !== 'string') {
      throw new Error('cannot verify duplicate role preset ' + id + ': Host registry returned an invalid declaration');
    }
    let currentPlugins: unknown;
    try {
      currentPlugins = loadYaml(document.content, { schema: ENTRY_LIST_SCHEMA });
    } catch (error) {
      throw new Error('cannot parse duplicate role preset ' + id + ' declaration: ' + String(error));
    }
    if (document.name !== expected.name
      || document.description !== expected.description
      || !isDeepStrictEqual(currentPlugins, expected.plugins)) {
      throw new Error('duplicate role preset ' + id + ' is not mounted from the canonical role kernel');
    }
  }

  let inventory: unknown;
  try {
    inventory = await inspectRegistryWithRetry(
      'Host registry compositionInventory()',
      () => registry.compositionInventory!(),
    );
  } catch (error) {
    throw new Error('cannot inspect duplicate role preset mounts: ' + String(error));
  }
  if (!Array.isArray(inventory)) throw new Error('cannot verify duplicate role preset mounts: Host registry returned an invalid inventory');

  for (const id of roleIds) {
    const composition = inventory.find(row => isRecord(row) && row.id === id);
    if (!isRecord(composition) || composition.broken !== undefined || !Array.isArray(composition.rows)) {
      throw new Error('duplicate role preset ' + id + ' has no usable mounted composition');
    }
    const persona = composition.rows.find(row => isRecord(row) && row.moduleName === PERSONA_PLUGIN_NAME);
    if (!isRecord(persona) || persona.enabled !== true || persona.fiberState !== ACTIVE_FIBER_STATE) {
      throw new Error('duplicate role preset ' + id + ' has no active, enabled persona mount');
    }
  }
}

async function disposeNewPresetRegistrations(disposers: Array<() => Promise<void>>): Promise<string[]> {
  const errors: string[] = [];
  for (let index = disposers.length - 1; index >= 0; index--) {
    try {
      await disposers[index]!();
      disposers.splice(index, 1);
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  return errors;
}

/** 安装结果（如实区分两条路径，不假阳性）。 */
export interface RolePresetInstallReport {
  /** 目录写成功的 preset id（路径一）。 */
  dirWritten: string[];
  /** 运行时注册成功的 preset id（路径二；服务不可用时为空）。 */
  runtimeRegistered: string[];
  /** 运行时注册失败的 preset id。 */
  runtimeFailed: string[];
  /** 路径二实际形态：runtime=已注册；unavailable=宿主无 agentPresets 服务（仅目录写生效）。 */
  runtimeMode: 'runtime' | 'unavailable' | 'aborted';
}

/**
 * 双路安装入口。目录写同步完成并即时留痕；运行时注册等服务就绪后完成并留痕。
 * 返回前目录写已落盘；注册部分异步收敛（fire-and-forget 调用方须 catch）。
 */
export async function installRolePresets(ctx: PresetCtxLike, opts: { registerWaitMs?: number; signal?: AbortSignal } = {}): Promise<RolePresetInstallReport> {
  if (opts.signal?.aborted) return { dirWritten: [], runtimeRegistered: [], runtimeFailed: [], runtimeMode: 'aborted' };
  const dirWritten = writeUserDirPresets();
  console.info('[dsh-swarm] role preset dir write: ' + (dirWritten.length ? dirWritten.join(',') : 'none'));
  if (opts.signal?.aborted) return { dirWritten, runtimeRegistered: [], runtimeFailed: [], runtimeMode: 'aborted' };
  const registry = await waitForPresets(ctx, opts.registerWaitMs ?? REGISTER_WAIT_MS, opts.signal);
  if (opts.signal?.aborted) {
    console.info('[dsh-swarm] role preset runtime registration cancelled after dispose');
    return { dirWritten, runtimeRegistered: [], runtimeFailed: [], runtimeMode: 'aborted' };
  }
  if (!registry) {
    console.warn('[dsh-swarm] role presets installed: dir-write=' + (dirWritten.join(',') || 'none')
      + ' runtime-register=none (agentPresets service unavailable; directory write only)');
    return { dirWritten, runtimeRegistered: [], runtimeFailed: [], runtimeMode: 'unavailable' };
  }
  const duplicateIds = new Set<string>();
  const observedRegistry: PresetRegistryLike = {
    register: async definition => {
      try { return await registry.register(definition); }
      catch (error) {
        if (String(error).includes('Duplicate agent preset')) duplicateIds.add(definition.id);
        throw error;
      }
    },
  };
  const { registered, failed, disposers } = await registerRolePresets(observedRegistry, PRESET_IDS, packagePresetsDir(), opts.signal);
  // Keep ownership even when cancellation or readiness validation rejects installation.
  registerRoleRuntimeCleanup(ctx as Context, async () => {
    const errors = await disposeNewPresetRegistrations(disposers);
    for (const error of errors) console.warn('[dsh-swarm] role preset runtime cleanup failed: ' + error);
    if (errors.length > 0) throw new Error(errors.join('; '));
  });
  if (opts.signal?.aborted) {
    const cleanupErrors = await disposeNewPresetRegistrations(disposers);
    for (const error of cleanupErrors) console.warn('[dsh-swarm] role preset cancellation cleanup failed: ' + error);
    console.info('[dsh-swarm] role preset runtime registration cancelled after dispose');
    return { dirWritten, runtimeRegistered: [], runtimeFailed: failed, runtimeMode: 'aborted' };
  }
  if (duplicateIds.size > 0) {
    try {
      await verifyDuplicateRoleReadiness(registry, [...duplicateIds], packagePresetsDir());
    } catch (error) {
      const cleanupErrors = await disposeNewPresetRegistrations(disposers);
      if (cleanupErrors.length > 0) {
        throw new Error('role preset readiness rejected: ' + String(error) + '; registration cleanup failed: ' + cleanupErrors.join('; '));
      }
      throw error;
    }
  }
  console.info('[dsh-swarm] role presets installed: dir-write=' + (dirWritten.join(',') || 'none')
    + ' runtime-register=' + (registered.join(',') || 'none')
    + (failed.length ? ' failed=' + failed.join(',') : ''));
  const report: RolePresetInstallReport = { dirWritten, runtimeRegistered: registered, runtimeFailed: failed, runtimeMode: 'runtime' };
  return report;
}

/** 角色 preset 挂载的容器面（dsh-agent-presets roster 的最小结构类型）。 */
export interface PresetMountLike {
  mount(ctx: unknown, id: string): Promise<unknown>;
  /** 官方重链入口（0.1.2-rc.1 起提供）：已绑定 → binding.rebind；未绑定 → bind。 */
  recompose?(ctx: unknown, id: string): Promise<unknown>;
}

/**
 * preset 挂载收敛入口（2026-09-21 事故修复）：宿主 dsh-scope 的 scope key 绑定在进程
 * 生命周期内一次性（bindScopeParent 重复调用抛 "already bound to a parent"），官方重链
 * 入口是 recompose（已绑 → binding.rebind）。同 agentKey 的二次 setup（P/W/D 卡 blocked/
 * unblock 多轮唤醒 resume 同一 session、live 复用 re-setup 补挂）此前直接二次 mount 必炸。
 * 收敛语义：mount 失败且系 already-bound → recompose 重链；其余错误（组合不可用等）原样上抛。
 */
export async function mountOrRecompose(presets: PresetMountLike, agentCtx: unknown, presetId: string): Promise<void> {
  try {
    await presets.mount(agentCtx, presetId);
  } catch (err) {
    if (!String(err).includes('already bound to a parent') || typeof presets.recompose !== 'function') throw err;
    await presets.recompose(agentCtx, presetId);
  }
}
