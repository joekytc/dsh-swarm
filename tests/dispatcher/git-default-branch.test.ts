import { describe, expect, it } from 'vitest';
import { detectDefaultBranch, type GitDefaultBranchRun } from '../../src/dispatcher/git-default-branch.js';

describe('detectDefaultBranch', () => {
  it('reads origin/HEAD symbolic ref first', () => {
    const calls: string[][] = [];
    const git: GitDefaultBranchRun = (args) => { calls.push(args); return 'refs/remotes/origin/main'; };
    expect(detectDefaultBranch('/repo', git)).toBe('main');
    expect(calls).toEqual([['symbolic-ref', 'refs/remotes/origin/HEAD']]);
  });

  it('falls back to ls-remote symref when the local origin/HEAD ref is absent', () => {
    const calls: string[][] = [];
    const git: GitDefaultBranchRun = (args) => {
      calls.push(args);
      if (args[0] === 'symbolic-ref') throw new Error('missing local symref');
      return 'ref: refs/heads/release/stable\tHEAD\n012345 refs/heads/release/stable\tHEAD';
    };
    expect(detectDefaultBranch('/repo', git)).toBe('release/stable');
    expect(calls).toEqual([
      ['symbolic-ref', 'refs/remotes/origin/HEAD'],
      ['ls-remote', '--symref', 'origin', 'HEAD'],
    ]);
  });

  it('returns null when both probes fail or return unsafe branch data', () => {
    expect(detectDefaultBranch('/repo', () => { throw new Error('offline'); })).toBeNull();
    expect(detectDefaultBranch('/repo', (args) => args[0] === 'symbolic-ref' ? 'refs/remotes/origin/--upload-pack=/tmp/x' : '')).toBeNull();
  });
});
