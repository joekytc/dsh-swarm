const PREFIX = '[checklist-contract]';
const ABS = /^(?:\/|[A-Za-z]:[\\/])/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const error = (message) => PREFIX + ' ' + message;
const failure = (...messages) => ({ ok: false, errors: messages.map(error) });
const success = (value) => ({ ok: true, value });
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const validRef = (value) => typeof value === 'string' && REF.test(value);
export function isSafeChecklistPath(value) {
    if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !ABS.test(value))
        return false;
    return !value.replaceAll('\\', '/').split('/').some((segment) => segment === '.' || segment === '..');
}
const normalizePath = (value) => value.replaceAll('\\', '/').replace(/\/+$/, '') || '/';
export function validateOpenSpecChecklistContractV1(raw) {
    if (!isObject(raw))
        return failure('contract must be an object');
    const errors = [];
    if (raw.checklistContractVersion !== 1)
        errors.push('checklistContractVersion must be 1');
    if (!isSafeChecklistPath(raw.artifactsPath))
        errors.push('artifactsPath must be an absolute safe path');
    if (!isSafeChecklistPath(raw.tasksPath))
        errors.push('tasksPath must be an absolute safe path');
    if (isSafeChecklistPath(raw.artifactsPath) && isSafeChecklistPath(raw.tasksPath) && normalizePath(raw.tasksPath) !== normalizePath(raw.artifactsPath) + '/tasks.md') {
        errors.push('tasksPath must equal artifactsPath/tasks.md');
    }
    if (errors.length)
        return { ok: false, errors: errors.map(error) };
    return success({ checklistContractVersion: 1, artifactsPath: raw.artifactsPath, tasksPath: raw.tasksPath });
}
export function parseOpenSpecChecklist(markdown) {
    if (typeof markdown !== 'string')
        return failure('markdown must be a string');
    const items = [];
    const errors = [];
    const seen = new Set();
    markdown.split(/\r?\n/).forEach((line, index) => {
        const checkbox = line.match(/^\s*[-*+]\s+\[([ xX])\]\s*/);
        const marker = line.match(/<!--\s*dsh-task:([^>]*)-->/i);
        if (!marker)
            return;
        const ref = marker[1].trim();
        if (!ref) {
            errors.push(error('line ' + (index + 1) + ' has an empty ref'));
            return;
        }
        if (!validRef(ref)) {
            errors.push(error('line ' + (index + 1) + ' has an invalid ref ' + ref));
            return;
        }
        if (seen.has(ref)) {
            errors.push(error('line ' + (index + 1) + ' has duplicate ref ' + ref));
            return;
        }
        seen.add(ref);
        if (!checkbox) {
            errors.push(error('line ' + (index + 1) + ' ref ' + ref + ' is not a checkbox'));
            return;
        }
        const beforeMarker = line.slice(checkbox[0].length, marker.index);
        const afterMarker = line.slice((marker.index ?? 0) + marker[0].length);
        const text = (beforeMarker + afterMarker).trim();
        if (!text) {
            errors.push(error('line ' + (index + 1) + ' ref ' + ref + ' has empty text'));
            return;
        }
        items.push({ ref, text, done: checkbox[1].toLowerCase() === 'x', line: index + 1 });
    });
    return errors.length ? { ok: false, errors } : success(items);
}
export function validateChecklistSnapshot(first, second) {
    const contract = typeof first === 'string' ? second : first;
    const markdown = typeof first === 'string' ? first : second;
    const contractResult = validateOpenSpecChecklistContractV1(contract);
    if (!contractResult.ok)
        return contractResult;
    return parseOpenSpecChecklist(markdown);
}
export function checklistProgress(items) {
    return {
        done: items.filter((item) => item.done).length,
        total: items.length,
        unfinished: items.filter((item) => !item.done).map((item) => item.ref),
    };
}
const DIFF_MARKER = /<!--\s*dsh-task:([^>]*)-->/i;
const DIFF_UNCHECKED = /^-\s*(?:[-*+]\s*)?\[ \]/;
const DIFF_CHECKED = /^\+\s*(?:[-*+]\s*)?\[[xX]\]/;
/** 绑定提交 diff 中从 [ ] 变为 [x] 的 ref 集合（CRLF 已归一，ref 边界精确匹配）。 */
export function flippedChecklistRefs(diff) {
    const removed = new Set();
    const added = new Set();
    for (const line of diff.replaceAll('\r\n', '\n').split('\n')) {
        if (line.startsWith('---') || line.startsWith('+++'))
            continue;
        const marker = line.match(DIFF_MARKER);
        if (!marker)
            continue;
        const ref = marker[1].trim();
        if (!validRef(ref))
            continue;
        if (DIFF_UNCHECKED.test(line))
            removed.add(ref);
        else if (DIFF_CHECKED.test(line))
            added.add(ref);
    }
    return [...added].filter((ref) => removed.has(ref));
}
const invalid = (messages) => ({ kind: 'invalid', errors: messages.map((message) => message.startsWith(PREFIX) ? message : error(message)) });
export function resolveChainChecklistContract(state, chainId) {
    const chain = state.chains.get(chainId);
    const candidates = [];
    for (const task of state.tasks.values()) {
        if (task.chainId === chainId && task.assignee === 'p' && task.mode === 'openspec' && task.status === 'done')
            candidates.push({ task, handoff: state.handoffs.get(task.id) });
    }
    if (!candidates.length) {
        return chain?.checklistContractVersion === 1
            ? invalid(['v1 checklist chain has no completed P handoff'])
            : { kind: 'legacy' };
    }
    candidates.sort((a, b) => (a.handoff?.completedAt ?? Number.POSITIVE_INFINITY) - (b.handoff?.completedAt ?? Number.POSITIVE_INFINITY) || a.task.id.localeCompare(b.task.id));
    const latest = candidates[candidates.length - 1];
    if (!latest.handoff)
        return invalid(['latest completed P handoff is missing']);
    const metadata = latest.handoff.metadata;
    if (!isObject(metadata) || !Object.prototype.hasOwnProperty.call(metadata, 'checklist_contract'))
        return invalid(['latest completed P handoff is missing checklist_contract']);
    const result = validateOpenSpecChecklistContractV1(metadata.checklist_contract);
    return result.ok ? { kind: 'v1', contract: result.value } : invalid(result.errors);
}
export const validateChecklistContract = validateOpenSpecChecklistContractV1;
export function resolveChecklistContract(input) {
    if (!isObject(input))
        return { kind: 'legacy' };
    const metadata = 'metadata' in input ? input.metadata : input;
    if (!isObject(metadata) || !Object.prototype.hasOwnProperty.call(metadata, 'checklist_contract'))
        return { kind: 'legacy' };
    const result = validateOpenSpecChecklistContractV1(metadata.checklist_contract);
    return result.ok ? { kind: 'v1', contract: result.value } : invalid(result.errors);
}
export const resolveLegacyChainContract = resolveChecklistContract;
