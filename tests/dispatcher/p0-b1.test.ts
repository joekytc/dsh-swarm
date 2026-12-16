import { expect, it } from 'vitest';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { resolveRoleContractView } from '../../src/dispatcher/contract-view.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { dtViewFixture } from '../helpers/role-contract-view-fixture.js';

it('keeps rendered DT fixture evidence within the prompt line budget', async () => {
  const f = await dtViewFixture();
  try {
    const lines = renderRoleContract(f.view).split('\n').filter(line => /runId=|stdout@/.test(line));
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(200);
  } finally {
    await f.dispose();
  }
});

it.each(['command', 'test'] as const)('projects compact DT evidence for %s', async verificationType => {
  const f = await dtViewFixture();
  try {
    const index = f.state.contracts!;
    const run = [...index.runs.values()].find(r => r.origin === 'd-gate')!;
    const active = index.active.get(run.chainId)!;
    const [key, plan] = [...index.plans].find(([, p]) => p.ref.digest === run.planRef.digest)!;
    const items = plan.body.items.map(item => item.id === run.itemId ? { ...item, verificationType } : item);
    const body = { ...plan.body, items };
    const ref = { ...plan.ref, digest: canonicalDigest(body) };
    index.plans.set(key, { ...plan, body, ref });
    index.active.set(run.chainId, { ...active, planRef: ref });
    index.runs.set(run.id, { ...run, planRef: ref, argv: ['npm', 'test', '--', 'a b.ts'] });
    const assessment = [...index.assessments.values()].find(a => a.runId === run.id)!;
    const category = verificationType === 'test' ? 'satisfied' : 'command-completed';
    index.assessments.set(assessment.id, { ...assessment, category });
    const result = resolveRoleContractView(f.state, f.task);
    if (!result.ok) throw new Error(result.message);
    const text = result.view.delivery.map(e => e.text).join('\n');
    expect(text.split('\n').length).toBeLessThanOrEqual(2);
    for (const field of [
      'runId=' + run.id, 'item=' + run.itemId, 'exitCode=0', 'signal=none', 'timedOut=false',
      'assessment=' + category, 'cases=1', 'cwd=' + run.cwd, 'observedFiles=[]', "npm test -- 'a b.ts'",
    ]) expect(text).toContain(field);
    const prompt = renderRoleContract(result.view);
    for (const stream of ['stdout', 'stderr'] as const) {
      expect(text).toContain(stream + '@' + run[stream].sha256.slice(0, 12));
      expect(text).not.toContain(run[stream].sha256);
      expect(prompt).not.toContain(run[stream].path);
    }
    expect(result.view.delivery[0]!.sourceRefs).toContain('assessment:' + assessment.id);
    if (verificationType === 'test') {
      expect(text).toContain('test 日志受限');
      expect(text).not.toContain('kanban_get_execution_contract');
    } else {
      expect(text).toContain('kanban_get_execution_contract');
      expect(text).toContain('stream=');
      expect(text).toContain('expectedAssertions=["Preserves behavior"]');
      expect(text).toContain('evidenceRequirements=["Complete report"]');
    }
  } finally {
    await f.dispose();
  }
});
