import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PlanningFactsJournal } from '../../src/services/planning-facts-journal.js';

it('retains server-issued generations and ordered references across restart', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'facts-journal-')));
  const journal = new PlanningFactsJournal(root);
  const scope = await journal.begin('session-a', '/repo');
  const ref = { path: `objects/${'a'.repeat(64)}.json`, sha256: 'a'.repeat(64), mediaType: 'application/json', complete: true };
  await journal.record(scope, ref);
  const second = {...ref, path:`objects/${'b'.repeat(64)}.json`, sha256:'b'.repeat(64)};
  await journal.record(scope, second);
  const restored = new PlanningFactsJournal(root);
  expect(await restored.current('session-a', '/repo')).toEqual({scope, refs:[ref, second]});
  expect(await restored.current('session-a', '/other')).toBeNull();
  expect(await restored.current('session-b', '/repo')).toBeNull();
  const next = await restored.begin('session-a', '/repo');
  expect(next.generation).not.toBe(scope.generation);
  await expect(restored.record(scope, ref)).rejects.toThrow();
  expect(await restored.current('session-a', '/repo')).toEqual({scope:next, refs:[]});
});

it('rejects corrupt journal instead of treating it as an empty session', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'facts-journal-')));
  const journal = new PlanningFactsJournal(root);
  await journal.begin('session-a', '/repo');
  await writeFile(join(root, 'planning-facts.json'), '{}');
  await expect(new PlanningFactsJournal(root).current('session-a', '/repo')).rejects.toThrow();
});
