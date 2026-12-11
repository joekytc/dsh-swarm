// src/services/session-tree.ts
/** 会话落盘路径与日志解码（IO 层，零新第三方依赖）。
 * 2026-10-16 实证（H1/H3）：
 *  - 会话日志是**多帧拼接** zstd（每次追加一帧）：Node 的 zstdDecompressSync 只解首帧，必须逐帧解；
 *  - 会话目录名 = 会话 id（id 经 `~HEX` 段转义）、上层分组 = cwd 的 projectKey。
 * 本文件只提供「定位 + 解码」原语；需要读某次交付尝试的调用方（如 blocked-completion-input）
 * 自行拼路径后调用 `decodeSessionLog`，读不出/超限一律返回 null，由调用方决定降级口径。 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
/** 单会话解压上限：异常巨型日志视为不可读，避免读侧被拖垮。 */
const MAX_PLAINTEXT_BYTES = 64 * 1024 * 1024;
/** 会话落盘根目录（DSH_HOME 语义与 storageDir 一致：`$DSH_HOME` 缺省 `~/.dsh`）。 */
export function defaultSessionsRoot() {
    const home = process.env.DSH_HOME?.trim();
    return join(home && home.length > 0 ? home : join(homedir(), '.dsh'), 'sessions');
}
/** cwd → 项目分组目录名（对齐宿主 `dsh-session-persistence-jsonl` 的 projectKey：
 *  路径分隔符折叠为 `-`、非 `[A-Za-z0-9._-]` 码元转 `~HEX4`、首尾各包 `--`、截断 251）。
 *  实测：`/Users/jc/Documents/awsome-dsh-plugins` → `--Users-jc-Documents-awsome-dsh-plugins--`。 */
export function sessionSlugForCwd(cwd) {
    if (!cwd)
        throw new Error('cannot encode an empty project path');
    let readable = '';
    let separatorRun = false;
    for (let i = 0; i < cwd.length; i++) {
        const code = cwd.charCodeAt(i);
        const ch = String.fromCharCode(code);
        if (ch === '/' || ch === '\\' || ch === ':') {
            if (!separatorRun)
                readable += '-';
            separatorRun = true;
        }
        else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
            readable += ch;
            separatorRun = false;
        }
        else {
            readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
            separatorRun = false;
        }
    }
    return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}
/** 会话 id → 目录名（对齐宿主 encodeSegment：非 `[A-Za-z0-9._-]` 码元转 `~HEX4`）。 */
export function encodeSessionDirName(id) {
    if (!id)
        throw new Error('cannot encode an empty session id');
    if (id === '.')
        return '~002E';
    if (id === '..')
        return '~002E~002E';
    let out = '';
    for (let i = 0; i < id.length; i++) {
        const code = id.charCodeAt(i);
        const ch = String.fromCharCode(code);
        if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch))
            out += ch;
        else
            out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
    }
    return out;
}
/** 整文件解压（多帧拼接）；能力不可用/解压失败/超限一律 null。 */
async function decodeSessionFile(file) {
    if (typeof zstdDecompressSync !== 'function')
        return null; // zstd 能力探测（Node < 22.15 无此 API）
    let buf;
    try {
        buf = await readFile(file);
    }
    catch {
        return null;
    }
    const frames = scanZstdFrames(buf);
    if (frames.length === 0)
        return null;
    const parts = [];
    let total = 0;
    for (const frame of frames) {
        let decoded;
        try {
            decoded = zstdDecompressSync(buf.subarray(frame.start, frame.end));
        }
        catch {
            return null;
        }
        total += decoded.length;
        if (total > MAX_PLAINTEXT_BYTES)
            return null;
        parts.push(decoded);
    }
    return Buffer.concat(parts).toString('utf8');
}
const ZSTD_MAGIC = 0xfd2fb528;
/** Decode one session log into plain text; unreadable or oversized logs yield null. */
export async function decodeSessionLog(file) {
    return decodeSessionFile(file);
}
/** 逐帧扫描（不依赖 Node 的多帧能力）：解析 frame header 与 block header 求帧边界，
 *  结构非法/尾部残缺即停止（已扫到的完整帧仍可用）。 */
function scanZstdFrames(buf) {
    const frames = [];
    let offset = 0;
    while (offset < buf.length) {
        const start = offset;
        if (buf.length - offset < 5)
            break;
        if (buf.readUInt32LE(offset) !== ZSTD_MAGIC)
            break;
        offset += 4;
        const descriptor = buf.readUInt8(offset);
        offset += 1;
        if ((descriptor & 24) !== 0)
            break; // 保留位非 0 → 结构非法
        const contentSizeFlag = descriptor >>> 6;
        const singleSegment = (descriptor & 32) !== 0;
        const checksum = (descriptor & 4) !== 0;
        const dictionaryFlag = descriptor & 3;
        const remainingHeader = (singleSegment ? 0 : 1) + (dictionaryFlag === 3 ? 4 : dictionaryFlag)
            + (contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag);
        if (buf.length - offset < remainingHeader)
            break;
        offset += remainingHeader;
        let torn = false;
        for (;;) {
            if (buf.length - offset < 3) {
                torn = true;
                break;
            }
            const blockHeader = buf.readUIntLE(offset, 3);
            offset += 3;
            const lastBlock = (blockHeader & 1) !== 0;
            const blockType = (blockHeader >>> 1) & 3;
            const blockSize = blockHeader >>> 3;
            if (blockType === 3) {
                torn = true;
                break;
            } // 保留块类型 → 结构非法
            const payload = blockType === 1 ? 1 : blockSize;
            if (buf.length - offset < payload) {
                torn = true;
                break;
            }
            offset += payload;
            if (lastBlock)
                break;
        }
        if (torn)
            break;
        if (checksum) {
            if (buf.length - offset < 4)
                break;
            offset += 4;
        }
        frames.push({ start, end: offset });
        if (frames.length > 100_000)
            break; // 防御：异常帧数
    }
    return frames;
}
