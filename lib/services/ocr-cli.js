// src/services/ocr-cli.ts
/** ocr CLI runner（@alibaba-group/open-code-review 命令行）：二进制定位、探活、执行与托管 provider 配置。
 * 踩坑警告：插件进程 PATH 常缺 npm 全局 bin 目录，不能裸依赖 PATH 找 ocr（社区方案踩过）——
 * 故按常见 npm 全局 bin 目录逐个探测并进程内缓存定位结果。 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
export const OCR_PACKAGE = '@alibaba-group/open-code-review';
export const OCR_PACKAGE_VERSION = '1.13.1';
export const OCR_MANAGED_PROVIDER_NAME = 'dsh-managed';
export const INSTALL_GUIDANCE = [
    `未检测到 ocr CLI（${OCR_PACKAGE}@${OCR_PACKAGE_VERSION}）。`,
    `推荐在目标仓库经用户同意后项目本地安装：\`npm install --save-dev ${OCR_PACKAGE}@${OCR_PACKAGE_VERSION}\`。`,
    `也可点击 GUI 配置面板「安装 ocr」按钮，安装固定版本全局 CLI 作为兼容回退。`,
    '安装后执行 `ocr --version` 验证。',
    '托管模式下 ocr 的模型 provider 由本插件统一接管配置，无需手工登录。',
].join('');
const DEFAULT_TIMERS = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
};
const MAX_OUTPUT_CHARS = 64 * 1024 * 1024;
const BIN_NAME = 'ocr';
/** 版本号分段数值比较（升序）：'v22.22.2' 与 'v9.1.0' 字符串比较会错序，必须逐段转数字。 */
function versionAsc(a, b) {
    const pa = a.replace(/^v/, '').split('.');
    const pb = b.replace(/^v/, '').split('.');
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
        if (d !== 0)
            return d;
    }
    return 0;
}
/** Search PATH, common Node install locations, and npm's per-user Windows global prefix. */
const scanBinDirs = (home, env, platform = process.platform) => {
    const dirs = (env.PATH ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
    if (platform === 'win32') {
        const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
        const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming');
        dirs.push(npmPrefix || join(appData, 'npm'));
        return [...new Set(dirs)];
    }
    const nvmRoot = join(home, '.nvm', 'versions', 'node');
    try {
        for (const v of readdirSync(nvmRoot).sort(versionAsc).reverse())
            dirs.push(join(nvmRoot, v, 'bin'));
    }
    catch { /* 无 nvm 目录：跳过 */ }
    dirs.push(join(home, '.nvm', 'current', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'));
    return dirs;
};
/** Keep a process-local cache per home/platform and recheck existence in case the shim was removed. */
let cached = null;
function windowsBinCandidates(base) {
    const extension = extname(base).toLowerCase();
    if (extension === '.exe' || extension === '.cmd' || extension === '.ps1')
        return [base];
    return [`${base}.exe`, `${base}.cmd`, `${base}.ps1`, base];
}
function findExistingBin(base, platform) {
    const candidates = platform === 'win32' ? windowsBinCandidates(base) : [base];
    return candidates.find(candidate => {
        if (!existsSync(candidate))
            return false;
        try {
            return statSync(candidate).isFile();
        }
        catch {
            return false;
        }
    }) ?? null;
}
function resolveWindowsOverride(value, dirs) {
    const hasPath = isAbsolute(value) || value.includes('/') || value.includes('\\');
    const bases = hasPath ? [value] : dirs.map(dir => join(dir, value));
    for (const base of bases) {
        const found = findExistingBin(base, 'win32');
        if (found)
            return found;
    }
    return value;
}
function packageBinPath(packageRoot) {
    try {
        const metadata = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
        if (metadata.name !== OCR_PACKAGE)
            return null;
        const bin = typeof metadata.bin === 'string'
            ? metadata.bin
            : typeof metadata.bin === 'object' && metadata.bin !== null && !Array.isArray(metadata.bin)
                ? metadata.bin[BIN_NAME]
                : null;
        if (typeof bin !== 'string' || !bin.trim())
            return null;
        const root = resolve(packageRoot);
        const entry = resolve(root, bin);
        const relativeEntry = relative(root, entry);
        if (!relativeEntry || relativeEntry === '..' || relativeEntry.startsWith(`..${sep}`) || isAbsolute(relativeEntry))
            return null;
        return existsSync(entry) ? entry : null;
    }
    catch {
        return null;
    }
}
function resolveWindowsPackageBin(binPath, cwd) {
    const packageParts = OCR_PACKAGE.split('/');
    const binDir = dirname(binPath);
    const roots = new Set();
    if (cwd)
        roots.add(join(cwd, 'node_modules', ...packageParts));
    // npm global prefix: <prefix>/ocr.cmd + <prefix>/node_modules/@scope/package.
    roots.add(join(binDir, 'node_modules', ...packageParts));
    // npm local .bin shim: <repo>/node_modules/.bin/ocr.cmd + <repo>/node_modules/@scope/package.
    roots.add(resolve(binDir, '..', ...packageParts));
    for (const root of roots) {
        const entry = packageBinPath(root);
        if (entry)
            return entry;
    }
    return null;
}
function resolveInvocation(binPath, deps = {}, cwd = deps.cwd) {
    const platform = deps.platform ?? process.platform;
    if (platform !== 'win32')
        return { command: binPath, argsPrefix: [] };
    if (/\.exe$/i.test(binPath))
        return { command: binPath, argsPrefix: [] };
    if (/\.m?js$/i.test(binPath))
        return { command: process.execPath, argsPrefix: [binPath] };
    const entry = resolveWindowsPackageBin(binPath, cwd);
    // Execute npm's declared Node entry directly. Never launch a .cmd through shell:true:
    // OCR args include repo paths, review context, and managed-provider values.
    return entry ? { command: process.execPath, argsPrefix: [entry] } : null;
}
function resolveBin(deps = {}, cwd = deps.cwd) {
    const env = deps.env ?? process.env;
    const platform = deps.platform ?? process.platform;
    const fromEnv = env.OCR_OCR_BIN;
    if (fromEnv) {
        if (platform !== 'win32')
            return fromEnv;
        const home = deps.homedirFn ? deps.homedirFn() : homedir();
        return resolveWindowsOverride(fromEnv, scanBinDirs(home, env, platform)); // Explicit override; do not cache.
    }
    // A repo-local install belongs to this task's target project and must win over a cached global CLI.
    const localBin = cwd ? join(cwd, 'node_modules', '.bin', BIN_NAME) : null;
    const local = localBin ? findExistingBin(localBin, platform) : null;
    if (local)
        return local;
    const home = deps.homedirFn ? deps.homedirFn() : homedir();
    const dirs = scanBinDirs(home, env, platform);
    if (cached && cached.homedir === home && cached.platform === platform && existsSync(cached.binPath))
        return cached.binPath;
    for (const dir of dirs) {
        const candidate = findExistingBin(join(dir, BIN_NAME), platform);
        if (candidate) {
            cached = { homedir: home, platform, binPath: candidate };
            return candidate;
        }
    }
    return null; // 未命中不缓存，留待下次重扫
}
export async function probeOcr(deps = {}) {
    const binPath = resolveBin(deps, deps.cwd);
    if (!binPath)
        return { installed: false, version: '', binPath: null };
    const invocation = resolveInvocation(binPath, deps, deps.cwd);
    if (!invocation)
        return { installed: false, version: '', binPath };
    try {
        const run = promisify(deps.execFileFn ?? execFile);
        // 始终传 options 对象：保持 (bin, args, opts, cb) 四参调用形态，promisify 包装的回调式 fake/真实现均兼容
        const { stdout } = await run(invocation.command, [...invocation.argsPrefix, '--version'], {
            timeout: deps.versionTimeoutMs ?? 5_000,
            windowsHide: (deps.platform ?? process.platform) === 'win32',
        });
        return { installed: true, version: stdout.split('\n')[0].trim(), binPath };
    }
    catch {
        // 探活失败（含 ENOENT）：定位结果仍保留，供上层展示/诊断
        return { installed: false, version: '', binPath };
    }
}
/** Run OCR and terminate its process group/tree on abort or timeout; cancellation returns a result instead of throwing. */
export async function runOcr(args, opts, deps = {}) {
    const binPath = resolveBin(deps, opts.cwd);
    if (!binPath)
        return { stdout: '', stderr: INSTALL_GUIDANCE, error: 'ocr-not-installed' };
    const platform = deps.platform ?? process.platform;
    const invocation = resolveInvocation(binPath, deps, opts.cwd);
    if (!invocation) {
        return {
            stdout: '',
            stderr: 'Windows OCR npm shim was found, but its package entry point could not be resolved safely.',
            error: 'ocr-launcher-unavailable',
        };
    }
    if (opts.signal?.aborted)
        return { stdout: '', stderr: '', status: 'cancelled' };
    const timers = deps.timers ?? DEFAULT_TIMERS;
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const startedAt = Date.now();
    return new Promise((resolve) => {
        const stdoutChunks = [];
        const stderrChunks = [];
        const files = new Set();
        let requests = 0;
        let bytes = 0;
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let killTimer;
        let progressTimer;
        let timeoutTimer;
        const spawnFn = deps.spawnFn ?? spawn;
        const child = spawnFn(invocation.command, [...invocation.argsPrefix, ...args], {
            cwd: opts.cwd,
            detached: platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env: deps.env ?? process.env,
        });
        const output = () => ({ stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') });
        const finish = (result) => {
            if (settled)
                return;
            settled = true;
            timers.clearTimeout(killTimer);
            timers.clearTimeout(timeoutTimer);
            timers.clearInterval(progressTimer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };
        const killGroup = (signal) => {
            const pid = child.pid;
            if (!pid)
                return;
            if (platform === 'win32') {
                const fallback = () => {
                    try {
                        if (deps.killFn)
                            deps.killFn(pid, signal);
                        else
                            child.kill(signal);
                    }
                    catch { /* process already exited */ }
                };
                if (deps.killTreeFn) {
                    try {
                        deps.killTreeFn(pid);
                    }
                    catch {
                        fallback();
                    }
                }
                else {
                    killWindowsProcessTree(pid, fallback);
                }
                return;
            }
            try {
                (deps.killFn ?? process.kill)(-pid, signal);
            }
            catch { /* 进程已退出 */ }
        };
        const onAbort = () => {
            killGroup('SIGTERM');
            if (!child.pid) {
                finish({ ...output(), status: 'cancelled' });
                return;
            }
            killTimer = timers.setTimeout(() => {
                killGroup('SIGKILL');
                finish({ ...output(), status: 'cancelled' });
            }, 2_000);
        };
        const collect = (stream, text) => {
            bytes += Buffer.byteLength(text);
            if (stream === 'stdout' && stdoutBytes < MAX_OUTPUT_CHARS) {
                stdoutChunks.push(text);
                stdoutBytes += text.length;
            }
            else if (stream === 'stderr' && stderrBytes < MAX_OUTPUT_CHARS) {
                stderrChunks.push(text);
                stderrBytes += text.length;
            }
            for (const m of text.matchAll(/request_no["']?\s*[:=]\s*(\d+)/gi))
                requests = Math.max(requests, Number(m[1]));
            for (const m of text.matchAll(/file_read[^\n]*?([\w@./-]+\.[A-Za-z0-9]+)/g))
                files.add(m[1]);
        };
        child.stdout?.on('data', (chunk) => collect('stdout', String(chunk)));
        child.stderr?.on('data', (chunk) => collect('stderr', String(chunk)));
        child.on('error', (err) => finish({ ...output(), error: err.message }));
        child.on('close', (code, signal) => {
            if (opts.signal?.aborted) {
                finish({ ...output(), status: 'cancelled' });
                return;
            }
            if (code === 0) {
                finish(output());
                return;
            }
            finish({
                ...output(),
                error: code === null ? `ocr terminated by ${signal ?? 'signal'}` : `ocr exited with code ${code}`,
            });
        });
        if (opts.onProgress) {
            const report = opts.onProgress;
            progressTimer = timers.setInterval(() => {
                report({ filesRead: files.size, requests, elapsedMs: Date.now() - startedAt, bytes });
            }, opts.progressMs ?? 30_000);
        }
        timeoutTimer = timers.setTimeout(() => {
            killGroup('SIGKILL');
            finish({ ...output(), error: `ocr timed out after ${timeoutMs}ms` });
        }, timeoutMs);
        opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
}
/** Windows OCR launchers start a Node wrapper which starts native OCR; kill that process tree on timeout/cancel. */
function killWindowsProcessTree(pid, fallback) {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT;
    const taskkill = systemRoot ? join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    let child;
    try {
        child = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
    catch {
        fallback();
        return;
    }
    let settled = false;
    const failed = () => {
        if (settled)
            return;
        settled = true;
        fallback();
    };
    child.once('error', failed);
    child.once('close', code => {
        if (settled)
            return;
        settled = true;
        if (code !== 0)
            fallback();
    });
}
/** 托管就绪探测：provider 为 dsh-managed 且模型非空。
 * 踩坑：`ocr config set model <m>` 的落盘位置随当前 provider 类型分流——内置 provider 写顶层
 * `model`，自定义 provider（本插件的 dsh-managed）写 `custom_providers.dsh-managed.model`
 * （沙箱 HOME 实测）。只读顶层 model 会把已接好的托管配置判成未就绪，工具层随即返回
 * 「托管模式未配置 LLM」而永不真正调用 `ocr review`（两处都算就绪）。 */
export function managedProviderReady(deps = {}) {
    try {
        const home = deps.homedirFn ? deps.homedirFn() : homedir();
        const cfg = JSON.parse(readFileSync(join(home, '.opencodereview', 'config.json'), 'utf8'));
        if (cfg.provider !== OCR_MANAGED_PROVIDER_NAME)
            return false;
        const top = typeof cfg.model === 'string' ? cfg.model : '';
        const nested = cfg.custom_providers?.[OCR_MANAGED_PROVIDER_NAME]?.model;
        return (top || (typeof nested === 'string' ? nested : '')).length > 0;
    }
    catch {
        return false; // 文件不存在/解析失败/字段缺失一律视为未就绪
    }
}
export async function wireManagedProvider(a, deps = {}) {
    // ocr 官方非交互配置：五组 config set 按序写入自定义 provider
    const steps = [
        ['provider', ['config', 'set', 'provider', OCR_MANAGED_PROVIDER_NAME]],
        ['model', ['config', 'set', 'model', a.model]],
        ['providers.dsh-managed.url', ['config', 'set', 'providers.dsh-managed.url', a.baseUrl]],
        ['providers.dsh-managed.protocol', ['config', 'set', 'providers.dsh-managed.protocol', a.protocol]],
        ['providers.dsh-managed.api_key', ['config', 'set', 'providers.dsh-managed.api_key', a.apiKey]],
    ];
    const home = deps.homedirFn ? deps.homedirFn() : homedir();
    for (const [name, args] of steps) {
        const r = await runOcr(args, { cwd: home, timeoutMs: 120_000 }, deps);
        if (r.error)
            return { ok: false, log: `config set ${name} 失败: ${r.error} ${r.stderr.slice(0, 500)}`.trim() };
    }
    return { ok: true, log: 'ocr managed provider wired: dsh-managed' };
}
