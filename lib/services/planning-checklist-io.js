import { randomUUID } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
const pendingWrites = new Map();
export function withPlanningChecklistWrite(ref, operation) {
    const previous = pendingWrites.get(ref);
    const writing = previous ? previous.then(operation, operation) : operation();
    pendingWrites.set(ref, writing);
    return writing.finally(() => {
        if (pendingWrites.get(ref) === writing)
            pendingWrites.delete(ref);
    });
}
export async function replaceTemporaryChecklist(ref, body, signal) {
    const staging = ref + '.' + randomUUID() + '.pending';
    try {
        await writeFile(staging, body, { encoding: 'utf8', signal, flag: 'wx', mode: 0o600 });
        signal?.throwIfAborted();
        await rename(staging, ref);
    }
    catch (error) {
        try {
            await unlink(staging);
        }
        catch (cleanupError) {
            if (cleanupError.code !== 'ENOENT') {
                throw new AggregateError([error, cleanupError], 'Temporary checklist replacement and cleanup failed');
            }
        }
        throw error;
    }
}
