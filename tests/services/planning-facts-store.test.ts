import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { FileContractArtifactStore } from '../../src/services/contract-artifacts.js';
import { PlanningFactsStore } from '../../src/services/planning-facts-store.js';

describe('planning facts snapshot', () => {
  it('recovers original partial and degraded status without treating claims as verified', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'planning-facts-')));
    const scope = { sessionId: 'session-123', generation: 'generation-1', repoDir: '/repo' };
    const result = { ok: true as const, manifest: { repo: { localPath: '/repo', dirtyFiles: [] }, files: [{ path: 'a.ts', expected: 'exists' as const }], findings: [{ question: 'q', conclusion: 'c', evidence: [{ path: 'a.ts', excerpt: 'e' }] }] }, tasks: [], partial: true, failedTasks: [{ scope:'other', attempts:2, error:'failed' }], degraded: ['repaired'] };
    const store = new PlanningFactsStore(new FileContractArtifactStore(root));
    const ref = await store.save(scope, result);
    const restored = new PlanningFactsStore(new FileContractArtifactStore(root));
    expect(await restored.load(scope, ref)).toEqual(result);
    for (const changed of [{...scope, sessionId:'other'}, {...scope, generation:'other'}, {...scope, repoDir:'/other'}]) {
      await expect(restored.load(changed, ref)).rejects.toThrow();
    }
    await expect(restored.load(scope, {...ref, complete:false})).rejects.toThrow();
    await writeFile(join(root, ref.path), '{}');
    await expect(restored.load(scope, ref)).rejects.toThrow();
  });
  it('rejects incomplete envelopes and wrong repositories', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'planning-facts-')));
    const store = new PlanningFactsStore(new FileContractArtifactStore(root));
    const scope = { sessionId:'session-123', generation:'g1', repoDir:'/repo' };
    await expect(store.save(scope, { repo: { localPath:'/repo', dirtyFiles:[] }, files:[] } as never)).rejects.toThrow();
    await expect(store.save(scope, { ok:true, manifest:{ repo: { localPath:'/other', dirtyFiles:[] }, files:[] }, tasks:[] })).rejects.toThrow();
    await expect(store.save(scope, { ok:true, manifest:{ repo: { localPath:'/repo', dirtyFiles:[] }, files:[] }, tasks:[], failedTasks:[{scope:'x', attempts:2, error:'bad'}] })).rejects.toThrow();
  });
});
