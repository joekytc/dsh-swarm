// tests/domain/s2-completion-failure-write.test.ts
// S2 RED: every completion-check write site must emit the event its own signed
// failure fact implies. A plugin-supply failure must never become task/blocked.
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';
import { dispositionOf, type FailureFact, type FailureFactCategory } from '../../src/domain/failure-fact.js';
import { failureEventKind, signedFailureFact } from '../../src/domain/failure-write.js';

const dirs: string[] = [];

async function activeV2Task() {
  const dir = mkdtempSync(join(tmpdir(), 's2-completion-fact-'));
  dirs.push(dir);
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!, candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'S2 completion fact', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v');
  const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
  const round = await service.openRuntimeRound(target);
  const identity = await service.reserveRuntimeAttempt(target, round.id);
  await service.activateRuntimeAttempt(identity, 1, 1, 0, new AbortController().signal, {
    roleContextDigest: 'a'.repeat(64), taskFactsDigest: 'b'.repeat(64), contractRefs: [],
  });
  return { service, task };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const CASES: Array<[FailureFactCategory, FailureFact['disposition'], ReturnType<typeof failureEventKind>]> = [
  ['correctable-input', 'correctable', 'task/completion-rejected'],
  ['contract-evidence-missing', 'correctable', 'task/completion-rejected'],
  ['runtime-assembly', 'interrupted', 'runtime/interrupted'],
  ['environment-unavailable', 'interrupted', 'runtime/interrupted'],
  ['session-protocol', 'interrupted', 'runtime/interrupted'],
  ['unknown', 'interrupted', 'runtime/interrupted'],
  ['real-quality-failure', 'blocked', 'task/blocked'],
  ['permission-denied', 'blocked', 'task/blocked'],
];

describe('signedFailureFact is the single signed-fact constructor', () => {
  it.each(CASES)('%s -> %s -> %s', (category, disposition, kind) => {
    const fact = signedFailureFact(category, 'test-code', 'test reason');
    expect(fact.category).toBe(category);
    expect(fact.code).toBe('test-code');
    expect(fact.detail).toBe('test reason');
    expect(fact.source).toBe('system');
    expect(fact.confidence).toBe('verified');
    expect(fact.disposition).toBe(disposition);
    expect(dispositionOf(fact)).toBe(disposition);
    expect(failureEventKind(fact)).toBe(kind);
    expect(fact.nextAction.length).toBeGreaterThan(0);
  });

  it('lets a caller override the next action without changing the disposition', () => {
    const fact = signedFailureFact('correctable-input', 'c', 'd', 'Re-submit the corrected handoff.');
    expect(fact.nextAction).toBe('Re-submit the corrected handoff.');
    expect(fact.disposition).toBe('correctable');
  });
});

const SOURCE = readFileSync(join(process.cwd(), 'src/domain/kanban-service.ts'), 'utf8');

// Each row is a S0 row marked "migrate". The needle is the reason literal in
// the source; all occurrences must route through blockTask with their own fact.
const SITES: Array<{ needle: string; category: FailureFactCategory; occurrences: number }> = [
  { needle: "'PT pass advice not transferred: '", category: 'correctable-input', occurrences: 1 },
  { needle: "'checklist contract invalid: '", category: 'correctable-input', occurrences: 1 },
  { needle: "'publication receipt invalid: '", category: 'correctable-input', occurrences: 1 },
  { needle: "'contract-v2 gate unavailable: verified v2 gate integration is not wired'", category: 'runtime-assembly', occurrences: 2 },
  { needle: "'contract-v2 GREEN run set repeats a run reference'", category: 'correctable-input', occurrences: 1 },
  { needle: "'contract-v2 GREEN run set is not bound one-to-one to active automated items'", category: 'correctable-input', occurrences: 1 },
  { needle: "'contract-v2 GREEN runs, docs verifications or TDD items do not cover the active plan'", category: 'correctable-input', occurrences: 1 },
];

describe('completion-check write sites carry their own signed fact', () => {
  it.each(SITES)('%s routes through blockTask', (site) => {
    let from = 0;
    for (let i = 0; i < site.occurrences; i++) {
      const start = SOURCE.indexOf(site.needle, from);
      expect(start, 'missing reason literal ' + site.needle).toBeGreaterThan(-1);
      const end = SOURCE.indexOf('throw new Error(reason);', start);
      expect(end).toBeGreaterThan(start);
      const window = SOURCE.slice(start, end);
      expect(window).not.toContain('this.emit(this.blockedEvent(t, reason))');
      expect(window).toContain("this.blockTask(t.id, reason, 'system', { fact: signedFailureFact(");
      expect(window).toContain("'" + site.category + "'");
      from = end + 1;
    }
  });

  it('the needs-evidence fallback is interrupted, not blocked', () => {
    const start = SOURCE.indexOf("if (result.outcome.kind === 'needs-evidence'");
    const end = SOURCE.indexOf("if (result.outcome.kind === 'true-failure')", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const window = SOURCE.slice(start, end);
    expect(window).not.toContain('this.emit(this.blockedEvent(t, reason))');
    // The V2 fallback interrupts the running attempt instead of writing a
    // blocked event: a missing runner slot is a runtime condition, not a
    // requirement-side obstacle. The runtime-assembly category is the signed
    // classification of that interruption.
    const branch = window.slice(0, window.indexOf('const failureCategory ='));
    expect(branch).toContain('this.interruptRuntime(identity');
    expect(branch).toContain("category: 'runtime-assembly'");
    expect(branch).not.toContain('this.blockTask(');
  });

  it('leaves exactly the 6 S0 rows marked keep/undecided on the historical path', () => {
    // The seventh site lived in the legacy execution-gate branch of completeTask;
    // that branch is gone with the v1 gate, so the keep/undecided inventory shrinks.
    const bare = SOURCE.match(/this\.emit\(this\.blockedEvent\(t, reason\)\)/g) ?? [];
    expect(bare).toHaveLength(6);
  });
});

describe('production blockTask consumes the signed fact', () => {
  it('a signed runtime-assembly gate failure interrupts the adopted V2 card', async () => {
    const { service, task } = await activeV2Task();
    const reason = 'contract-v2 gate unavailable: verified v2 gate integration is not wired';
    await service.blockTask(task.id, reason, 'system', {
      fact: signedFailureFact('runtime-assembly', 'contract-v2-gate-unavailable', reason),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    expect(state.events.some(event => event.kind === 'runtime/interrupted' && event.taskId === task.id)).toBe(true);
    expect(state.tasks.get(task.id)?.status).toBe('interrupted');
  });

  it('a signed correctable fact keeps the card running with a machine-readable rejection', async () => {
    const { service, task } = await activeV2Task();
    const reason = 'PT pass advice not transferred: missing line';
    await service.blockTask(task.id, reason, 'system', {
      fact: signedFailureFact('correctable-input', 'pt-pass-advice-not-transferred', reason),
    });
    const state = await service.snapshot();
    expect(state.events.some(event => event.taskId === task.id && event.kind === 'task/blocked')).toBe(false);
    expect(state.tasks.get(task.id)?.status).toBe('running');
    const rejection = state.events.findLast(event => event.taskId === task.id && event.kind === 'task/completion-rejected');
    expect(rejection?.payload['failureFact']).toMatchObject({
      disposition: 'correctable', category: 'correctable-input', source: 'system',
    });
  });
});
