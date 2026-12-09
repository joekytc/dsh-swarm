import { describe, expect, it } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { registerMainSessionTools } from '../../src/tools/main-session-tools.js';
import { acceptanceCandidateFixture } from '../helpers/acceptance-candidate-fixture.js';

async function attemptPass(
  next?: { round: number; candidateDigest: string },
  answers?: unknown[], abortAfterAsk?: AbortController,
  mode: 'pass' | 'issues' = 'pass',
) {
  const { chainId, directory, service } = await acceptanceCandidateFixture(next);
  const registry: Array<{ name: string; execute(args: unknown, exec: unknown): Promise<unknown> }> = [];
  const ctx = {
    get(key: string) {
      if (key === 'tools') return { register: (tool: unknown) => { registry.push(tool as never); return () => {}; } };
      if (key === 'kanban') return { service };
      if (key === 'userQuestions' && answers) return { ask: async () => {
        abortAfterAsk?.abort();
        return { answers };
      } };
      if (key === 'wiki') return { search: async () => [], write: async (path: string) => ({ path }) };
      return undefined;
    },
  } as unknown as Context;
  registerMainSessionTools(ctx, { getEffective: () => ({ prefixRoutes: { ...DEFAULT_PREFIX_ROUTES } }) } as never);
  const tool = registry.find(entry => entry.name === 'kanban_submit_acceptance')!;
  const store = new FileEventStore(directory);
  const before = store.readAllSync();
  const response = await tool.execute(
    { chainId, mode, ...(mode === 'issues' ? { issues: ['S-1: panel is broken'] } : {}) },
    { agent: { session: { header: { id: directory, origin: 'main', agentPreset: 'swarm' } } }, signal: abortAfterAsk?.signal },
  );
  expect(store.readAllSync()).toEqual(before);
  return response;
}

describe('main-session acceptance candidate isolation', () => {
  it.each([
    { round: 2, candidateDigest: 'candidate-one' },
    { round: 2, candidateDigest: 'candidate-two' },
  ])('requires a fresh judgement when the candidate changes to %o', async (next) => {
    await expect(attemptPass(next)).resolves.toMatchObject({
      ok: false, code: 'acceptance-not-judged',
    });
  });

  it('keeps the current draft available without issuing a human confirmation', async () => {
    await expect(attemptPass()).resolves.toMatchObject({
      ok: false, code: 'acceptance-human-source-unavailable',
    });
  });

  it.each([
    { answers: [{ id: 'human-acceptance-pass', selected: ['确认通过', '取消'] }] },
    { answers: [{ id: 'human-acceptance-pass', selected: ['确认通过'] }, { id: 'other', selected: ['x'] }] },
    { answers: [{ id: 'human-acceptance-pass', selected: ['确认通过'] }, { id: 'human-acceptance-pass', selected: ['取消'] }] },
    { answers: [{ id: 'human-acceptance-pass', selected: ['确认通过'], custom: 'other' }] },
  ])('rejects ambiguous user answers $answers without writing acceptance events', async ({ answers }) => {
    await expect(attemptPass(undefined, answers)).resolves.toMatchObject({ ok: false, code: 'acceptance-not-confirmed' });
  });

  it('rejects an answer after the request was cancelled', async () => {
    const controller = new AbortController();
    await expect(attemptPass(undefined, [{ id: 'human-acceptance-pass', selected: ['确认通过'] }], controller))
      .resolves.toMatchObject({ ok: false, code: 'acceptance-not-confirmed' });
  });

  it('rejects a mixed issue submission answer', async () => {
    await expect(attemptPass(undefined, [
      { id: 'human-acceptance-issues', selected: ['提交这一批问题', '取消'] },
    ], undefined, 'issues')).resolves.toMatchObject({ ok: false, code: 'acceptance-not-confirmed' });
  });
});
