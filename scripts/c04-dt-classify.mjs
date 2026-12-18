// scripts/c04-dt-classify.mjs
//
// Read-only classification of the seven real historical DT submissions of chain
// ch_1_mxqx6hw8 against the current review judgement in lib/.
//
// The source event log is copied into a temporary directory; the source store is
// never written. The script reports, per submission group, the domain verdict the
// current code reaches, and compares the event count and serialized digest before
// and after the replay so the read-only property is evidenced.
//
// Usage:
//   node scripts/c04-dt-classify.mjs <events.jsonl> --chain <chainId> --task <taskId> \
//     --submissions <fixtures.json> [--out <file>]

import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const source = args.find((value) => !value.startsWith('--') && args[args.indexOf(value) - 1] !== '--chain'
  && args[args.indexOf(value) - 1] !== '--task' && args[args.indexOf(value) - 1] !== '--submissions'
  && args[args.indexOf(value) - 1] !== '--out');
const chainId = flag('--chain');
const taskId = flag('--task');
const submissionsPath = flag('--submissions');
const outPath = flag('--out');

if (!source || !chainId || !taskId || !submissionsPath) {
  console.error('usage: node scripts/c04-dt-classify.mjs <events.jsonl> --chain <id> --task <id> --submissions <file>');
  process.exit(2);
}

const repoRoot = resolve(import.meta.dirname, '..');
const workDir = mkdtempSync(join(tmpdir(), 'dsh-c04-classify-'));
const load = (relative) => import(pathToFileURL(join(repoRoot, relative)).href);

const digestOf = (events) => createHash('sha256').update(JSON.stringify(events)).digest('hex');

try {
  cpSync(source, join(workDir, 'events.jsonl'));
  const { FileEventStore } = await load('lib/domain/event-store.js');
  const { KanbanService } = await load('lib/domain/kanban-service.js');
  const { resolveReviewDeliveryContext } = await load('lib/dispatcher/contract-view.js');
  const { availableReviewReferences, validateReviewReferenceIndex } = await load('lib/domain/review-completion.js');

  const store = new FileEventStore(workDir);
  const service = new KanbanService(store);
  const state = service.state;
  const before = store.readAllSync();
  const beforeDigest = digestOf(before);

  const task = state.tasks.get(taskId);
  if (!task) throw new Error(`task ${taskId} not found in the replayed board`);
  const context = resolveReviewDeliveryContext(state, task, 'dt');
  const submissions = JSON.parse(readFileSync(submissionsPath, 'utf8'));

  const groups = [];
  for (const [index, call] of submissions.calls.entries()) {
    const review = call.review;
    const available = availableReviewReferences(state, task, context, review.verdict);
    let classification;
    let detail = null;
    let errors = [];
    if (!available.ok) {
      classification = 'needs-evidence';
      detail = available.code;
    } else {
      const check = validateReviewReferenceIndex(
        { evidenceRefs: review.evidenceRefs, gaps: review.gaps, issues: review.issues },
        available.value,
      );
      classification = check.ok ? 'references-inside-index' : 'references-outside-index';
      detail = check.ok ? null : check.code;
      if (!check.ok) errors = check.paths ?? [];
    }
    groups.push({
      group: index + 1,
      dryRun: call.dryRun,
      verdict: review.verdict,
      acceptance: review.acceptance,
      refCount: (review.evidenceRefs || []).length,
      gapCount: (review.gaps || []).length,
      issueCount: (review.issues || []).length,
      classification,
      detail,
      errors,
    });
  }

  const after = store.readAllSync();
  const afterDigest = digestOf(after);
  const summary = {
    chainId,
    taskId,
    eventCountBefore: before.length,
    eventCountAfter: after.length,
    digestBefore: beforeDigest,
    digestAfter: afterDigest,
    readOnly: before.length === after.length && beforeDigest === afterDigest,
    chainEventCount: before.filter((event) => event.chainId === chainId).length,
    groups,
  };
  const text = JSON.stringify(summary, null, 1);
  if (outPath) writeFileSync(outPath, text);
  console.log(text);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
