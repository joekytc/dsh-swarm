import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { buildSpecCardTools } from '../../src/tools/spec-card-tools.js';
import { preflightTddPlan } from '../../src/services/tdd-plan-preflight.js';
import { v2FixtureService } from '../helpers/v2-chain-fixture.js';

const plan = { version: 1 as const, mode: 'tdd' as const, docsOnly: true };
const sections = { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' };

type Tool = { execute(args: Record<string, unknown>, exec?: { agent: unknown; signal: AbortSignal }): Promise<any> };

async function fixture(explicitBase: boolean, freezeCardBaseline: boolean) {
  const repoDir = mkdtempSync(join(tmpdir(), 'spec-card-baseline-repo-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(repoDir, 'fixture.txt'), 'base\n');
  git('add', 'fixture.txt');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feat/work');
  writeFileSync(join(repoDir, 'fixture.txt'), 'feature\n');
  git('commit', '-q', '-am', 'feature');
  const featureSha = git('rev-parse', 'HEAD');
  const service = v2FixtureService(new FileEventStore(mkdtempSync(join(tmpdir(), 'spec-card-baseline-store-'))), { repoDir });
  const chain = await service.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: repoDir }, 'human');
  const card = await service.createSpecCard(chain.id, sections, 'human', 'feat/work', freezeCardBaseline ? null : plan,
    freezeCardBaseline ? { ref: 'frozen/ref', sha: baseSha } : null);
  await service.approveSpecCard(card.id, 'human');

  if (explicitBase) {
    // Isolate the not-yet-implemented policy admission; keep the tool and preflight real.
    const snapshot = service.snapshot.bind(service);
    vi.spyOn(service, 'snapshot').mockImplementation(async () => {
      const state = await snapshot();
      const active = state.contracts!.active.get(chain.id)!;
      const policy = state.contracts!.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`)!;
      Object.assign(policy.body.repo, { baseBranch: 'master', targetBranch: 'feat/work', mergeTarget: null });
      return state;
    });
  }
  const preflight = vi.fn(preflightTddPlan);
  const tools = buildSpecCardTools(service, () => ({ actor: 'human' }), preflight, {
    ask: async () => ({ answers: [{ id: 'tdd-plan-approval', selected: ['批准本次修订'] }] }),
  });
  const inspect = tools.find(tool => tool.name === 'spec_card_tdd_preflight')! as unknown as Tool;
  const amend = tools.find(tool => tool.name === 'spec_card_amend_tdd_plan')! as unknown as Tool;
  return { repoDir, service, card, baseSha, featureSha, preflight, inspect, amend };
}

describe('spec card baseline tool entrypoints', () => {
  it('uses approved baseBranch for preflight instead of the delivery branch', async () => {
    const f = await fixture(true, false);
    const result = await f.inspect.execute({ cardId: f.card.id, tddPlan: plan });
    expect(result).toMatchObject({ ok: true, baseline: { ref: 'master', sha: f.baseSha } });
    expect(f.preflight).toHaveBeenCalledWith(f.repoDir, 'master', plan, undefined);
  });

  it('uses approved baseBranch for both amendment scans while preserving the frozen baseline override', async () => {
    const f = await fixture(true, true);
    const result = await f.amend.execute({ cardId: f.card.id, expectedRevision: 0, tddPlan: plan, reason: 'verify baseline' },
      { agent: { session: { id: 'card-root' } }, signal: new AbortController().signal });
    expect(result.card.tddPlanRevision).toBe(1);
    expect(f.preflight).toHaveBeenCalledTimes(2);
    expect(f.preflight).toHaveBeenNthCalledWith(1, f.repoDir, 'master', plan, { ref: 'frozen/ref', sha: f.baseSha });
    expect(f.preflight).toHaveBeenNthCalledWith(2, f.repoDir, 'master', plan, { ref: 'frozen/ref', sha: f.baseSha });
  });

  it('retains the legacy card target branch when no baseBranch or baselineRef exists', async () => {
    const f = await fixture(false, false);
    const result = await f.inspect.execute({ cardId: f.card.id, tddPlan: plan });
    expect(result).toMatchObject({ ok: true, baseline: { ref: 'feat/work', sha: f.featureSha } });
    expect(f.preflight).toHaveBeenCalledWith(f.repoDir, 'feat/work', plan, undefined);
  });

  it('falls back to the legacy frozen baselineRef before targetBranch', async () => {
    const f = await fixture(false, true);
    const result = await f.inspect.execute({ cardId: f.card.id, tddPlan: plan });
    expect(result).toMatchObject({ ok: true, baseline: { ref: 'frozen/ref', sha: f.baseSha } });
    expect(f.preflight).toHaveBeenCalledWith(f.repoDir, 'frozen/ref', plan, { ref: 'frozen/ref', sha: f.baseSha });
  });
});
