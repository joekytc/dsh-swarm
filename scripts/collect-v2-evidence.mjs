#!/usr/bin/env node
// scripts/collect-v2-evidence.mjs
//
// Read-only evidence collector for one V2 chain (and optionally one task).
//
// It never writes to the DSH storage and never touches production state: it
// only reads the durable event log, the dispatcher log and the installed
// plugin build, then prints a structured bundle that a human reviewer can
// check against the real chain.
//
// Usage:
//   node scripts/collect-v2-evidence.mjs <chainId> [taskId]
//
// Environment:
//   DSH_HOME   production DSH home (default: ~/.dsh)
//   PROFILE    profile dir name under $DSH_HOME/profiles (default: web)

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const chainId = process.argv[2];
const taskId = process.argv[3] ?? null;
if (!chainId) {
  console.error('usage: node scripts/collect-v2-evidence.mjs <chainId> [taskId]');
  process.exit(2);
}

const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
const profileName = process.env.PROFILE ?? 'web';
const eventsPath = join(dshHome, 'storages', 'kanban', 'events.jsonl');
const dispatcherLogPath = join(dshHome, 'storages', 'kanban', 'dispatcher.log');
const profileDir = join(dshHome, 'profiles', profileName);

const out = {
  collectedAt: new Date().toISOString(),
  requested: { chainId, taskId },
  sources: {
    dshHome,
    eventsPath: { path: eventsPath, exists: existsSync(eventsPath) },
    dispatcherLogPath: { path: dispatcherLogPath, exists: existsSync(dispatcherLogPath) },
    profileDir: { path: profileDir, exists: existsSync(profileDir) },
  },
  build: {},
  chain: null,
  tasks: [],
  contract: {},
  runtime: {},
  publications: [],
  reviewEvidence: [],
  deliveries: [],
  events: [],
  dispatcherLogLines: [],
  sessionEvidence: { checked: false, note: '' },
};

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- build facts
{
  const packageJson = readJson(join(profileDir, 'package.json'));
  if (packageJson) {
    out.build.profilePackage = {
      name: packageJson.name ?? null,
      version: packageJson.version ?? null,
      dependencies: Object.fromEntries(
        Object.entries(packageJson.dependencies ?? {})
          .filter(([name]) => name.includes('dsh-swarm')),
      ),
    };
  }
  const installed = join(profileDir, 'node_modules', '@joekytc', 'dsh-swarm');
  if (existsSync(installed)) {
    const manifest = readJson(join(installed, 'package.json'));
    out.build.installedPlugin = {
      path: installed,
      version: manifest?.version ?? null,
      resolvedTo: existsSync(join(installed, 'lib', 'index.js'))
        ? resolve(join(installed, 'lib', 'index.js'))
        : null,
    };
    const indexStat = existsSync(join(installed, 'lib', 'index.js'))
      ? statSync(join(installed, 'lib', 'index.js'))
      : null;
    if (indexStat) {
      out.build.installedPlugin.libIndexMtime = indexStat.mtime.toISOString();
      out.build.installedPlugin.libIndexBytes = indexStat.size;
    }
  }
}

// ------------------------------------------------------------------- events
let events = [];
if (out.sources.eventsPath.exists) {
  for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // A malformed line is reported, never repaired: the log is evidence.
      out.events.push({ seq: null, kind: 'unparsable-line', note: trimmed.slice(0, 120) });
    }
  }
}
const chainEvents = events.filter(event => event.chainId === chainId)
  .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
const taskEvents = chainEvents.filter(event => !taskId || event.taskId === taskId);

out.events = {
  total: events.length,
  maxSeq: events.reduce((max, event) => Math.max(max, event.seq ?? 0), 0),
  chainCount: chainEvents.length,
  chainSeqRange: chainEvents.length
    ? [chainEvents[0].seq, chainEvents[chainEvents.length - 1].seq]
    : null,
  filteredCount: taskEvents.length,
  kinds: Object.fromEntries(
    Object.entries(taskEvents.reduce((acc, event) => {
      const kind = String(event.kind ?? 'unknown');
      acc[kind] = (acc[kind] ?? 0) + 1;
      return acc;
    }, {})).sort((a, b) => b[1] - a[1]),
  ),
  timeline: taskEvents.map(event => ({
    seq: event.seq ?? null,
    at: event.at ?? null,
    kind: event.kind ?? null,
    taskId: event.taskId ?? null,
    author: event.author ?? null,
    code: event.payload?.code ?? event.payload?.reason ?? null,
  })),
};

// ------------------------------------------------------------- chain / tasks
const created = chainEvents.find(event => event.kind === 'chain/created');
const terminal = [...chainEvents].reverse().find(event =>
  event.kind === 'chain/completed' || event.kind === 'chain/blocked');
out.chain = {
  createdSeq: created?.seq ?? null,
  executionContractVersion: created?.payload?.executionContractVersion ?? null,
  checklistContractVersion: created?.payload?.checklistContractVersion ?? null,
  hasV2Acceptance: created?.payload?.v2Acceptance !== undefined,
  ownerSessionId: created?.payload?.ownerSessionId ?? null,
  terminalSeq: terminal?.seq ?? null,
  terminalKind: terminal?.kind ?? null,
};

const taskIds = [...new Set(chainEvents.map(event => event.taskId).filter(Boolean))];
for (const id of taskIds) {
  if (taskId && id !== taskId) continue;
  const own = chainEvents.filter(event => event.taskId === id);
  const taskCreated = own.find(event => event.kind === 'task/created');
  const taskCompleted = own.find(event => event.kind === 'task/completed');
  const taskBlocked = own.find(event => event.kind === 'task/blocked');
  const interruptions = own.filter(event => event.kind === 'runtime/interrupted');
  out.tasks.push({
    taskId: id,
    title: taskCreated?.payload?.title ?? null,
    assignee: taskCreated?.payload?.assignee ?? null,
    mode: taskCreated?.payload?.mode ?? null,
    reworkOfTaskId: taskCreated?.payload?.reworkOfTaskId ?? null,
    sessionId: taskCreated?.payload?.sessionId ?? null,
    createdSeq: taskCreated?.seq ?? null,
    completedSeq: taskCompleted?.seq ?? null,
    blockedSeq: taskBlocked?.seq ?? null,
    rejections: own.filter(event => event.kind === 'task/completion-rejected').map(event => ({
      seq: event.seq,
      code: event.payload?.code ?? null,
      fields: event.payload?.fields ?? [],
      reason: String(event.payload?.reason ?? '').slice(0, 200),
    })),
    interruptions: interruptions.map(event => ({
      seq: event.seq,
      code: event.payload?.code ?? null,
      category: event.payload?.category ?? null,
      detail: String(event.payload?.detail ?? '').slice(0, 200),
    })),
    toolUse: own.filter(event => event.kind === 'runtime/tool-used').map(event => ({
      seq: event.seq,
      tool: event.payload?.tool ?? null,
      counterClass: event.payload?.counterClass ?? null,
      callId: event.payload?.callId ?? null,
    })),
  });
}

// ------------------------------------------------------------------ contract
const policyApproved = chainEvents.filter(event =>
  event.kind === 'contract/policy-approved' || event.kind === 'contract/policy-delta-approved');
const planProposed = chainEvents.filter(event => event.kind === 'contract/plan-proposed');
const planAdopted = chainEvents.filter(event => event.kind === 'contract/plan-adopted');
out.contract = {
  policyApprovals: policyApproved.map(event => ({
    seq: event.seq,
    policyRef: event.payload?.policyRef ?? event.payload?.policy ?? null,
    approvedBy: event.payload?.author ?? event.author ?? null,
  })),
  planProposals: planProposed.map(event => ({
    seq: event.seq,
    planRef: event.payload?.plan?.ref ?? event.payload?.planRef ?? null,
    producerTaskId: event.payload?.producerTaskId ?? null,
  })),
  planAdoptions: planAdopted.map(event => ({
    seq: event.seq,
    planRef: event.payload?.planRef ?? null,
    expectedPolicyRef: event.payload?.expectedPolicyRef ?? null,
    basisRefs: event.payload?.basisRefs ?? null,
  })),
  runs: chainEvents.filter(event => event.kind === 'contract/run-recorded').map(event => ({
    seq: event.seq,
    runId: event.payload?.run?.id ?? null,
    itemId: event.payload?.run?.itemId ?? null,
    policyRef: event.payload?.run?.policyRef ?? null,
    planRef: event.payload?.run?.planRef ?? null,
  })),
  assessments: chainEvents.filter(event => event.kind === 'contract/run-assessed').map(event => ({
    seq: event.seq,
    assessmentId: event.payload?.assessment?.id ?? null,
    runId: event.payload?.assessment?.runId ?? null,
    category: event.payload?.assessment?.category ?? null,
  })),
};

// ------------------------------------------------------------------- runtime
const runtimeEvents = chainEvents.filter(event => event.kind.startsWith('runtime/'));
out.runtime = {
  adopted: chainEvents.some(event => event.kind === 'runtime/adopted'),
  rounds: chainEvents.filter(event => event.kind === 'runtime/round-opened').map(event => ({
    seq: event.seq,
    roundId: event.payload?.roundId ?? event.payload?.id ?? null,
    policy: event.payload?.policy ?? null,
  })),
  attempts: runtimeEvents.filter(event => event.kind === 'runtime/attempt-started').map(event => ({
    seq: event.seq,
    attemptId: event.payload?.attemptId ?? null,
    taskId: event.taskId ?? null,
  })),
  attemptsEnded: runtimeEvents.filter(event => event.kind === 'runtime/attempt-ended').map(event => ({
    seq: event.seq,
    attemptId: event.payload?.attemptId ?? null,
    status: event.payload?.status ?? null,
  })),
  continues: chainEvents.filter(event => event.kind === 'runtime/continue-requested').map(event => ({
    seq: event.seq,
    interruptionId: event.payload?.interruptionId ?? null,
    note: String(event.payload?.continuationNote ?? '').slice(0, 120),
  })),
  interruptions: chainEvents.filter(event => event.kind === 'runtime/interrupted').map(event => ({
    seq: event.seq,
    id: event.payload?.id ?? null,
    code: event.payload?.code ?? null,
    category: event.payload?.category ?? null,
    taskId: event.taskId ?? null,
  })),
  revisionActivations: chainEvents.filter(event => event.kind === 'runtime/revision-activated').map(event => ({
    seq: event.seq,
    candidateId: event.payload?.candidateId ?? null,
    taskId: event.taskId ?? null,
  })),
};

// -------------------------------------------------------------- publications
out.publications = chainEvents.filter(event => event.kind.startsWith('contract/publication')).map(event => ({
  seq: event.seq,
  kind: event.kind,
  taskId: event.taskId ?? null,
  phase: event.payload?.publication?.phase ?? event.payload?.publication?.step ?? null,
  pagePath: event.payload?.publication?.pagePath ?? null,
  contentDigest: event.payload?.publication?.contentDigest ?? null,
  result: event.payload?.publication?.result ?? null,
}));

// ----------------------------------------------------------- review evidence
out.reviewEvidence = chainEvents.filter(event =>
  event.kind === 'review/recorded' || event.kind === 'review/passed'
  || event.kind === 'review/failed' || event.kind === 'review/evidence-check'
  || event.kind === 'review/converged').map(event => ({
  seq: event.seq,
  kind: event.kind,
  taskId: event.taskId ?? null,
  verdict: event.payload?.verdict ?? event.payload?.result ?? null,
  issues: (event.payload?.issues ?? []).map(issue => ({
    ref: issue.ref ?? null,
    severity: issue.severity ?? null,
    resolved: issue.resolved ?? null,
  })),
}));

// ---------------------------------------------------------------- deliveries
out.deliveries = chainEvents.filter(event => event.kind === 'task/completed').map(event => {
  const metadata = event.payload?.metadata ?? {};
  return {
    seq: event.seq,
    taskId: event.taskId ?? null,
    summary: String(event.payload?.summary ?? '').slice(0, 160),
    delivery: {
      artifacts_path: metadata.artifacts_path ?? null,
      worktree_dir: metadata.worktree_dir ?? null,
      commit_hash: metadata.commit_hash ?? null,
      branch: metadata.branch ?? null,
      changed_files: metadata.changed_files ?? null,
      page_path: metadata.page_path ?? null,
      kb_url: metadata.kb_url ?? null,
      publication: metadata.publication ?? null,
      pt_decision: metadata.pt_decision ?? null,
    },
  };
});

// ----------------------------------------------------------- dispatcher log
if (out.sources.dispatcherLogPath.exists) {
  const lines = readFileSync(dispatcherLogPath, 'utf8').split('\n')
    .filter(line => line.includes(chainId));
  out.dispatcherLogLines = lines.slice(-200).map(line => line.slice(0, 240));
}

// ---------------------------------------------------------- session evidence
{
  const sessionsDir = join(dshHome, 'sessions');
  out.sessionEvidence = {
    checked: true,
    sessionsRoot: sessionsDir,
    note: 'Session transcripts are read separately: they are large, compressed and '
      + 'may contain private payloads. The evidence bundle deliberately keeps only '
      + 'event-level tool facts.',
  };
}

console.log(JSON.stringify(out, null, 2));
