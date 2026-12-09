import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeSessionLog, defaultSessionsRoot, encodeSessionDirName, sessionSlugForCwd } from './session-tree.js';
const SESSION_FILE = 'session.v4.jsonl.zstd';
/** Parse a handoff out of a tool-call argument string. */
function handoffFromArguments(raw) {
    if (typeof raw !== 'string' || !raw.trim())
        return null;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return null;
    const record = parsed;
    if (typeof record['summary'] !== 'string' || !record['summary'].trim())
        return null;
    const metadata = record['metadata'];
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata))
        return null;
    // The role submits summary and metadata; the service stamps `completedAt`.
    const completedAt = typeof record['completedAt'] === 'number' && Number.isFinite(record['completedAt'])
        ? record['completedAt'] : 0;
    return {
        summary: record['summary'],
        metadata: metadata,
        completedAt,
    };
}
/**
 * Recover the last delivery attempt of a blocked card from its session log.
 *
 * A card blocked before its completion was persisted has no handoff in the
 * board state. The session log still holds the exact tool call the role made,
 * so the blocked disposition can re-run the same preflight against the same
 * delivery instead of refusing to release the card.
 */
export async function readBlockedCompletionInput(deps) {
    const sessionId = deps.sessionId.trim();
    const taskId = deps.taskId.trim();
    if (!sessionId || !taskId)
        return null;
    const root = deps.sessionsRoot ?? defaultSessionsRoot();
    const encoded = encodeSessionDirName(sessionId);
    const candidates = [];
    if (deps.cwd)
        candidates.push(join(root, sessionSlugForCwd(deps.cwd), encoded));
    candidates.push(join(root, encoded));
    // The session bucket is derived from the session working directory, which a
    // blocked card does not record. The session id is unique, so the buckets are
    // scanned instead of guessing the working directory.
    let buckets = [];
    try {
        buckets = await readdir(root, { withFileTypes: true });
    }
    catch {
        buckets = [];
    }
    for (const bucket of buckets) {
        if (!bucket.isDirectory())
            continue;
        candidates.push(join(root, bucket.name, encoded));
    }
    let text = null;
    for (const dir of candidates) {
        text = await decodeSessionLog(join(dir, SESSION_FILE));
        if (text)
            break;
    }
    if (!text)
        return null;
    let latest = null;
    for (const line of text.split('\n')) {
        if (!line.includes('kanban_complete'))
            continue;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (event.type !== 'tool/call')
            continue;
        const data = event.data;
        if (!data || data.name !== 'kanban_complete')
            continue;
        let target;
        let dryRun;
        let args;
        try {
            args = JSON.parse(String(data.arguments));
        }
        catch {
            continue;
        }
        target = args['taskId'];
        if (target !== taskId)
            continue;
        dryRun = args['dryRun'];
        // A dry run is a probe, never the delivery the card actually submitted.
        if (dryRun === true)
            continue;
        const handoff = handoffFromArguments(data.arguments);
        if (!handoff)
            continue;
        latest = handoff;
    }
    return latest;
}
