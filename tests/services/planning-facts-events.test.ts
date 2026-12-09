import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { projectPlanningFactsJournal } from '../../src/domain/planning-journal.js';

it('persists generation and ordered facts and rejects stale generation after restart', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'facts-events-')));
  const path = join(root, 'journal');
  const journal = new PlanningScanJournal(path);
  const scope = { sessionId:'session-a', repoDir:'/repo', generation:'generation-a' };
  const ref = { path:`objects/${'a'.repeat(64)}.json`, sha256:'a'.repeat(64), mediaType:'application/json', complete:true };
  const envelope = {chainId:null, taskId:null, author:'system' as const, at:1};
  await journal.append({...envelope, kind:'planning/facts-begun', payload:{scope}});
  await journal.append({...envelope, kind:'planning/facts-recorded', payload:{scope, ref}});
  const otherRef = {...ref, path:`objects/${'b'.repeat(64)}.json`, sha256:'b'.repeat(64)};
  await journal.append({...envelope, kind:'planning/facts-recorded', payload:{scope, ref:otherRef}});
  expect(projectPlanningFactsJournal(await new PlanningScanJournal(path).readAll()).get('session-a')).toEqual({scope, refs:[ref, otherRef]});
  await expect(journal.append({...envelope, kind:'planning/facts-recorded', payload:{scope, ref}})).rejects.toThrow();
  await expect(journal.append({...envelope, kind:'planning/facts-recorded', payload:{scope:{...scope, sessionId:'session-b'}, ref}})).rejects.toThrow();
  const next = {...scope, generation:'generation-b'};
  await journal.append({...envelope, kind:'planning/facts-begun', payload:{scope:next}});
  const restarted = new PlanningScanJournal(path);
  expect(projectPlanningFactsJournal(await restarted.readAll()).get('session-a')).toEqual({scope:next, refs:[]});
  await expect(restarted.append({...envelope, kind:'planning/facts-recorded', payload:{scope, ref}})).rejects.toThrow();
});
