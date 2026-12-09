// src/services/session-tree.ts
/** D 会话树取数（IO 层，服务闸的"实跑事实"核验）：内存优先 + 落盘兜底，零新第三方依赖。
 * 2026-10-16 实证（H1/H3）：
 *  - D 派 subagent 后子代理会话**独立落盘**，header `parentSession` 指父会话 id，故核验范围必须含
 *    子孙委派会话（否则委派场景必然误 bounce）；
 *  - 会话日志是**多帧拼接** zstd（每次追加一帧）：Node 的 zstdDecompressSync 只解首帧，必须逐帧解；
 *  - 会话目录名 = 会话 id（id 经 `~HEX` 段转义）、上层分组 = cwd 的 projectKey。
 * 取数不可得/不完整一律由调用方降级 alarm-skip（留痕放行），**不得**因"没找到"而 bounce。
 *
 * 2026-10-16 复审闭环（F1/F2）——`complete` 口径收窄为「**D 子树相关**的取数可信度」：
 *  - F1：会话落盘根实测含数十个 cwd 分桶、数百个会话；无关桶的目录/会话不可读**不得**全域降级，
 *    否则单点坏文件即让全链永久 fail-open（complete=false → 闸永久走 alarm-skip，永不 bounce）。
 *    `complete=false` 只在三处：① 会话落盘根不可列举；② 根会话所在桶不可列举；③ **已发现**的
 *    子孙会话读不出（头/正文/坏行）。无关桶/无关会话的读取失败只记 `scanPartial`（诊断留痕，
 *    不参与降级判定）；根会话连定位都失败仍返回 `null`（调用方 alarm-skip）。
 *  - F2：子会话**也**经活会话的父子链并入（宿主活会话对象暴露 `session.header.id/parentSession`：
 *    `src/roles/toolsets.ts:455-458`（读 parentSession 做归属护栏）、`src/dispatcher/chain-auditor.ts:203`
 *    （读 `session.header.cwd`）已是既有先例），与落盘 header 关系**合并**后 BFS——子代理会话未落盘
 *    （落盘延迟/仅内存）时也能被纳入，不再因"磁盘看不见"而误 bounce。
 *    活会话**确实读不到父链信息**（无 header）时仍有「一次发现不全」的残余风险：此类活会话记入
 *    `scanPartial` 留痕（不降级，否则等于对所有活会话全域 fail-open）；真正确认在子树内且读不出的
 *    活会话（快照异常且无落盘文件）→ `complete=false`（保守降级，绝不 bounce）。 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const SESSION_FILE = 'session.v4.jsonl.zstd';
/** 单会话解压上限：异常巨型日志视为不可读（降级 alarm-skip），避免闸被拖垮。 */
const MAX_PLAINTEXT_BYTES = 64 * 1024 * 1024;
/** header 探测读取上限（第一帧含 header 行）。 */
const HEADER_PROBE_BYTES = 64 * 1024;

export interface LiveSessionLike {
  events?: unknown[];
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): unknown[];
  /** 会话 header（宿主形态 `agent.session.header`）：活会话的父子链与 cwd 真源（见文件头 F2 依据）。 */
  header?: { id?: unknown; parentSession?: unknown; cwd?: unknown };
}

export interface LiveAgentLike { id: string; session?: LiveSessionLike }

export interface SessionTreeDeps {
  /** 根会话 id（D 角色会话，形如 `kbn-<taskId>`）。 */
  rootSessionId: string;
  /** 活会话注册表（装配层经 `ctx.get('agents').list()` 取）；命中优先于落盘。 */
  liveAgents?: ReadonlyArray<LiveAgentLike>;
  /** 会话落盘根目录（默认 `$DSH_HOME/sessions`，缺省 `~/.dsh/sessions`）；测试注入 fixture。 */
  sessionsRoot?: string;
  /** D 会话 cwd 提示：命中时免扫描即可定位根会话，并确定「根会话所在桶」（口径见文件头 F1）；空串=无提示。 */
  cwd?: string;
}

export interface SessionTreeResult {
  /** 根会话 + 全部子孙委派会话的事件流（按会话顺序拼接）。 */
  events: unknown[];
  /** false = D 子树取数不完整（根/根桶不可得，或已发现子孙读不出）→ 调用方不得据此 bounce。 */
  complete: boolean;
  /** 纳入核验范围的会话 id（根在前）。 */
  sessionIds: string[];
  /** 诊断留痕（**不参与降级判定**）：无关桶/无关会话不可读、活会话未暴露父链信息等扫描覆盖缺口。 */
  scanPartial: boolean;
}

/** 会话落盘根目录（DSH_HOME 语义与 storageDir 一致：`$DSH_HOME` 缺省 `~/.dsh`）。 */
export function defaultSessionsRoot(): string {
  const home = process.env.DSH_HOME?.trim();
  return join(home && home.length > 0 ? home : join(homedir(), '.dsh'), 'sessions');
}

/** cwd → 项目分组目录名（对齐宿主 `dsh-session-persistence-jsonl` 的 projectKey：
 *  路径分隔符折叠为 `-`、非 `[A-Za-z0-9._-]` 码元转 `~HEX4`、首尾各包 `--`、截断 251）。
 *  实测：`/Users/jc/Documents/awsome-dsh-plugins` → `--Users-jc-Documents-awsome-dsh-plugins--`。 */
export function sessionSlugForCwd(cwd: string): string {
  if (!cwd) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/** 会话 id → 目录名（对齐宿主 encodeSegment：非 `[A-Za-z0-9._-]` 码元转 `~HEX4`）。 */
export function encodeSessionDirName(id: string): string {
  if (!id) throw new Error('cannot encode an empty session id');
  if (id === '.') return '~002E';
  if (id === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/** 收集「根会话 + 全部子孙委派会话」事件流；定位失败返回 null（调用方降级 alarm-skip）。
 * 活会话优先，未命中读落盘；已发现子孙读不出 → complete=false（不完整不得 bounce）。
 * 子会话发现 = 落盘 header 关系 ∪ 活会话 header 关系（F2，子会话未落盘也可纳入）。 */
export async function collectSessionTreeEvents(deps: SessionTreeDeps): Promise<SessionTreeResult | null> {
  const root = typeof deps.rootSessionId === 'string' ? deps.rootSessionId.trim() : '';
  if (!root) return null;
  const liveAgents = deps.liveAgents ?? [];
  const live = readLiveSessions(liveAgents, root);
  const rootDir = deps.sessionsRoot ?? defaultSessionsRoot();
  const index = await indexSessions(rootDir, root, deps.cwd, live.childrenOf);
  const present = (id: string): boolean => live.events.has(id) || index.fileOf.has(id);
  if (!present(root)) return null;
  // BFS：沿「落盘 header ∪ 活会话 header」的父子链下钻（F2：活会话即使未落盘也参与链路）
  const order: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [root];
  let complete = index.complete;
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    if (!present(id)) { complete = false; continue; } // 已发现关系的子孙读不出（活快照异常且无落盘）→ 不完整
    seen.add(id);
    order.push(id);
    for (const child of index.childrenOf.get(id) ?? []) queue.push(child);
  }
  const events: unknown[] = [];
  for (const id of order) {
    const memory = live.events.get(id);
    if (memory !== undefined) {
      if (live.unreadable.has(id)) complete = false; // 活会话在但事件不可读 → 取数不全
      events.push(...memory);
      continue;
    }
    const text = await decodeSessionFile(index.fileOf.get(id)!);
    if (text === null) { complete = false; continue; }
    const parsed = parseJsonLines(text);
    if (!parsed.ok) complete = false;
    events.push(...parsed.events);
  }
  return { events, complete, sessionIds: order, scanPartial: index.scanPartial || live.unlinked > 0 };
}

interface LiveSessions {
  /** id → 事件（`snapshotEvents()` 优先，回落 `events`）；无事件能力但会话在 → 空数组。 */
  events: Map<string, unknown[]>;
  /** 会话在但事件读不出（快照抛错/无事件能力）的 id。 */
  unreadable: Set<string>;
  /** 活会话暴露的父子链（子 id → 父 id ∪，F2）。 */
  childrenOf: Map<string, string[]>;
  /** 未暴露父链信息（无 header / header 无 parentSession / 身份冲突）的**非根**活会话数（诊断留痕）。 */
  unlinked: number;
}

/** 读活会话注册表：事件（内存优先）+ 父子链（`session.header.parentSession`，F2 依据见文件头）。 */
function readLiveSessions(agents: ReadonlyArray<LiveAgentLike>, rootId: string): LiveSessions {
  const out: LiveSessions = { events: new Map(), unreadable: new Set(), childrenOf: new Map(), unlinked: 0 };
  for (const agent of agents) {
    const agentId = typeof agent?.id === 'string' ? agent.id.trim() : '';
    if (!agentId) continue;
    try {
      const snapshot = agent.session?.snapshotEvents?.();
      if (Array.isArray(snapshot)) out.events.set(agentId, snapshot);
      else if (Array.isArray(agent.session?.events)) out.events.set(agentId, agent.session!.events!);
      else { out.events.set(agentId, []); out.unreadable.add(agentId); }
    } catch { /* 会话已关闭/快照失败：不登记事件（交落盘兜底），并入不可读集合 */ out.unreadable.add(agentId); }
    const header = agent.session?.header;
    const headerId = typeof header?.id === 'string' ? header.id.trim() : '';
    const parent = typeof header?.parentSession === 'string' ? header.parentSession.trim() : '';
    // 根会话本无父链（不入诊断）；其余活会话缺父链信息 → 覆盖缺口留痕（不降级，否则等于全域 fail-open）
    const isRoot = agentId === rootId || headerId === rootId;
    if (!parent) { if (!isRoot) out.unlinked++; continue; }
    // 身份冲突（agent.id ≠ header.id，见 toolsets.ts 冲突判据）时不敢认链：留诊断不建关系
    const childId = headerId && headerId !== agentId ? '' : headerId || agentId;
    if (!childId) { out.unlinked++; continue; }
    const list = out.childrenOf.get(parent);
    if (list) list.push(childId);
    else out.childrenOf.set(parent, [childId]);
  }
  return out;
}

interface SessionIndex {
  fileOf: Map<string, string>;
  childrenOf: Map<string, string[]>;
  /** 仅反映 D 子树取数可信度（口径见文件头 F1）：根/根桶不可得，或已发现子孙读不出。 */
  complete: boolean;
  /** 诊断留痕（不参与降级判定）：无关桶/无关会话不可读等覆盖缺口。 */
  scanPartial: boolean;
}

/** 扫一层 slug 目录建索引：目录名等于会话 id → 读 header 取 parentSession 建父子链。
 *  `liveChildrenOf` 为活会话父子链（F2），先并入后再叠加落盘关系。 */
async function indexSessions(
  rootDir: string, rootId: string, cwd: string | undefined, liveChildrenOf: Map<string, string[]>,
): Promise<SessionIndex> {
  const index: SessionIndex = {
    fileOf: new Map(),
    childrenOf: new Map([...liveChildrenOf].map(([parent, children]) => [parent, [...children]])),
    complete: true,
    scanPartial: false,
  };
  // 根会话所在桶：cwd 提示命中即可确定（口径 ②）；无提示时靠扫描命中根 header 反推
  const hintedSlug = cwd ? sessionSlugForCwd(cwd) : null;
  // 快速路径：cwd 提示命中时先定位根会话（slug 列举失败也仍能读到根）
  if (hintedSlug) {
    const direct = join(rootDir, hintedSlug, encodeSessionDirName(rootId), SESSION_FILE);
    const header = await readHeader(direct);
    if (header?.id === rootId) index.fileOf.set(rootId, direct);
  }
  let slugs: string[];
  try {
    const entries = await readdir(rootDir, { withFileTypes: true });
    slugs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    // 落盘根不可列举：连「根会话所在桶」都无法核对 → 不完整（不得 bounce）；活会话/直连路径仍可返回
    index.complete = false;
    return index;
  }
  for (const slug of slugs) {
    const slugDir = join(rootDir, slug);
    let sessionDirs: string[];
    try {
      const entries = await readdir(slugDir, { withFileTypes: true });
      sessionDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      // 仅「根会话所在桶」不可列举才降级（F1：无关桶只留诊断，避免单点坏桶让全链永久 fail-open）
      if (hintedSlug !== null && slug === hintedSlug) index.complete = false;
      else index.scanPartial = true;
      continue;
    }
    for (const dirName of sessionDirs) {
      const file = join(slugDir, dirName, SESSION_FILE);
      if (index.fileOf.has(dirName)) continue; // 直连路径已登记
      const presence = await filePresence(file);
      if (presence === 'missing') continue;
      // 会话文件不可读 / header 读不出：其归属无法判定，且落盘根下「无关会话」占绝大多数
      //（实测数百会话）→ 只留诊断，不降级（F1）
      if (presence === 'error') { index.scanPartial = true; continue; }
      const header = await readHeader(file);
      if (!header?.id) { index.scanPartial = true; continue; }
      index.fileOf.set(header.id, file);
      const parent = header.parentSession;
      if (typeof parent === 'string' && parent) {
        const list = index.childrenOf.get(parent);
        if (list) list.push(header.id);
        else index.childrenOf.set(parent, [header.id]);
      }
    }
  }
  return index;
}

interface SessionHeader { id: string | null; parentSession: string | null; cwd: string | null }

/** 读会话文件首帧 header（不存在/不可读/解析失败 → null）。 */
async function readHeader(file: string): Promise<SessionHeader | null> {
  let buf: Buffer;
  try { buf = (await readFile(file)).subarray(0, HEADER_PROBE_BYTES); }
  catch { return null; }
  const frames = scanZstdFrames(buf);
  const first = frames[0];
  if (!first) return null;
  let text: string;
  try { text = zstdDecompressSync(buf.subarray(first.start, first.end)).toString('utf8'); }
  catch { return null; }
  const line = text.split('\n')[0];
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as { id?: unknown; parentSession?: unknown; cwd?: unknown };
    return {
      id: typeof parsed.id === 'string' ? parsed.id : null,
      parentSession: typeof parsed.parentSession === 'string' ? parsed.parentSession : null,
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : null,
    };
  } catch { return null; }
}

/** 文件存在性三态：missing（不存在）/ error（不可读，计入不完整）/ file。 */
async function filePresence(file: string): Promise<'file' | 'missing' | 'error'> {
  try { return (await stat(file)).isFile() ? 'file' : 'missing'; }
  catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'error';
  }
}

/** 整文件解压（多帧拼接）；能力不可用/解压失败/超限一律 null。 */
async function decodeSessionFile(file: string): Promise<string | null> {
  if (typeof zstdDecompressSync !== 'function') return null; // zstd 能力探测（Node < 22.15 无此 API）
  let buf: Buffer;
  try { buf = await readFile(file); }
  catch { return null; }
  const frames = scanZstdFrames(buf);
  if (frames.length === 0) return null;
  const parts: Buffer[] = [];
  let total = 0;
  for (const frame of frames) {
    let decoded: Buffer;
    try { decoded = zstdDecompressSync(buf.subarray(frame.start, frame.end)); }
    catch { return null; }
    total += decoded.length;
    if (total > MAX_PLAINTEXT_BYTES) return null;
    parts.push(decoded);
  }
  return Buffer.concat(parts).toString('utf8');
}

interface FrameRange { start: number; end: number }

const ZSTD_MAGIC = 0xfd2fb528;

/** Decode one session log into plain text; unreadable or oversized logs yield null. */
export async function decodeSessionLog(file: string): Promise<string | null> {
  return decodeSessionFile(file);
}

/** 逐帧扫描（不依赖 Node 的多帧能力）：解析 frame header 与 block header 求帧边界，
 *  结构非法/尾部残缺即停止（已扫到的完整帧仍可用）。 */
function scanZstdFrames(buf: Buffer): FrameRange[] {
  const frames: FrameRange[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 5) break;
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) break; // 保留位非 0 → 结构非法
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const remainingHeader = (singleSegment ? 0 : 1) + (dictionaryFlag === 3 ? 4 : dictionaryFlag)
      + (contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag);
    if (buf.length - offset < remainingHeader) break;
    offset += remainingHeader;
    let torn = false;
    for (;;) {
      if (buf.length - offset < 3) { torn = true; break; }
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) { torn = true; break; } // 保留块类型 → 结构非法
      const payload = blockType === 1 ? 1 : blockSize;
      if (buf.length - offset < payload) { torn = true; break; }
      offset += payload;
      if (lastBlock) break;
    }
    if (torn) break;
    if (checksum) {
      if (buf.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length > 100_000) break; // 防御：异常帧数
  }
  return frames;
}

/** JSONL 解析：跳过首行 header 与空行，坏行（torn tail）标记不完整。 */
function parseJsonLines(text: string): { ok: boolean; events: unknown[] } {
  const events: unknown[] = [];
  let ok = true;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown };
      if (parsed?.type === 'session') continue; // 首行 header 不是事件
      events.push(parsed);
    } catch { ok = false; }
  }
  return { ok, events };
}
