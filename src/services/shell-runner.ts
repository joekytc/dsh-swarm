// src/services/shell-runner.ts
/** Legacy TDD gate adapter: injected host execution is classified without retries.
 * `runTddCommand` keeps its historical fail-open environment outcome. Contract execution
 * consumes `shellExecFrom` directly and must fail closed when the capability is missing. */
import { open } from 'node:fs/promises';
import { classifyRunVerdict, type RunVerdict } from '../domain/run-verdict.js';
// 宿主执行服务真实类型（peerDependencies 已声明 `@deepseek-ai/dsh-shell`，见 package.json）
import type { CollectedOutput, ShellExecution, ShellExecutor } from '@deepseek-ai/dsh-shell';

export interface ShellRunOutcome extends RunVerdict {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted?: boolean;
  infrastructureError?: string | null;
  durationMs: number;
  /** 输出尾部（供 agent 自纠），默认裁到最后 2000 字符。 */
  outputTail: string;
  command: string;
  /** The host's original stream facts; outputTail is only a diagnostic projection. */
  stdout?: CollectedOutput;
  stderr?: CollectedOutput;
}

/** 注入式执行器（生产由 {@link shellExecFrom} 用 ctx.get('shell') 包装，测试用假函数）。 */
export type ShellRunExec = (req: {
  command: string; workdir: string; timeoutMs: number; stdoutMaxBytes?: number; signal?: AbortSignal;
  /** Extra environment entries for this command only; the host merges them over its own. */
  env?: Record<string, string>;
  onStarted?: (execution: Pick<ShellExecution, 'kill' | 'result'>) => Promise<void>;
}) => Promise<{
  exitCode: number | null; signal: string | null; timedOut: boolean; aborted?: boolean;
  output: string; durationMs: number; stdout?: CollectedOutput; stderr?: CollectedOutput;
  infrastructureError?: string | null;
}>;

/** 输出尾部保留长度（够 agent 一轮自纠）。 */
const DEFAULT_OUTPUT_TAIL_CHARS = 2000;
/** 溢出时从 spill 文件读取的尾部长（仅用于补全负面信号所在尾部，不整文件读）。 */
const SPILL_TAIL_BYTES = 64 * 1024;

export interface ShellRunDeps {
  /** null = 宿主 shell 执行器不可用（fail-open）。 */
  exec: ShellRunExec | null;
  timeoutMs: number;
  stdoutMaxBytes?: number;
}

export interface ShellRunInput { command: string; workdir: string; signal?: AbortSignal }

/** 跑一条命令并给判据结论（不抛异常、不重试）。 */
export async function runTddCommand(deps: ShellRunDeps, input: ShellRunInput): Promise<ShellRunOutcome> {
  const { command, workdir } = input;
  const envOutcome = (reason: string, durationMs: number, outputTail: string): ShellRunOutcome => ({
    kind: 'env', reason, exitCode: null, signal: null, timedOut: false, durationMs, outputTail, command,
  });
  if (deps.exec === null)
    return envOutcome('宿主 shell 执行器不可用，留痕放行', 0, '');
  const started = Date.now();
  try {
    const r = await deps.exec({
      command, workdir, timeoutMs: deps.timeoutMs,
      ...(deps.stdoutMaxBytes !== undefined ? { stdoutMaxBytes: deps.stdoutMaxBytes } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const output = typeof r.output === 'string' ? r.output : '';
    const verdict = classifyRunVerdict({ exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut, output });
    return {
      ...verdict, exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut,
      aborted: r.aborted ?? false, infrastructureError: r.infrastructureError ?? null,
      durationMs: r.durationMs, outputTail: tail(output, DEFAULT_OUTPUT_TAIL_CHARS), command,
      ...(r.stdout ? { stdout: r.stdout } : {}), ...(r.stderr ? { stderr: r.stderr } : {}),
    };
  } catch (err) {
    // 执行器抛错（宿主基础设施失败）不是 D 的账：归环境类，带上错误文本便于判断
    const text = errText(err);
    return envOutcome(`执行器异常（${text}），留痕放行`, Date.now() - started, tail(text, DEFAULT_OUTPUT_TAIL_CHARS));
  }
}

/** 取尾部（截断时保留最后 max 个字符；尾部才是失败摘要所在）。 */
function tail(text: string, max: number): string {
  return text.length > max ? text.slice(text.length - max) : text;
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : String(err);
}

/** 把宿主 `ShellExecutor` 包装成 {@link ShellRunExec}；`ctx.get('shell')` 缺失 → null（上层 fail-open）。
 *  执行形态：`resolve`（补默认/钳上限）→ `execute` → `result()`（前台投影）；
 *  `onExpiry:'kill'` 到点击杀，`sandboxPolicy` 用 `danger-full-access`——与 D 等价的环境，
 *  `workspace-write` 会因依赖缓存写在 workspace 外而误判 Go/Cargo/Maven/Flutter。 */
export function shellExecFrom(ctx: { get(name: string): unknown }): ShellRunExec | null {
  const shell = ctx.get('shell') as Partial<ShellExecutor> | undefined;
  if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') return null;
  return async (req) => {
    const started = Date.now();
    const spec = shell.resolve!({
      command: req.command,
      workdir: req.workdir,
      timeoutMs: req.timeoutMs,
      onExpiry: 'kill',
      ...(req.stdoutMaxBytes !== undefined ? { stdoutMaxBytes: req.stdoutMaxBytes } : {}),
      signal: req.signal,
      ...(req.env !== undefined ? { env: { ...req.env } } : {}),
      sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: req.workdir },
    });
    const execution = await shell.execute!(spec);
    try {
      await req.onStarted?.(execution);
    } catch (error) {
      execution.kill();
      await execution.result().catch(() => undefined);
      throw error;
    }
    let result;
    try {
      result = await execution.result();
    } catch (error) {
      const text = errText(error);
      return {
        exitCode: null, signal: null, timedOut: false, aborted: false,
        output: text, durationMs: Date.now() - started,
        stdout: { text: '', truncated: true }, stderr: { text: '', truncated: true },
        infrastructureError: text,
      };
    }
    const output = await joinStreams(result.stdout, result.stderr);
    return {
      exitCode: result.exitCode,
      signal: result.signal,
      timedOut: result.timedOut,
      aborted: result.aborted,
      output,
      durationMs: Date.now() - started,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
}

/** 合并 stdout/stderr：截断时优先用更长的尾部（内联 text 与 spill 尾部都是同一流的尾部）。 */
async function joinStreams(stdout: CollectedOutput | undefined, stderr: CollectedOutput | undefined): Promise<string> {
  const parts = [await collectStream(stdout), await collectStream(stderr)].filter((p) => p.length > 0);
  return parts.join('\n');
}

async function collectStream(stream: CollectedOutput | undefined): Promise<string> {
  const inline = typeof stream?.text === 'string' ? stream.text : '';
  if (!stream?.truncated || !stream.spillPath) return inline;
  const spill = await readFileTail(stream.spillPath, SPILL_TAIL_BYTES);
  return spill.length > inline.length ? spill : inline;
}

/** 读文件尾部（不整文件读）；不可读返回空串（判据退回内联 text）。 */
async function readFileTail(path: string, maxBytes: number): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    await handle.read(buf, 0, length, start);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
