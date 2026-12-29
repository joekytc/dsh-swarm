/**
 * v2 角色会话创建的跨实例原子准入。
 *
 * 背景：宿主 `SessionPersistence.create()` 只在**物化**时取得跨进程独占
 * （jsonl 后端的 `link(tmp, finalPath)`），而 create 之后到首次物化之前没有
 * 跨进程保护。两个 dispatcher 实例同时为同一张卡调用 `agents.create()` 时，
 * 两个都会成功 —— 会话被创建两次。事件存储没有跨实例 CAS，
 * `Dispatcher.inFlight` 也只保护单实例的 tick。
 *
 * 占位必须由本插件自己做，且「建立占位」与「取得身份」必须是同一个不可分割操作。
 * 本实现采用宿主 jsonl 后端同一套已验证的模式：
 *
 * 1. 用**唯一临时名**创建候选文件（`open(tmp, 'wx')`）—— 名字唯一，天然不与他人冲突；
 * 2. 用 `link(tmp, finalPath)` **原子落位** —— link 只有一个赢家：目标路径已存在时
 *    link 失败（EEXIST），失败方自己的 tmp 文件仍在，可原样清理。
 *    这保证「占位路径存在」与「我方持有它」是同一次原子操作的结果，
 *    不存在「占位被别人移走但我还以为自己是持有者」的中间态。
 *
 * 身份用**inode**表达：落位后建立同 inode 的私有硬链接 `<taskId>.hold.<token>`。
 * 释放与刷新都只作用在自己那份 inode 上：
 * - 释放：`rename(lockPath, quarantine)` 原子移走 → 核对 quarantine 的 inode 是否仍是自己的
 *   → 是则删除，否则 `link` 原子放回。删除永远作用在自己移走的 inode 上。
 * - 刷新：`utimes` 作用在私有硬链接上（共享 inode，占位路径的 mtime 随之更新）。
 *
 * 陈旧回收必须**证明旧持有者已死**，不能只凭 mtime 猜：持有者可能只是事件循环被阻塞
 * （>阈值）而非已死，此时回收会单方面易主，两个实例就会同时为同一张卡创建会话。
 * Owner records bind the lock token to a PID, host and process birth identity.
 * A regular file is not an OS lease: it survives both close and process exit.
 * Only an absent PID or a different process birth identity proves owner death.
 * Missing/corrupt records and unavailable process inspection remain fail-closed.
 *
 * Shared-path recovery and release additionally require a unique-token bakery
 * ticket held for the entire creation lifetime. Without that outer exclusion,
 * rename-then-compare could temporarily move a live successor and admit a third
 * creator. Dead ticket removal never touches a successor's reusable pathname.
 */
import {
  mkdirSync, openSync, closeSync, statSync, unlinkSync, existsSync,
  utimesSync, readFileSync, writeFileSync, renameSync, linkSync, readdirSync,
  appendFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';

/** Age permits an owner probe, never takeover without proof of owner death. */
const DEFAULT_STALE_AFTER_MS = 10 * 60_000;

/** Synchronous lifecycle observation; observers must not modify admission files. */
export interface AdmissionObservation {
  phase: 'before-reclaim' | 'after-reclaim' | 'choosing' | 'ticket-selected';
  taskId: string;
  token: string;
}

export type AdmissionObserver = (event: AdmissionObservation) => void;

export interface CreationAdmission {
  /** 占位是否由本次调用取得。false 表示未取得。 */
  readonly acquired: boolean;
  /** 占位文件路径（即使未取得也返回，便于日志定位）。 */
  readonly path: string;
  /**
   * 未取得的原因：
   * - `busy`：另一个实例确实持有占位（正常竞争）。
   * - `unsupported`：存储文件系统不支持本设计所需的硬链接（无法保证跨实例唯一性）。
   * - `error`：其它 I/O 故障。
   * `busy` 与 `unsupported` 必须区分：前者是正常并发跳过，后者是环境缺陷，
   * 静默当成 busy 会让任务被无限跳过且日志误导。
   */
  readonly reason: 'busy' | 'unsupported' | 'error';
  /** 释放占位；未取得时是空操作。 */
  release(): void;
  /**
   * 刷新占位的时间戳（心跳）。角色会话创建可能耗时数分钟（模型拉起、preset 安装），
   * 若不刷新，占位会被误判为陈旧并被另一实例回收 —— 那等于放行第二个创建者。
   */
  heartbeat(): void;
  /**
   * 复核占位是否仍归本持有者。
   *
   * 陈旧回收只把**占位路径**易主，无法通知旧持有者（它手里的准入对象仍然「有效」）。
   * 持有者必须在真正使用准入（`agents.create`）之前复核一次：占位已被回收并易主时
   * 返回 false，调用方据此放弃创建 —— 否则两个实例会同时为同一张卡创建会话。
   */
  verify(): boolean;
}

/** 占位目录：storageDir/session-admission/。 */
export function admissionDir(storageDir: string): string {
  return join(storageDir, 'session-admission');
}

interface FileIdentity {
  ino: number;
  dev: number;
}

/**
 * inode 身份是否稳定可用。
 *
 * inode 为 0 表示该文件系统不提供稳定的 inode 身份（部分网络/FUSE 挂载）。
 * 此时无法区分「占位仍是自己那份」与「已被易主」→ 必须视为身份不可用，
 * 绝不能把两个不同文件判成同一 inode。
 */
export function hasStableIdentity(stat: { ino: number }): boolean {
  return Number.isFinite(stat.ino) && stat.ino > 0;
}

/** 读取路径的 inode 身份；不存在或身份不可用返回 undefined。 */
function identityOf(path: string): FileIdentity | undefined {
  try {
    const stat = statSync(path);
    if (!hasStableIdentity(stat)) return undefined;
    return { ino: stat.ino, dev: stat.dev };
  } catch {
    return undefined;
  }
}

/**
 * 两个路径是否指向同一个 inode（硬链接或同一文件）。
 * 任一侧身份不可用时返回 false —— 宁可当作「不是同一份」，也不误判。
 */
function sameFile(left: string, right: string): boolean {
  const a = identityOf(left);
  const b = identityOf(right);
  return !!a && !!b && a.ino === b.ino && a.dev === b.dev;
}

/** 持有者私有链接：`<taskId>.hold.<token>`，与占位同一 inode。 */
function holdPath(dir: string, taskId: string, token: string): string {
  return join(dir, `${taskId}.hold.${token}`);
}

/** Durable owner record; the filename token must match the lock contents. */
function leasePath(dir: string, taskId: string, token: string): string {
  return join(dir, `${taskId}.lease.${token}`);
}

/**
 * 释放占位。
 *
 * 不能用「比对 inode → unlink(lockPath)」：两者之间占位可能已被回收易主，
 * unlink 会删掉继任者的占位。改为**先原子移走、再核对**：
 * `renameSync(lockPath, quarantine)` 只有一个赢家；移走后核对 quarantine 的 inode
 * —— 是我们那份才删除，否则用 `linkSync` 原子放回。删除永远作用在自己移走的 inode 上。
 */
function releaseByIdentity(lockPath: string, hold: string, lease: string): void {
  const expected = identityOf(hold);
  const quarantine = `${lockPath}.${randomUUID()}.release`;
  let moved = false;
  try {
    renameSync(lockPath, quarantine);
    moved = true;
  } catch {
    moved = false;
  }
  if (moved) {
    const got = identityOf(quarantine);
    if (expected && got && got.ino === expected.ino && got.dev === expected.dev) {
      try { unlinkSync(quarantine); } catch { /* 忽略 */ }
    } else {
      // 移走的是别人的占位 → 原子放回，绝不据为己有。
      try {
        linkSync(quarantine, lockPath);
        unlinkSync(quarantine);
      } catch {
        // 路径已被占用 → 保留 quarantine 作为现场证据，不覆盖他人占位。
      }
    }
  }
  try { unlinkSync(hold); } catch { /* 可能已被清理 */ }
  try { unlinkSync(lease); } catch { /* Already cleaned by recovery. */ }
}

/**
 * 刷新占位：只作用在自己的私有链接上。
 *
 * 硬链接共享同一个 inode，因此 `utimesSync(hold)` 同时更新占位路径的 mtime
 * （陈旧判定读的就是它）。即使占位路径已被易主，刷新也只落在自己那份 inode 上。
 */
function touchByIdentity(lockPath: string, hold: string): void {
  const now = new Date();
  try { utimesSync(hold, now, now); } catch { /* 占位可能已被回收 */ }
}

interface OwnerRecord { token: string; pid: number; host: string; startId: string }
type OwnerStatus = 'alive' | 'dead' | 'unknown';

function validOwner(owner: OwnerRecord, token: string): boolean {
  return !!owner && owner.token === token && Number.isSafeInteger(owner.pid) && owner.pid > 0
    && owner.host === hostname() && typeof owner.startId === 'string' && owner.startId.length > 0;
}

function processStartId(pid: number): string {
  if (process.platform === 'win32') {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid process ID');
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const ticks = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`],
    { encoding: 'utf8', timeout: 2_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!/^\d+$/.test(ticks)) throw new Error('process birth identity unavailable');
    return ticks;
  }
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (!startTicks) throw new Error('process birth identity unavailable');
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + startTicks;
  }
  // No shell interpolation; timeout also bounds a stalled process inspector.
  const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', timeout: 2_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  }).trim();
  if (!start) throw new Error('process birth identity unavailable');
  return start;
}

function ownerStatus(dir: string, taskId: string, token: string): OwnerStatus {
  let owner: OwnerRecord;
  try {
    owner = JSON.parse(readFileSync(leasePath(dir, taskId, token), 'utf8')) as OwnerRecord;
    if (!validOwner(owner, token)) return 'unknown';
  } catch { return 'unknown'; }
  return processOwnerStatus(owner);
}

function processOwnerStatus(owner: OwnerRecord): OwnerStatus {
  try { process.kill(owner.pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'dead' : code === 'EPERM' ? 'alive' : 'unknown';
  }
  try { return processStartId(owner.pid) === owner.startId ? 'alive' : 'dead'; }
  catch {
    // The process may have exited between kill(0) and inspection. Recheck;
    // inspection/permission errors alone never authorize takeover.
    try { process.kill(owner.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead'; }
    return 'unknown';
  }
}

interface LifetimeTicket { owner: OwnerRecord; number: number | null }

type TicketArtifact =
  | { kind: 'missing' }
  | { kind: 'valid'; ticket: LifetimeTicket }
  | {
    kind: 'broken';
    disposition: 'broken-json' | 'invalid-owner' | 'invalid-number';
    ownerSnapshot: unknown;
  };

interface PublicLockState {
  kind: 'missing' | 'mismatch' | 'fresh' | 'stale' | 'unreadable' | 'unverifiable';
  path: string;
  token?: string;
  mtimeMs?: number;
  identity?: FileIdentity;
  directory?: boolean;
}

function readLifetimeTicket(path: string, token: string): TicketArtifact {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'broken', disposition: 'broken-json', ownerSnapshot: { unreadable: String(error) } };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return { kind: 'broken', disposition: 'broken-json', ownerSnapshot: { raw: raw.slice(0, 4_096) } }; }
  if (!parsed || typeof parsed !== 'object') {
    return { kind: 'broken', disposition: 'invalid-owner', ownerSnapshot: parsed };
  }
  const ticket = parsed as LifetimeTicket;
  if (!validOwner(ticket.owner, token)) {
    return { kind: 'broken', disposition: 'invalid-owner', ownerSnapshot: parsed };
  }
  if (ticket.number !== null && (!Number.isSafeInteger(ticket.number) || ticket.number <= 0)) {
    return { kind: 'broken', disposition: 'invalid-number', ownerSnapshot: parsed };
  }
  return { kind: 'valid', ticket };
}

function publicLockState(
  dir: string, taskId: string, token: string, staleAfterMs: number,
): PublicLockState {
  const path = join(dir, `${taskId}.lock`);
  let stat: ReturnType<typeof statSync>;
  try { stat = statSync(path); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { kind: 'missing', path }
      : { kind: 'unreadable', path };
  }
  const identity = hasStableIdentity(stat) ? { ino: stat.ino, dev: stat.dev } : undefined;
  if (!stat.isFile()) {
    return {
      kind: 'unreadable', path, mtimeMs: stat.mtimeMs, identity, directory: stat.isDirectory(),
    };
  }
  const publicToken = readPublicToken(dir, taskId);
  if (!publicToken) return { kind: 'unreadable', path, mtimeMs: stat.mtimeMs, identity };
  if (publicToken !== token) return { kind: 'mismatch', path, token: publicToken };
  try {
    return {
      kind: !identity ? 'unverifiable'
        : Date.now() - stat.mtimeMs > staleAfterMs ? 'stale' : 'fresh',
      path, token: publicToken, mtimeMs: stat.mtimeMs, identity,
    };
  } catch { return { kind: 'unreadable', path, mtimeMs: stat.mtimeMs, identity }; }
}

type StalePublicLock = PublicLockState & { kind: 'stale'; identity: FileIdentity; token: string; mtimeMs: number };
type UnreadablePublicLock = PublicLockState & { kind: 'unreadable'; identity: FileIdentity; mtimeMs: number };

function requireStalePublicLock(
  dir: string, taskId: string, token: string, staleAfterMs: number,
): StalePublicLock | undefined {
  const lock = publicLockState(dir, taskId, token, staleAfterMs);
  return lock.kind === 'stale' ? lock as StalePublicLock : undefined;
}

type RepairDisposition = 'broken-json' | 'invalid-owner' | 'invalid-number' | 'unknown-forced' | 'dead';

interface AdmissionRepairAudit {
  time: string;
  taskId: string;
  token: string;
  actor: string;
  reason: string;
  disposition: RepairDisposition;
  deathProof: boolean;
  force: boolean;
  forcedWithoutDeathProof: boolean;
  ownerSnapshot: unknown;
  publicLock: { mtimeMs: number; ino?: number; dev?: number; unreadable?: boolean; directory?: boolean } | null;
  quarantineDir: string;
}

/**
 * 回滚隔离的移动，把「没能放回原位」的残留位置报出来。
 *
 * 放回失败时绝不能静默丢弃：残留的公开锁会让活持有者的 verify() 变成
 * false —— 它自己还不知道锁已经被挪走。调用方据此 fail-closed 并把残留
 * 路径交给人工，而不是宣称「已恢复」。
 */
function rollbackQuarantinedMovesReporting(
  moves: Array<{ from: string; to: string }>,
): string[] {
  const residual: string[] = [];
  for (const { from, to } of [...moves].reverse()) {
    if (!existsSync(to)) continue;
    // 原位已被他人占据：不能覆盖，隔离区里的那份必须报给人工。
    if (existsSync(from)) { residual.push(to); continue; }
    try {
      linkSync(to, from);
      unlinkSync(to);
    } catch {
      residual.push(to);
    }
  }
  return residual;
}

/**
 * 隔离失败的结果。`residual` 列出没能放回原位的文件路径 —— 这些路径必须
 * 一路带到调用方的 `remaining` 里，否则人工无从得知活持有者的锁被挪到了哪。
 */
type QuarantineOutcome =
  | { ok: true; audit: AdmissionRepairAudit }
  | { ok: false; residual: string[] };

function quarantineAdmissionArtifacts(
  storageDir: string,
  taskId: string,
  token: string,
  disposition: RepairDisposition,
  actor: string,
  reason: string,
  ownerSnapshot: unknown,
  evidence: StalePublicLock | UnreadablePublicLock | null,
  force: boolean,
): QuarantineOutcome {
  const dir = admissionDir(storageDir);
  const quarantineDir = join(
    dir, 'quarantine', `${Date.now()}-${token}-${randomUUID()}`,
  );
  const names = [
    `${taskId}.ticket.${token}`,
    `${taskId}.lease.${token}`,
    `${taskId}.hold.${token}`,
    `${taskId}.lock`,
  ];
  const moves: Array<{ from: string; to: string }> = [];
  try {
    mkdirSync(quarantineDir, { recursive: true });
    // Move and verify the identity-bearing public lock first. Private ticket
    // and owner files are named by token and cannot identify a successor's
    // public lock on their own.
    if (evidence) {
      if (!evidence.identity) return { ok: false, residual: [] };
      const lockTo = join(quarantineDir, `${taskId}.lock`);
      renameSync(evidence.path, lockTo);
      // 簿记必须紧跟 rename：公开锁一旦被移走，就已经是「我们动过」的事实。
      // 若等到身份校验之后才记录，校验失败时 moves 为空，回滚什么也不做——
      // 继任者的新鲜锁会被永久留在隔离区，它自己的 verify() 随之变成 false，
      // 而它完全不知道锁已被挪走。历史实现（HEAD~1）就是先记录再校验。
      moves.push({ from: evidence.path, to: lockTo });
      if (existsSync(lockTo)) {
        const movedIdentity = identityOf(lockTo);
        if (!movedIdentity || movedIdentity.ino !== evidence.identity?.ino
          || movedIdentity.dev !== evidence.identity?.dev) {
          const residual = rollbackQuarantinedMovesReporting(moves);
          return { ok: false, residual: residual.length > 0 ? residual : [lockTo] };
        }
      }
      if (evidence.kind === 'stale' && readFileSync(lockTo, 'utf8').trim() !== token) {
        const residual = rollbackQuarantinedMovesReporting(moves);
        return { ok: false, residual: residual.length > 0 ? residual : [lockTo] };
      }
    }
    for (const name of evidence ? names.slice(0, -1) : names.slice(0, 3)) {
      const from = join(dir, name);
      if (!existsSync(from)) continue;
      const to = join(quarantineDir, name);
      renameSync(from, to);
      moves.push({ from, to });
    }
    const audit: AdmissionRepairAudit = {
      time: new Date().toISOString(),
      taskId, token, actor, reason, disposition,
      deathProof: disposition === 'dead',
      force,
      forcedWithoutDeathProof: force && disposition !== 'dead',
      ownerSnapshot,
      publicLock: evidence ? {
        mtimeMs: evidence.mtimeMs ?? 0,
        ino: evidence.identity?.ino,
        dev: evidence.identity?.dev,
        ...(evidence.kind === 'unreadable' ? {
          unreadable: true, directory: evidence.directory,
        } : {}),
      } : null,
      quarantineDir,
    };
    appendFileSync(
      join(storageDir, 'session-admission-repair.jsonl'),
      JSON.stringify(audit) + '\n',
      { encoding: 'utf8', flag: 'a' },
    );
    return { ok: true, audit };
  } catch {
    const residual = rollbackQuarantinedMovesReporting(moves);
    return { ok: false, residual };
  }
}

export interface AdmissionRepairOptions {
  /** Identity recorded in the persistent audit entry. */
  actor: string;
  /** Required human-readable evidence or rationale for removing an owner-less artifact. */
  reason: string;
  /** Required only when death or a stable external ownership fact cannot be proven. */
  force?: boolean;
  staleAfterMs?: number;
}

export interface AdmissionRepairResult {
  repaired: boolean;
  taskId: string;
  tokens: string[];
  reason: 'repaired' | 'confirmation-required' | 'not-found' | 'fresh-public-lock' | 'unsafe-evidence';
  disposition?: RepairDisposition;
  deathProof?: boolean;
  auditPath?: string;
  /** Admission artifacts that remain when a repair cannot safely finish. */
  remaining?: string[];
}

/**
 * Explicit, audited recovery for unusable admission-ticket artifacts.
 *
 * Broken tickets may be removed without force only when their matching public
 * lock is stale. A missing public lock leaves the ticket as the sole residual
 * artifact; it may be removed when its owner is proven dead, or explicitly
 * forced by a human. A ticket whose owner probe is unavailable must also be
 * forced, and the audit records that no death proof was obtained. Unknown
 * records remain fail-closed during normal acquisition.
 */
export function repairAdmission(
  storageDir: string,
  taskId: string,
  opts: AdmissionRepairOptions,
): AdmissionRepairResult {
  const dir = admissionDir(storageDir);
  const actor = typeof opts.actor === 'string' ? opts.actor.trim() : '';
  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : '';
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  if (!actor || !reason) return { repaired: false, taskId, tokens: [], reason: 'unsafe-evidence' };
  let names: string[];
  try { names = readdirSync(dir); } catch { return { repaired: false, taskId, tokens: [], reason: 'not-found' }; }
  const prefix = `${taskId}.ticket.`;
  const tickets = names.filter(name => name.startsWith(prefix) && /^[\w-]+$/.test(name.slice(prefix.length)));
  if (tickets.length === 0) return { repaired: false, taskId, tokens: [], reason: 'not-found' };

  const repairs: Array<{
    token: string;
    disposition: RepairDisposition;
    ownerSnapshot: unknown;
    lockEvidence: StalePublicLock | UnreadablePublicLock | null;
  }> = [];
  for (const name of tickets) {
    const token = name.slice(prefix.length);
    const artifact = readLifetimeTicket(join(dir, name), token);
    if (artifact.kind === 'missing') continue;
    const lock = publicLockState(dir, taskId, token, staleAfterMs);
    if (lock.kind === 'unverifiable') {
      return { repaired: false, taskId, tokens: [], reason: 'unsafe-evidence', remaining: tickets };
    }
    const staleLock = lock.kind === 'stale' ? lock as StalePublicLock : undefined;
    // A lock path that exists but cannot be identified must remain fail-closed;
    // it must never reach the automatic stale-lock quarantine path.
    const unreadableLock = lock.kind === 'unreadable' && lock.identity && lock.mtimeMs !== undefined
      ? lock as UnreadablePublicLock : undefined;
    if (lock.kind === 'unreadable' && !unreadableLock) {
      return { repaired: false, taskId, tokens: [], reason: 'unsafe-evidence', remaining: tickets };
    }
    if (lock.kind === 'fresh') {
      return { repaired: false, taskId, tokens: [], reason: 'fresh-public-lock', remaining: tickets };
    }
    if (lock.kind === 'mismatch') {
      return { repaired: false, taskId, tokens: [], reason: 'unsafe-evidence', remaining: tickets };
    }
    let disposition: RepairDisposition;
    let ownerSnapshot: unknown;
    if (artifact.kind === 'broken') {
      disposition = artifact.disposition;
      ownerSnapshot = artifact.ownerSnapshot;
    } else {
      const status = processOwnerStatus(artifact.ticket.owner);
      ownerSnapshot = artifact.ticket.owner;
      if (status === 'dead') disposition = 'dead';
      else if (status === 'unknown' && opts.force === true) disposition = 'unknown-forced';
      else if (status === 'unknown') return {
        repaired: false, taskId, tokens: [], reason: 'confirmation-required', remaining: tickets,
      };
      else return {
        repaired: false, taskId, tokens: [],
        reason: 'unsafe-evidence', remaining: tickets,
      };
    }
    if ((unreadableLock || (!staleLock && artifact.kind === 'broken')) && opts.force !== true) {
      return { repaired: false, taskId, tokens: [], reason: 'confirmation-required', remaining: tickets };
    }
    repairs.push({ token, disposition, ownerSnapshot, lockEvidence: staleLock ?? unreadableLock ?? null });
  }
  if (repairs.length === 0) return { repaired: false, taskId, tokens: [], reason: 'not-found' };

  const repairedTokens: string[] = [];
  let lastDisposition: RepairDisposition | undefined;
  for (const repair of repairs) {
    const outcome = quarantineAdmissionArtifacts(
      storageDir, taskId, repair.token, repair.disposition, actor, reason,
      repair.ownerSnapshot, repair.lockEvidence, opts.force === true,
    );
    if (!outcome.ok) {
      let remaining: string[];
      try {
        remaining = readdirSync(dir).filter(name => name.startsWith(`${taskId}.`)).flatMap(name => {
          try { statSync(join(dir, name)); return [name]; }
          catch { return []; }
        }).sort();
      } catch {
        remaining = tickets.filter(name => !repairedTokens.includes(name.slice(prefix.length)));
      }
      // 回滚没能放回原位的文件必须一并报出：那是活持有者的公开锁被挪走后的
      // 实际位置。漏掉它等于让人工以为「什么都没动过」。
      for (const path of outcome.residual) remaining.push(path);
      return { repaired: false, taskId, tokens: repairedTokens, reason: 'unsafe-evidence', remaining };
    }
    repairedTokens.push(repair.token);
    lastDisposition = outcome.audit.disposition;
  }
  return {
    repaired: true, taskId, tokens: repairedTokens, reason: 'repaired',
    disposition: lastDisposition, deathProof: lastDisposition === 'dead',
    auditPath: join(storageDir, 'session-admission-repair.jsonl'),
  };
}

/**
 * A non-waiting bakery doorway serializes the whole public-lock lifetime.
 * Each token publishes choosing before reading the maximum ticket, then an
 * atomic snapshot with its number. A later entrant either sees choosing (and
 * yields), sees this numbered ticket (and takes a larger number), or already
 * published its own ticket (and is ordered by number/token in the final scan).
 *
 * Ticket paths are unique and never reused. Removing a proven-dead ticket
 * cannot remove a successor, unlike renaming a shared lock path. The winner
 * holds its ticket through creation, flush, receipt and inner-lock release.
 */
function acquireLifetimeTicket(
  dir: string, taskId: string, token: string, staleAfterMs: number, observe?: AdmissionObserver,
  startId?: string, reclaimDeadOwnerImmediately = false,
): { reason: 'busy' | 'unsupported' | 'error'; held: boolean; release(): void; verify(): boolean } {
  const prefix = `${taskId}.ticket.`;
  const path = join(dir, prefix + token);
  let published = false;
  let ownIdentity: FileIdentity | undefined;
  const release = (): void => { if (published) { try { unlinkSync(path); } catch { /* Preserve inaccessible evidence. */ } published = false; } };
  const denied = (reason: 'busy' | 'unsupported' | 'error') => {
    release(); return { held: false, reason, release: () => {}, verify: () => false };
  };
  const publish = (ticket: LifetimeTicket): void => {
    const candidate = `${path}.${randomUUID()}.candidate`;
    try {
      writeFileSync(candidate, JSON.stringify(ticket), { flag: 'wx' });
      if (published) renameSync(candidate, path);
      else {
        try { linkSync(candidate, path); published = true; }
        catch (error) { throw new Error('session admission requires hard-link support: ' + String(error)); }
      }
    } finally { try { unlinkSync(candidate); } catch { /* Preserve inaccessible evidence. */ } }
  };
  const scan = (): { tickets: LifetimeTicket[]; reason?: 'busy' | 'error' } => {
    const tickets: LifetimeTicket[] = [];
    for (const name of readdirSync(dir).filter(name => name.startsWith(prefix) && /^[\w-]+$/.test(name.slice(prefix.length)))) {
      const otherToken = name.slice(prefix.length);
      if (otherToken === token) continue;
      const otherPath = join(dir, name);
      const artifact = readLifetimeTicket(otherPath, otherToken);
      if (artifact.kind === 'missing') continue;
      if (artifact.kind === 'broken') {
        if (reclaimDeadOwnerImmediately && ownerStatus(dir, taskId, otherToken) !== 'dead') {
          return { tickets, reason: 'error' };
        }
        const lock = publicLockState(dir, taskId, otherToken, staleAfterMs);
        // A malformed ticket cannot be trusted as an ordering participant. It
        // may be quarantined only when its matching public lock is also stale;
        // a fresh public lock still represents a possibly live holder.
        if (lock.kind === 'unverifiable') return { tickets, reason: 'error' };
        const staleLock = requireStalePublicLock(dir, taskId, otherToken, staleAfterMs);
        if (!staleLock) return { tickets, reason: 'error' };
        const outcome = quarantineAdmissionArtifacts(
          dirname(dir), taskId, otherToken,
          artifact.disposition, 'automatic-recovery',
          'Malformed ticket quarantined after matching public lock became stale.',
          artifact.ownerSnapshot, staleLock, false,
        );
        // 自动恢复同样不得吞掉「没能放回原位」的残留：公开锁被挪走后，
        // 活持有者的 verify() 会变成 false 而它自己不知情。
        if (!outcome.ok) return { tickets, reason: 'error' };
        continue;
      }
      const ticket = artifact.ticket;
      const status = processOwnerStatus(ticket.owner);
      if (status === 'unknown') return { tickets, reason: 'error' };
      if (status === 'dead') {
        try {
          // A stale public lock also ages its matching ticket. Older callers
          // observe/age that lock; the doorway itself may have been published
          // more recently, before the holder died.
          const publicLock = readPublicToken(dir, taskId) === otherToken ? join(dir, `${taskId}.lock`) : otherPath;
          if (!reclaimDeadOwnerImmediately
            && Date.now() - statSync(publicLock).mtimeMs <= staleAfterMs) return { tickets, reason: 'busy' };
          // Dead tickets participate in ordinary cleanup. Manual removal of
          // unprovable owners is a separate path with a durable audit record.
          unlinkSync(otherPath);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { tickets, reason: 'error' }; }
      } else tickets.push(ticket);
    }
    return { tickets };
  };
  try {
    const owner: OwnerRecord = { token, pid: process.pid, host: hostname(), startId: startId ?? processStartId(process.pid) };
    publish({ owner, number: null });
    observe?.({ phase: 'choosing', taskId, token });
    const selection = scan();
    if (selection.reason) return denied(selection.reason);
    const number = 1 + Math.max(0, ...selection.tickets.map(ticket => ticket.number ?? 0));
    if (!Number.isSafeInteger(number)) return denied('error');
    publish({ owner, number });
    observe?.({ phase: 'ticket-selected', taskId, token });
    const arrivalNumber = number;
    let arbitration = scan();
    const jitterLimitMs = 4;
    let backoffAttempt = 0;
    const deadline = performance.now() + 250;
    while (!arbitration.reason && performance.now() < deadline
      && (arbitration.tickets.some(ticket => ticket.number === null)
        || arbitration.tickets.some(ticket => ticket.number! < arrivalNumber
          || (ticket.number === arrivalNumber && ticket.owner.token < token)))) {
      // Only the short doorway waits. A suspended/reentrant choosing owner
      // causes a bounded busy result, never takeover or indefinite blocking.
      // Random jitter lets a low-number contender re-read shared state while
      // a stream of higher-number arrivals cannot extend its wait indefinitely.
      const waitMs = 1 + Math.floor(Math.random() * jitterLimitMs);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0,
        Math.min(waitMs, Math.max(0, deadline - performance.now())));
      backoffAttempt++;
      if (backoffAttempt >= 32) return denied('busy');
      arbitration = scan();
    }
    if (arbitration.reason) return denied(arbitration.reason);
    if (arbitration.tickets.some(ticket => ticket.number === null
      || ticket.number < number || (ticket.number === number && ticket.owner.token < token))) return denied('busy');
    ownIdentity = identityOf(path);
    if (!ownIdentity) return denied('error');
    return {
      held: true, reason: 'busy', release,
      verify: () => {
        const current = identityOf(path);
        return published && !!current && current.ino === ownIdentity!.ino && current.dev === ownIdentity!.dev;
      },
    };
  } catch (error) { return denied(String(error).includes('hard-link support') ? 'unsupported' : 'error'); }
}

function removeOwnerFiles(dir: string, taskId: string, token: string): void {
  for (const path of [holdPath(dir, taskId, token), leasePath(dir, taskId, token)]) {
    try { unlinkSync(path); } catch { /* Retain any inaccessible evidence. */ }
  }
}

/**
 * 尝试用「唯一临时名 + 原子 link 落位」取得占位。
 *
 * @returns 取得的占位路径与持有者私有链接；未取得时返回 undefined。
 */
function tryPlaceLock(dir: string, taskId: string, token: string, startId?: string): { lockPath: string; hold: string; lease: string } | undefined {
  const lockPath = join(dir, `${taskId}.lock`);
  const hold = holdPath(dir, taskId, token);
  const lease = leasePath(dir, taskId, token);
  const owner: OwnerRecord = { token, pid: process.pid, host: hostname(), startId: startId ?? processStartId(process.pid) };
  // 唯一临时名：不会与任何他人候选冲突，open('wx') 必然成功。
  const tmp = join(dir, `.${taskId}.${token}.candidate`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, 'wx');
    writeFileSync(fd, token);
  } catch {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 忽略 */ } }
    try { unlinkSync(tmp); } catch { /* 忽略 */ }
    throw new Error('session admission candidate creation failed');
  }
  try { closeSync(fd); } catch { /* 忽略 */ }
  let ownsLease = false;
  let ownsHold = false;
  try {
    // Publish owner identity before the public lock. A failed owner write must
    // never leave an acquired lock that another process could treat as dead.
    writeFileSync(lease, JSON.stringify(owner), { flag: 'wx' });
    ownsLease = true;
    try { linkSync(tmp, hold); ownsHold = true; }
    catch (error) { throw new Error('session admission requires hard-link support: ' + String(error)); }
    // 原子落位：link 只有一个赢家；EEXIST 说明他人已持有占位。
    linkSync(tmp, lockPath);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 忽略 */ }
    if (ownsHold) { try { unlinkSync(hold); } catch { /* Preserve evidence. */ } }
    if (ownsLease) { try { unlinkSync(lease); } catch { /* Preserve evidence. */ } }
    const code = (error as { code?: string }).code;
    if (code === 'EEXIST') return undefined;
    throw error;
  }
  try { unlinkSync(tmp); } catch { /* 忽略 */ }
  return { lockPath, hold, lease };
}

/**
 * 尝试为 taskId 取得创建准入占位。
 *
 * @param storageDir 本插件的存储根（`config.storageDir` 展开后的绝对路径）。
 * @param taskId 任务 id；占位文件名由它派生。
 * @param staleAfterMs 陈旧占位回收阈值。
 * @param reclaimDeadOwnerImmediately Only proven-dead valid owners bypass the age gate;
 *   malformed or unverifiable artifacts still require staleAfterMs before quarantine.
 */
export function acquireCreationAdmission(
  storageDir: string,
  taskId: string,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  observe?: AdmissionObserver,
  reclaimDeadOwnerImmediately = false,
): CreationAdmission {
  const dir = admissionDir(storageDir);
  const path = join(dir, `${taskId}.lock`);
  const noAdmission = (reason: 'busy' | 'unsupported' | 'error'): CreationAdmission => ({
    acquired: false, path, reason, release: () => {}, heartbeat: () => {}, verify: () => false,
  });
  try { mkdirSync(dir, { recursive: true }); } catch { return noAdmission('error'); }
  let startId: string;
  try { startId = processStartId(process.pid); } catch { return noAdmission('error'); }
  const token = randomUUID();
  const lifetime = acquireLifetimeTicket(dir, taskId, token, staleAfterMs, observe, startId, reclaimDeadOwnerImmediately);
  if (!lifetime.held) return noAdmission(lifetime.reason);
  let admission: CreationAdmission;
  try { admission = acquireUnderLifetime(storageDir, taskId, staleAfterMs, token, observe, startId, reclaimDeadOwnerImmediately); }
  catch { lifetime.release(); return noAdmission('error'); }
  if (!admission.acquired) { lifetime.release(); return admission; }
  let released = false;
  return {
    ...admission,
    verify: () => !released && lifetime.verify() && admission.verify(),
    release: () => {
      if (released) return;
      released = true;
      try { admission.release(); } finally { lifetime.release(); }
    },
  };
}

function acquireUnderLifetime(
  storageDir: string, taskId: string, staleAfterMs: number, token: string, observe?: AdmissionObserver,
  startId?: string, reclaimDeadOwnerImmediately = false,
): CreationAdmission {
  const dir = admissionDir(storageDir);
  const lockPath = join(dir, `${taskId}.lock`);
  const noAdmission = (reason: 'busy' | 'unsupported' | 'error'): CreationAdmission => ({
    acquired: false, path: lockPath, reason, release: () => {}, heartbeat: () => {}, verify: () => false,
  });
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return noAdmission('error');
  }
  purgeAdmissionLeftovers(storageDir, staleAfterMs);

  let placed: { lockPath: string; hold: string; lease: string } | undefined;
  try {
    placed = tryPlaceLock(dir, taskId, token, startId);
  } catch (error) {
    // 并发丢失占位 → 正常竞争（busy），不是环境缺陷：不得据此阻断共享卡。
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT' || code === 'EEXIST') return noAdmission('busy');
    const unsupported = String(error).includes('hard-link support');
    return noAdmission(unsupported ? 'unsupported' : 'error');
  }
  const first = placed;
  if (first) {
    return {
      acquired: true,
      path: first.lockPath,
      reason: 'busy',
      release: () => releaseByIdentity(first.lockPath, first.hold, first.lease),
      heartbeat: () => touchByIdentity(first.lockPath, first.hold),
      verify: () => sameFile(first.lockPath, first.hold),
    };
  }

  // 占位已存在：判断它是否陈旧（mtime 超阈值）。
  const observed = identityOf(lockPath);
  let stale = false;
  try {
    stale = Date.now() - statSync(lockPath).mtimeMs > staleAfterMs;
  } catch {
    return noAdmission('busy');
  }
  if ((!stale && !reclaimDeadOwnerImmediately) || !observed) return noAdmission('busy');

  // 陈旧回收前必须**证明旧持有者已死**。仅凭 mtime 判定会让「事件循环被阻塞但进程存活」
  // 的持有者被单方面易主，两个实例就会同时为同一张卡创建会话。
  const observedToken = admissionToken(storageDir, taskId);
  if (!observedToken || !/^[\w-]+$/.test(observedToken)) return noAdmission('error');
  const status = ownerStatus(dir, taskId, observedToken);
  if (status !== 'dead') return noAdmission(status === 'alive' ? 'busy' : 'error');

  observe?.({ phase: 'before-reclaim', taskId, token });

  // 陈旧回收：原子移走，再复核 inode —— 移走的必须是我们观察到的那一份。
  const quarantine = `${lockPath}.${randomUUID()}.stale`;
  try {
    renameSync(lockPath, quarantine);
    observe?.({ phase: 'after-reclaim', taskId, token });
  } catch {
    return noAdmission('busy');
  }
  const moved = identityOf(quarantine);
  if (!moved || moved.ino !== observed.ino || moved.dev !== observed.dev) {
    // 移走的是别人刚建的新占位（我们 stat 之后它被替换了）：原子放回并放弃接管。
    try {
      linkSync(quarantine, lockPath);
      unlinkSync(quarantine);
    } catch {
      // 路径已被占用 → 保留 quarantine 作为现场证据，不覆盖他人占位。
    }
    return noAdmission('busy');
  }
  // 移走的确实是陈旧占位：删掉它并建立自己的占位。
  try { unlinkSync(quarantine); } catch { /* 忽略 */ }
  removeOwnerFiles(dir, taskId, observedToken);
  try {
    placed = tryPlaceLock(dir, taskId, token, startId);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT' || code === 'EEXIST') return noAdmission('busy');
    const unsupported = String(error).includes('hard-link support');
    return noAdmission(unsupported ? 'unsupported' : 'error');
  }
  const second = placed;
  if (!second) return noAdmission('busy');
  return {
    acquired: true,
    path: second.lockPath,
    reason: 'busy',
    release: () => releaseByIdentity(second.lockPath, second.hold, second.lease),
    heartbeat: () => touchByIdentity(second.lockPath, second.hold),
    verify: () => sameFile(second.lockPath, second.hold),
  };
}

/** 占位文件是否仍然存在（诊断用）。 */
export function admissionExists(storageDir: string, taskId: string): boolean {
  return existsSync(join(admissionDir(storageDir), `${taskId}.lock`));
}

/** 读取占位内容（诊断用）。 */
export function admissionToken(storageDir: string, taskId: string): string | undefined {
  return readPublicToken(admissionDir(storageDir), taskId);
}

function readPublicToken(dir: string, taskId: string): string | undefined {
  try {
    return readFileSync(join(dir, `${taskId}.lock`), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Remove old orphan owner records only after proving that their process died. */
export function purgeAdmissionLeftovers(storageDir: string, staleAfterMs: number = DEFAULT_STALE_AFTER_MS): number {
  const dir = admissionDir(storageDir);
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      const ticketMatch = /^(.+)\.ticket\.([\w-]+)$/.exec(name);
      if (ticketMatch) {
        const [, taskId, token] = ticketMatch;
        const path = join(dir, name);
        try {
          const ticket = JSON.parse(readFileSync(path, 'utf8')) as LifetimeTicket;
          if (validOwner(ticket.owner, token!) && processOwnerStatus(ticket.owner) === 'dead'
            && admissionToken(storageDir, taskId!) !== token
            && Date.now() - statSync(path).mtimeMs > staleAfterMs) {
            unlinkSync(path); removed++;
          }
        } catch { /* Preserve unknown or inaccessible owner evidence. */ }
        continue;
      }
      const match = /^(.+)\.lease\.([\w-]+)$/.exec(name);
      if (!match) continue;
      const [, taskId, token] = match;
      const path = join(dir, name);
      // Never delete a current owner's evidence, a live owner, or an unknown
      // owner. Age gates cleanup; elapsed time alone never proves death.
      if (admissionToken(storageDir, taskId!) === token
        || ownerStatus(dir, taskId!, token!) !== 'dead') continue;
      try {
        if (Date.now() - statSync(path).mtimeMs <= staleAfterMs) continue;
        const hold = holdPath(dir, taskId!, token!);
        // Remove the identity link before the record that proves owner death.
        if (existsSync(hold)) {
          if (Date.now() - statSync(hold).mtimeMs <= staleAfterMs) continue;
          unlinkSync(hold);
          removed++;
        }
        unlinkSync(path); removed++;
      } catch { /* Preserve inaccessible evidence. */ }
    }
  } catch {
    return removed;
  }
  return removed;
}
