import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyPathContainment, isPathInside, resolveTargetRepoDir } from '../../src/dispatcher/target-repo.js';
import type { BoardState, SpecCard, Task } from '../../src/domain/types.js';
import { emptyRuntimeIndex } from '../../src/domain/runtime-execution.js';

function task(body: string, chainId = 'ch_1'): Task {
  return { id: 't_1', chainId, title: 'd', body, assignee: 'd', status: 'ready', mode: 'execute', priority: 1, parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-t_1', reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required' };
}
function stateWithCard(card: SpecCard | null, chainId = 'ch_1'): BoardState {
  const chains = new Map([['ch_1', { id: chainId, title: 'c', status: 'executing' as const, rootTaskId: null, specCardId: card ? 'sc_1' : null, ownerSessionId: 's', workspaceDir: null, createdAt: 1 }]]);
  const specCards = card ? new Map([['sc_1', card]]) : new Map();
  return { chains, tasks: new Map(), specCards, handoffs: new Map(), auditWarnings: new Map(), runtime: emptyRuntimeIndex(), events: [] };
}
function specCard(repo: string, opts: { status?: 'draft' | 'approved'; refs?: string[] } = {}): SpecCard {
  return {
    id: 'sc_1', chainId: 'ch_1', status: opts.status ?? 'approved',
    sections: { problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    attachments: (opts.refs ?? [repo]).map((ref, i) => ({ name: `repo ${i + 1}`, kind: 'file-prefetch' as const, ref })),
    targetBranch: null, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
  };
}

describe('resolveTargetRepoDir (D execution target authority)', () => {
  it('accepts one absolute body marker only when it normalizes to the approved attachment', () => {
    const repo = mkdtempSync(join(tmpdir(), 'approved-repo-'));
    try {
      const state = stateWithCard(specCard(repo));
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${join(repo, 'sub', '..')}\nexecute`), state);
      expect(result).toEqual({ kind: 'resolved', repoDir: realpathSync(repo) });
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('resolves an approved matching greenfield target before its directory exists', () => {
    const parent = mkdtempSync(join(tmpdir(), 'greenfield-parent-'));
    const repo = join(parent, 'not-created-yet');
    try {
      expect(existsSync(repo)).toBe(false);
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${repo}\nGREENFIELD=1`), stateWithCard(specCard(repo)));
      expect(result).toEqual({ kind: 'resolved', repoDir: join(realpathSync(parent), 'not-created-yet') });
    } finally { rmSync(parent, { recursive: true, force: true }); }
  });

  it('returns the realpath for an approved repository symlink', () => {
    const root = mkdtempSync(join(tmpdir(), 'approved-repo-realpath-'));
    const outside = join(root, 'actual-repo');
    const alias = join(root, 'repo-link');
    try {
      mkdirSync(outside);
      symlinkSync(outside, alias, 'dir');
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${alias}`), stateWithCard(specCard(alias)));
      expect(result).toEqual({ kind: 'resolved', repoDir: realpathSync(outside) });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects an approved attachment whose symlink cannot be resolved', () => {
    const root = mkdtempSync(join(tmpdir(), 'approved-repo-dangling-'));
    const alias = join(root, 'repo-link');
    try {
      symlinkSync(join(root, 'missing-target'), alias, 'dir');
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${alias}`), stateWithCard(specCard(alias)));
      expect(result).toMatchObject({ kind: 'rejected', code: 'attachment-path-invalid' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('does not trust a body marker or fall back when the approved SpecCard is missing', () => {
    const repo = mkdtempSync(join(tmpdir(), 'unapproved-repo-'));
    try {
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${repo}`), stateWithCard(null));
      expect(result.kind).toBe('rejected');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it.each([
    ['missing file-prefetch attachment', []],
    ['ambiguous file-prefetch attachments', ['/one', '/two']],
  ])('rejects %s without selecting another candidate', (_label, refs) => {
    const repo = mkdtempSync(join(tmpdir(), 'attachment-repo-'));
    try {
      const state = stateWithCard(specCard(repo, { refs }));
      const result = resolveTargetRepoDir(task(`TARGET_REPO=${repo}`), state);
      if (result.kind !== 'rejected') throw new Error('expected target resolution to be rejected');
      expect(result.kind).toBe('rejected');
      expect(result.reason).toContain('/openspec');
      expect(result.reason).not.toContain('重新批准');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('fails closed when a legacy SpecCard has no attachments array', () => {
    const repo = mkdtempSync(join(tmpdir(), 'legacy-spec-card-'));
    try {
      const card = { ...specCard(repo), attachments: undefined } as unknown as SpecCard;
      expect(resolveTargetRepoDir(task(`TARGET_REPO=${repo}`), stateWithCard(card)).kind).toBe('rejected');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('rejects an unapproved SpecCard even when its attachment and body match', () => {
    const repo = mkdtempSync(join(tmpdir(), 'draft-repo-'));
    try {
      expect(resolveTargetRepoDir(task(`TARGET_REPO=${repo}`), stateWithCard(specCard(repo, { status: 'draft' }))).kind).toBe('rejected');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it.each([
    ['missing marker', 'implement the card'],
    ['relative marker', 'TARGET_REPO=repo'],
    ['mismatched marker', 'TARGET_REPO=/another/existing/repository'],
    ['ambiguous markers', 'TARGET_REPO=/repo-a\nTARGET_REPO=/repo-b'],
  ])('rejects a %s instead of using the attachment or fallback', (_label, body) => {
    const repo = mkdtempSync(join(tmpdir(), 'marker-repo-'));
    try {
      expect(resolveTargetRepoDir(task(body), stateWithCard(specCard(repo))).kind).toBe('rejected');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('rejects a relative approved attachment and never resolves it against process cwd', () => {
    const repo = mkdtempSync(join(tmpdir(), 'relative-attachment-'));
    try {
      expect(resolveTargetRepoDir(task(`TARGET_REPO=${repo}`), stateWithCard(specCard(repo, { refs: ['repo'] }))).kind).toBe('rejected');
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('isPathInside: parent containment（含等于）', () => {
    const ws = '/Users/jc/Documents/workspace';
    expect(isPathInside(ws, ws)).toBe(true);
    expect(isPathInside(ws + '/repo', ws)).toBe(true);
    expect(isPathInside(ws + '/repo/sub', ws)).toBe(true);
    expect(isPathInside('/Users/jc/Documents/other/repo', ws)).toBe(false);
    expect(isPathInside('/Users/jc/Documents/workspaceX', ws)).toBe(false);
  });

  it('isPathInside resolves an in-workspace symlink to its external real target', () => {
    const root = mkdtempSync(join(tmpdir(), 'containment-symlink-'));
    const ws = join(root, 'workspace');
    const outside = join(root, 'outside');
    const link = join(ws, 'repo-link');
    try {
      mkdirSync(ws);
      mkdirSync(outside);
      symlinkSync(outside, link, 'dir');
      expect(isPathInside(link, ws)).toBe(false);
      expect(isPathInside(join(link, 'future-repo'), ws)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('isPathInside contains missing greenfield paths by their nearest real ancestor', () => {
    const root = mkdtempSync(join(tmpdir(), 'containment-greenfield-'));
    const ws = join(root, 'workspace');
    const wsAlias = join(root, 'workspace-alias');
    const outside = join(root, 'outside');
    const externalAlias = join(ws, 'external-alias');
    try {
      mkdirSync(ws);
      mkdirSync(outside);
      symlinkSync(ws, wsAlias, 'dir');
      symlinkSync(outside, externalAlias, 'dir');
      expect(isPathInside(join(ws, 'new', 'repo'), ws)).toBe(true);
      expect(isPathInside(join(ws, 'new', 'repo'), wsAlias)).toBe(true);
      expect(isPathInside(join(outside, 'new', 'repo'), ws)).toBe(false);
      expect(isPathInside(join(externalAlias, 'new', 'repo'), ws)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('marks greenfield paths through a dangling symlink unresolved', () => {
    const root = mkdtempSync(join(tmpdir(), 'containment-dangling-'));
    const ws = join(root, 'workspace');
    const dangling = join(ws, 'dangling');
    try {
      mkdirSync(ws);
      symlinkSync(join(root, 'missing-target'), dangling, 'dir');
      expect(classifyPathContainment(join(dangling, 'new-repo'), ws)).toEqual({ kind: 'unresolved' });
      expect(isPathInside(join(dangling, 'new-repo'), ws)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('fails closed when realpath cannot resolve a symlink loop', () => {
    const root = mkdtempSync(join(tmpdir(), 'containment-loop-'));
    const loop = join(root, 'loop');
    try {
      symlinkSync(loop, loop, 'dir');
      expect(isPathInside(loop, root)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
