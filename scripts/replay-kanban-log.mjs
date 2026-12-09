// scripts/replay-kanban-log.mjs
//
// Read-only replay of a kanban event log through the built plugin projection.
// It copies the log into a temporary directory and never writes to the source
// store, so it is safe to point at a live ~/.dsh/storages/kanban/events.jsonl.
//
// Usage:
//   node scripts/replay-kanban-log.mjs <events.jsonl> [--chain <chainId>]
//
// Run it after a build that matches the sources under test: the script reads
// the plugin through lib/, not src/.

import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const source = args.find((value) => !value.startsWith('--'));
const chainFlag = args.indexOf('--chain');
const chainId = chainFlag >= 0 ? args[chainFlag + 1] : null;

if (!source) {
  console.error('usage: node scripts/replay-kanban-log.mjs <events.jsonl> [--chain <chainId>]');
  process.exit(2);
}

const repoRoot = resolve(import.meta.dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'dsh-kanban-replay-'));
const load = (relative) => import(pathToFileURL(join(repoRoot, relative)).href);

try {
  cpSync(source, join(workDir, 'events.jsonl'));

  const { FileEventStore } = await load('lib/domain/event-store.js');
  const { KanbanService } = await load('lib/domain/kanban-service.js');
  const { contractPublicationAuditEvidence } = await load('lib/dispatcher/chain-auditor.js');
  const { contractW3PublicationBlockers, isV2W3Task } = await load('lib/domain/review-target.js');
  const { project } = await load('lib/domain/projection.js');

  const store = new FileEventStore(workDir);
  const service = new KanbanService(store);
  const state = service.state;
  const events = store.readAllSync();

  console.log(`events: ${events.length}`);

  const versionByChain = new Map();
  for (const event of events) {
    const version = event.payload?.executionContractVersion;
    if (version !== undefined && version !== null && event.chainId) versionByChain.set(event.chainId, version);
  }
  const completed = new Set(events.filter((event) => event.kind === 'chain/completed').map((event) => event.chainId));
  const chains = [...new Set(events.map((event) => event.chainId).filter(Boolean))];
  const v2 = chains.filter((chain) => versionByChain.get(chain) === 2);
  console.log(`chains: ${chains.length} (v2: ${v2.length}, v2 completed: ${v2.filter((chain) => completed.has(chain)).length})`);

  for (const chain of (chainId ? [chainId] : v2)) {
    const chainEvents = events.filter((event) => event.chainId === chain);
    const chainTasks = [...state.tasks.values()].filter((task) => task.chainId === chain);
    const chainState = state.chains.get(chain);
    console.log(`\nchain ${chain} status=${chainState?.status ?? 'unknown'} v=${versionByChain.get(chain) ?? 'unknown'} events=${chainEvents.length}`);

    const count = (kind) => chainEvents.filter((event) => event.kind === kind).length;
    console.log(`  rounds=${count('runtime/round-opened')} attempts=${count('runtime/attempt-started')} `
      + `reservations=${count('runtime/attempt-reserved')} interruptions=${count('runtime/interrupted')}`);

    for (const task of chainTasks) {
      const taskEvents = chainEvents.filter((event) => event.taskId === task.id);
      console.log(`  ${task.id} ${task.assignee}/${task.mode} ${task.status} `
        + `rounds=${taskEvents.filter((event) => event.kind === 'runtime/round-opened').length} `
        + `attempts=${taskEvents.filter((event) => event.kind === 'runtime/attempt-started').length}`);
    }

    for (const task of chainTasks.filter((candidate) => candidate.status === 'done' && isV2W3Task(state, candidate))) {
      const blockers = contractW3PublicationBlockers(state, task.id);
      const publication = state.contracts?.publications?.get(task.id);
      console.log(`  W3 ${task.id} blockers=${JSON.stringify(blockers)}`);
      console.log(`  W3 ${task.id} publication=${publication
        ? JSON.stringify({ phase: publication.phase, sourceRefs: publication.sourceRefs.length, complete: publication.result?.complete })
        : 'none'}`);
    }

    const audit = contractPublicationAuditEvidence(state, chain);
    if (audit.length > 0) console.log(`  audit findings: ${JSON.stringify(audit)}`);
  }

  console.log('\nprojection timing:');
  for (const n of [1139, 2279, 3418, events.length].filter((n) => n <= events.length)) {
    const slice = events.slice(0, n);
    const started = process.hrtime.bigint();
    project(slice);
    console.log(`  project(${n}) = ${(Number(process.hrtime.bigint() - started) / 1e6).toFixed(0)} ms`);
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
