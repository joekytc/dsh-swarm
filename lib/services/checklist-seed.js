import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parseOpenSpecChecklist, resolveChainChecklistContract } from '../domain/openspec-checklist.js';
function inside(root, path) {
    const rel = relative(root, path);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}
function fail(detail) {
    throw new Error('checklist-seed: ' + detail + '; restore the approved checklist or remove the conflicting execution copy, then retry');
}
async function inspectPath(root, path) {
    if (!inside(root, path))
        fail('path lies outside its approved directory: ' + path);
    if (await realpath(root) !== root)
        fail('checklist root changed: ' + root);
    let current = root;
    for (const segment of relative(root, path).split(sep).filter(Boolean)) {
        current = join(current, segment);
        try {
            const stat = await lstat(current);
            if (stat.isSymbolicLink())
                fail('symbolic link in checklist path: ' + current);
            if (current === path && (!stat.isFile() || stat.nlink !== 1))
                fail('checklist must be an independent regular file: ' + current);
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return;
            throw error;
        }
    }
}
/** Copy the approved P checklist only after every D delivery anchor is bound. */
export async function seedDeliveryChecklists(input) {
    const chain = input.state.chains.get(input.chainId);
    if (!chain || chain.checklistContractVersion !== 1)
        return;
    const resolved = resolveChainChecklistContract(input.state, input.chainId);
    if (resolved.kind !== 'v1')
        fail('approved P checklist contract is missing or invalid');
    if (!chain.workspaceDir || !isAbsolute(chain.workspaceDir))
        fail('chain workspace is missing');
    if (input.signal?.aborted)
        fail('delivery preparation was cancelled');
    const workspace = await realpath(chain.workspaceDir);
    const source = join(workspace, relative(chain.workspaceDir, resolved.contract.tasksPath));
    if (!inside(workspace, source) || source === workspace)
        fail('approved checklist is outside the chain workspace');
    await inspectPath(workspace, source);
    const baseline = await readFile(source, 'utf8').catch(() => fail('approved checklist is unreadable: ' + source));
    const parsed = parseOpenSpecChecklist(baseline);
    if (!parsed.ok || parsed.value.length === 0)
        fail('approved checklist is invalid: ' + source);
    const tasksRel = relative(workspace, source);
    const destinations = [];
    for (const dir of input.worktreeDirs) {
        if (input.signal?.aborted)
            fail('delivery preparation was cancelled');
        const root = await realpath(dir);
        if (root !== dir)
            fail('delivery anchor changed or is not canonical: ' + dir);
        if (!inside(workspace, root))
            fail('delivery worktree lies outside the chain workspace: ' + root);
        const path = join(root, tasksRel);
        if (path === source)
            continue;
        await inspectPath(root, path);
        let existing;
        try {
            existing = await readFile(path, 'utf8');
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                fail('execution checklist is unreadable: ' + path);
            existing = null;
        }
        if (existing !== null) {
            const actual = parseOpenSpecChecklist(existing);
            if (!actual.ok || actual.value.length !== parsed.value.length
                || parsed.value.some(item => !actual.value.some(other => other.ref === item.ref && other.text === item.text && (!item.done || other.done)))) {
                fail('existing execution checklist conflicts with the approved baseline: ' + path);
            }
        }
        destinations.push({ root, path, create: existing === null });
    }
    for (const destination of destinations) {
        if (!destination.create)
            continue;
        if (input.signal?.aborted)
            fail('delivery preparation was cancelled');
        await inspectPath(destination.root, destination.path);
        if (input.signal?.aborted)
            fail('delivery preparation was cancelled');
        await mkdir(dirname(destination.path), { recursive: true });
        await inspectPath(destination.root, destination.path);
        if (input.signal?.aborted)
            fail('delivery preparation was cancelled');
        try {
            const file = await open(destination.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
            try {
                await file.writeFile(baseline, 'utf8');
            }
            finally {
                await file.close();
            }
        }
        catch (error) {
            fail('execution checklist could not be created without overwriting existing data: ' + destination.path + ' (' + String(error) + ')');
        }
    }
}
