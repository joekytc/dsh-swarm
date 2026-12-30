import { resolveCaller, type GetToolCaller } from './tool-caller.js';
// src/tools/ocr-review-tools.ts
/** ocr_review 工具：把 ocr CLI 三子命令（preview/rule/managed）封装为 cordis 工具，DT 评审角色工具面注册。
 * 依赖全注入可换 fake（tests），缺省用 ocr-cli 真实现。 */
import { defineTool, type ToolDefinition as ToolDef } from '@deepseek-ai/dsh-tools';
import { INSTALL_GUIDANCE, managedProviderReady, probeOcr, runOcr, type OcrRunProgress } from '../services/ocr-cli.js';
import {
  buildOcrArgs,
  exceedsReviewScope,
  OCR_SCOPE_MAX_FILES,
  OCR_SCOPE_MAX_LINES,
  parseManagedJson,
  parsePreviewJson,
  previewLineCount,
  shouldSuggestManaged,
  SUGGEST_MANAGED_FILES,
  type OcrSub,
} from '../domain/ocr-review.js';

/** 托管未配置时的降级引导：不改道执行，交还调用方决策。 */
const MANAGED_FALLBACK_TEXT = '托管模式未配置 LLM——本次按委托模式执行：改调 sub=\'preview\' 获取评审范围后自行评审'
  + '（如需启用托管：GUI 配置面板「评审引擎（ocr）」卡选好提供方/模型后点「应用到 ocr」）';

/** 降级链路：无 CLI / 未配置托管时 DT 的固定执行顺序。 */
const DEGRADED_TEXT = '；OCR 能力降级，按 preview → rule → diff 顺序执行：'
  + "先调 sub='preview' 拿评审范围，再对目标文件调 sub='rule' 取规则组，最后基于 diff 自行评审。";
const INDEPENDENT_REVIEW = 'OCR 未执行或失败；根据批准目标、git diff、源码调用链及真实 TDD/测试证据独立审查，记录实际依据；证据不足不得自动通过。';

const SUBS: readonly string[] = ['preview', 'rule', 'managed'];

const MANAGED_TIMEOUT_MS = 8 * 60 * 1000;
const DELEGATE_TIMEOUT_MS = 2 * 60 * 1000;
const LOCK_TTL_MS = 15 * 60 * 1000;
const WATCHDOG_MS = 3 * 60 * 1000;
const WATCHDOG_TICK_MS = 30 * 1000;

/** 可注入时钟：并发锁 TTL 与看门狗测试不真实等待。 */
export interface OcrToolClock {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const SYSTEM_CLOCK: OcrToolClock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

interface OcrLockEntry {
  startedAt: number;
  token: number;
}

export interface OcrProgressEvent {
  type: 'tool/progress';
  tool: 'ocr_review';
  sub: string;
  repo: string;
  elapsedMs: number;
  filesRead: number;
  requests: number;
  bytes: number;
}

const SHARED_LOCKS = new Map<string, OcrLockEntry>();
let lockSeq = 0;

function acquireLock(
  locks: Map<string, OcrLockEntry>,
  key: string,
  now: number,
  ttlMs: number,
): { status: 'running'; startedAt: number } | { status: 'acquired'; release: () => void } {
  const existing = locks.get(key);
  if (existing && now - existing.startedAt < ttlMs) return { status: 'running', startedAt: existing.startedAt };
  const entry: OcrLockEntry = { startedAt: now, token: ++lockSeq };
  locks.set(key, entry);
  return {
    status: 'acquired',
    release: () => {
      if (locks.get(key)?.token === entry.token) locks.delete(key);
    },
  };
}

const lockKey = (repo: string, args: { sub: string; commit?: string; from?: string; to?: string; paths?: string[] }): string =>
  JSON.stringify([repo, args.sub, args.sub === 'rule' ? [...new Set(args.paths)].sort()
    : args.commit ? ['commit', args.commit] : ['range', args.from ?? '', args.to ?? 'HEAD']]);

const degradedResult = (reason: string, guidance: string, next = ['preview', 'rule', 'diff']): string => JSON.stringify({
  status: 'degraded',
  reason,
  next,
  guidance,
});

/** 会话工作目录读取（官方链路 ToolRunContext.agent → Agent.session → Session.header.cwd，
 *  dsh-session SessionHeader.cwd = "Absolute working directory the session was created in"）。
 *  主会话/独立评审 = 用户打开的工作区（仓库目录）；链上角色会话 = agent-runner 创建时的
 *  meta.cwd（chain.workspaceDir）。鸭子类型读取，取不到返回 undefined。 */
function sessionCwdOf(agent: unknown): string | undefined {
  const a = agent as { session?: { header?: { cwd?: unknown } } } | undefined;
  const cwd = a?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined;
}

/** 构造 ocr_review 工具定义（defineTool 返回形态，与 kanban-tools 一致）。
 *  deps.cwd = bound primary delivery worktree（DT）或测试显式目录；生产由角色装配
 *  从父 D anchor 解析。优先级：repo 参数 → deps.cwd → 会话 header.cwd；绝不回退插件进程 cwd。 */
export function buildOcrReviewTool(deps: {
  runOcrFn?: typeof runOcr;
  probeFn?: typeof probeOcr;
  managedReadyFn?: typeof managedProviderReady;
  cwd?: () => string;
  deliveryRange?: (repo: string) => { from: string; to: string } | undefined;
  getCaller?: GetToolCaller;
  clock?: OcrToolClock;
  locks?: Map<string, OcrLockEntry>;
  lockTtlMs?: number;
  watchdogMs?: number;
  emitProgress?: (event: OcrProgressEvent) => void;
  commentTask?: (taskId: string, body: string) => Promise<void>;
  /** 能力快照的任务期 ocr.mode；undefined = 旧链，按 managed 处理。 */
  ocrMode?: (taskId?: string) => 'managed' | 'degraded' | undefined | Promise<'managed' | 'degraded' | undefined>;
}): ToolDef {
  const runOcrFn = deps.runOcrFn ?? runOcr;
  const probeFn = deps.probeFn ?? probeOcr;
  const managedReadyFn = deps.managedReadyFn ?? managedProviderReady;
  const clock = deps.clock ?? SYSTEM_CLOCK;
  const locks = deps.locks ?? SHARED_LOCKS;
  const lockTtlMs = deps.lockTtlMs ?? LOCK_TTL_MS;
  const watchdogMs = deps.watchdogMs ?? WATCHDOG_MS;
  return defineTool({
    name: 'ocr_review',
    description: 'Review code changes via the ocr CLI. Three subcommands: '
      + "'preview' — first step of delegated review; lists reviewable files and branch metadata "
      + '(JSON output: mode/files/excluded/mergeBase) so you can review them yourself; '
      + "'rule' — batch-fetch review rule groups for the file paths returned by preview; "
      + "'managed' — full hosted review where ocr uses its own configured LLM and returns normalized findings JSON "
      + '(requires prior wiring: ocr config provider=dsh-managed). '
      + "Start with 'preview' to scope the review. Omit refs for the bound delivery range. Check excluded paths independently against the approved diff and evidence. Prefer 'managed' for large change sets when the managed provider is configured.",
    parameters: {
      sub: { type: 'string', required: true, description: "'preview' | 'rule' | 'managed'" },
      repo: { type: 'string', description: '目标仓库或其交付 worktree 的绝对路径；缺省用当前 DT 的主交付 worktree，其次用会话工作目录。评审附加仓或临时 clone 时必须显式传' },
      from: { type: 'string', description: 'base 分支/引用（range 模式）' },
      to: { type: 'string', description: '目标分支/引用（range 模式，默认 HEAD）' },
      commit: { type: 'string', description: '单次提交审查' },
      paths: { type: 'array', items: { type: 'string' }, description: 'rule 子命令的文件路径列表' },
      background: { type: 'string', description: '业务上下文，托管评审时提升评审质量' },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute(
      args: { sub: string; repo?: string; from?: string; to?: string; commit?: string; paths?: string[]; background?: string },
      exec?: { agent?: unknown; signal?: AbortSignal },
    ): Promise<string> {
      const caller = deps.getCaller?.(exec) ?? (exec === undefined ? { actor: 'dt' } : resolveCaller(exec));
      if (caller.actor !== 'human' && caller.actor !== 'dt') throw new Error('permission denied: ocr_review');
      const mode = await deps.ocrMode?.(caller.boundTaskId);
      // 显式目标仓库优先；DT 主交付锚点优先于链工作区 session cwd。
      const repo = args.repo?.trim() || deps.cwd?.()?.trim() || sessionCwdOf(exec?.agent) || '';
      if (caller.actor === 'dt' && args.sub === 'preview' && !args.commit && !args.from && !args.to) {
        const range = deps.deliveryRange?.(repo);
        if (range) args = { ...args, ...range };
      }
      const probe = await probeFn(repo ? { cwd: repo } : {});
      if (!probe.installed) return degradedResult('ocr-not-installed', INSTALL_GUIDANCE + '；' + INDEPENDENT_REVIEW, ['diff']);
      if (args.sub === 'managed' && mode === 'degraded') return degradedResult('capability-degraded', DEGRADED_TEXT);
      if (args.sub === 'managed' && !managedReadyFn()) {
        return degradedResult('managed-not-configured', MANAGED_FALLBACK_TEXT + DEGRADED_TEXT);
      }
      if (!SUBS.includes(args.sub)) throw new Error(`ocr_review: invalid sub '${args.sub}' (expected 'preview' | 'rule' | 'managed')`);
      if (args.sub === 'rule' && (!args.paths || args.paths.length === 0)) throw new Error("ocr_review: sub='rule' requires non-empty paths (file path list)");
      if (args.sub === 'managed' && !args.commit && !args.from) throw new Error("ocr_review: sub='managed' requires commit or from (base ref)");
      // 目标仓库：显式 repo（附加仓/临时 clone）→ 主交付锚点 → 当前会话工作目录；
      // 都没有则 fail-loud，绝不隐式兜底插件进程 cwd。
      if (!repo) throw new Error('ocr_review: 无法确定目标仓库——请显式传 repo=<仓库绝对路径>（当前会话未记录工作目录）');

      const key = lockKey(repo, args);
      const lock = acquireLock(locks, key, clock.now(), lockTtlMs);
      if (lock.status === 'running') {
        return JSON.stringify({
          status: 'running',
          sub: args.sub,
          repo,
          startedAt: lock.startedAt,
          message: '同范围评审进行中，请等待当前调用完成后再试',
        });
      }

      const controller = new AbortController();
      const onOuterAbort = () => controller.abort();
      exec?.signal?.addEventListener('abort', onOuterAbort, { once: true });
      if (exec?.signal?.aborted) controller.abort();

      const startedAt = clock.now();
      let lastActivity = startedAt;
      let lastFiles = 0;
      let lastRequests = 0;
      let lastBytes = 0;
      let elapsedMs = 0;
      let activeSub = args.sub;
      let timedOut = false;

      const onProgress = (p: OcrRunProgress) => {
        elapsedMs = p.elapsedMs;
        if (p.filesRead !== lastFiles || p.requests !== lastRequests || p.bytes !== lastBytes) {
          lastFiles = p.filesRead;
          lastRequests = p.requests;
          lastBytes = p.bytes;
          lastActivity = clock.now();
        }
        deps.emitProgress?.({
          type: 'tool/progress',
          tool: 'ocr_review',
          sub: activeSub,
          repo,
          elapsedMs: p.elapsedMs,
          filesRead: p.filesRead,
          requests: p.requests,
          bytes: p.bytes,
        });
      };
      const watchdog = clock.setInterval(() => {
        if (clock.now() - lastActivity >= watchdogMs) {
          timedOut = true;
          controller.abort();
        }
      }, WATCHDOG_TICK_MS);

      const cancelled = async (): Promise<string> => {
        const out: Record<string, unknown> = {
          status: 'cancelled',
          sub: args.sub,
          repo,
          elapsedMs: elapsedMs || clock.now() - startedAt,
        };
        if (!caller.boundTaskId) {
          out['commentSkipped'] = 'no-task-context';
        } else if (!deps.commentTask) {
          out['commentSkipped'] = 'no-comment-channel';
        } else {
          try {
            await deps.commentTask(
              caller.boundTaskId,
              `[ocr-cancel] ocr_review sub=${args.sub} 已取消（repo=${repo}，from=${args.from ?? '-'} to=${args.to ?? args.commit ?? 'HEAD'}，耗时 ${String(out['elapsedMs'])}ms）`,
            );
            out['commented'] = true;
          } catch (e) {
            out['commentError'] = e instanceof Error ? e.message : String(e);
          }
        }
        return JSON.stringify(out);
      };

      try {
        if (args.sub === 'managed') {
          activeSub = 'preview';
          const gate = await runOcrFn(
            buildOcrArgs('preview', { repo, from: args.from, to: args.to, commit: args.commit }),
            { cwd: repo, timeoutMs: DELEGATE_TIMEOUT_MS, signal: controller.signal, onProgress },
          );
          if (timedOut) return JSON.stringify({ status: 'timeout', reason: 'no-progress-3min', sub: args.sub, repo, guidance: INDEPENDENT_REVIEW, next: ['diff'] });
          if (gate.status === 'cancelled') return await cancelled();
          if (gate.error) return degradedResult('preview-failed', `OCR preview failed: ${gate.error}. ${INDEPENDENT_REVIEW}`, ['diff']);
          const preview = parsePreviewJson(gate.stdout);
          if (!preview.files.length || preview.files.some(file => !file.path.trim())) {
            return JSON.stringify({ status: 'degraded', reason: 'no-reviewable-scope', excluded: preview.excluded,
              next: ['diff'], guidance: INDEPENDENT_REVIEW });
          }
          const lines = previewLineCount(gate.stdout);
          if (exceedsReviewScope(preview.files.length, lines)) {
            return JSON.stringify({
              status: 'scope-too-large',
              sub: args.sub,
              repo,
              fileCount: preview.files.length,
              lines,
              limits: { files: OCR_SCOPE_MAX_FILES, lines: OCR_SCOPE_MAX_LINES },
              files: preview.files.slice(0, OCR_SCOPE_MAX_FILES),
              suggestion: `评审范围过大（${preview.files.length} 文件 / ${lines} 行，上限 ${OCR_SCOPE_MAX_FILES} 文件 / ${OCR_SCOPE_MAX_LINES} 行）：`
                + `已返回前 ${OCR_SCOPE_MAX_FILES} 个文件；请按目录或单个 commit 缩小范围后重试 managed，或先按 preview 结果逐文件评审。`,
            });
          }
          activeSub = args.sub;
        }
        // 托管评审走 ocr 自带 LLM，超时须大于 preview/rule 的本地 git 操作
        const timeoutMs = args.sub === 'managed' ? MANAGED_TIMEOUT_MS : DELEGATE_TIMEOUT_MS;
        const res = await runOcrFn(
          buildOcrArgs(args.sub as OcrSub, { repo, from: args.from, to: args.to, commit: args.commit, paths: args.paths, background: args.background }),
          { cwd: repo, timeoutMs, signal: controller.signal, onProgress },
        );
        if (timedOut) return JSON.stringify({ status: 'timeout', reason: 'no-progress-3min', sub: args.sub, repo, guidance: INDEPENDENT_REVIEW, next: ['diff'] });
        if (res.status === 'cancelled') return await cancelled();
        // 失败不抛错：结果附 error 摘要（error + stderr 前 500 字符），模型拿得到部分结果与原因后自行降级/重试
        const errSummary = res.error ? `${res.error} ${res.stderr.slice(0, 500)}`.trim() : '';
        if (args.sub === 'preview') {
          const preview = parsePreviewJson(res.stdout);
          const errorPart = errSummary ? { error: errSummary, guidance: INDEPENDENT_REVIEW }
            : !preview.files.length ? { status: 'degraded', reason: 'no-reviewable-scope', next: ['diff'], guidance: INDEPENDENT_REVIEW }
            : {};
          if (shouldSuggestManaged(preview.files.length)) {
            return JSON.stringify({ ...preview, ...errorPart, suggestion: `文件较多（N>${SUGGEST_MANAGED_FILES}），可在配置面板切换托管模式` });
          }
          return JSON.stringify({ ...preview, ...errorPart });
        }
        if (args.sub === 'rule') {
          if (errSummary) return JSON.stringify({ error: errSummary, guidance: INDEPENDENT_REVIEW });
          return res.stdout.slice(0, 8000);
        }
        const report = parseManagedJson(res.stdout);
        if (report.status !== 'completed') return JSON.stringify({ ...report, ...(res.error ? { message: res.error } : {}), guidance: INDEPENDENT_REVIEW });
        return JSON.stringify(report);
      } finally {
        clock.clearInterval(watchdog);
        exec?.signal?.removeEventListener('abort', onOuterAbort);
        lock.release();
      }
    },
  });
}
