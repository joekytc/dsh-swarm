// tests/dispatcher/v2-v-prompt-state-authority.test.ts
// RED for A+B+C: a healthy V first card must not present a static condition
// catalogue as a current gate; V must not expose kanban_block on a V2 chain.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildV2VContext } from '../../src/dispatcher/v-orchestrator.js';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { R20_PHASE_EXPECT } from '../../src/dispatcher/phase-model.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function healthyVFirstCard(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'v2-v-prompt-'));
  dirs.push(dir);
  const fixture = contractFixture();
  dirs.push(fixture.tempDir);
  const service = new KanbanService(new FileEventStore(join(dir, 'events')), undefined, undefined, undefined, () => 'open');
  const approval = {
    ...fixture.index.approvals.get('approval-a')!,
    candidateDigest: fixture.policy.ref.digest,
    context: { kind: 'planning' as const, sessionId: 'owner', repoDir: fixture.tempDir },
  };
  const admission = approvedPolicyAdmission(fixture.policy, approval, 'open');
  const chain = await service.createChain({
    title: 'v prompt authority', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const state = await service.snapshot();
  return buildV2VContext({
    state, chainId: chain.id, phase: 'p', expect: R20_PHASE_EXPECT.p!, parents: [],
    specCard: state.specCards.get(spec.id) ?? null,
    orch: { chainId: chain.id, phase: 'p', sessionId: null, waitingOn: null },
    configProvider: { getEffective: () => ({}) } as never,
    ptReason: '', ptSuggestions: [],
  });
}

describe('A - healthy V first card states facts, not a current gate', () => {
  it('carries no missing-binding assertion and still names the legal create action', async () => {
    const text = await healthyVFirstCard();
    expect(text).not.toContain('当前约束：');
    expect(text).not.toContain('condition=missing-binding');
    expect(text).not.toContain('contract-context-unavailable');
    expect(text).not.toContain('do not create a task');
    expect(text).not.toContain('Missing required bindings fail closed');
    expect(text).toContain('条件路由（仅命中时生效）：');
    expect(text).toContain('当前无命中约束');
    expect(text).toContain('action=create exactly one task');
  });
});

describe('B - error routes are conditional, never a current assertion', () => {
  it('frames hit routes as conditional and keeps the machine fields', () => {
    const row = promptFixture().matrix.find(item => item.role === 'v' && item.scenario === 'initial')!;
    const rendered = renderRoleContract(row.view as never);
    expect(rendered).toContain('条件路由（仅命中时生效）：');
    expect(rendered).toContain('reasonCode=contract-context-unavailable');
    expect(rendered).toContain('仅当命中');
    expect(rendered).not.toContain('当前约束：');
  });

  it('reports no hit when the view has no routes', () => {
    const row = promptFixture().matrix.find(item => item.scenario === 'initial')!;
    const rendered = renderRoleContract({ ...row.view, errorRoutes: [] } as never);
    expect(rendered).toContain('当前无命中约束');
    expect(rendered).not.toContain('stop and request coordinator review');
  });
});

describe('C - V2 V tool surface has no self-block channel', () => {
  function fakeKanban(version: 2 | null) {
    return {
      snapshot: async () => ({
        tasks: new Map<string, unknown>(),
        chains: new Map<string, unknown>([['ch-v', { id: 'ch-v', executionContractVersion: version }]]),
        events: [] as unknown[],
      }),
    };
  }
  async function vTools(version: 2 | null): Promise<string[]> {
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
    await installRoleTools(ctx as never, 'v', {
      kanban: fakeKanban(version) as never, wiki: {} as never, chainId: 'ch-v',
    });
    return names;
  }
  it('adopted V2 chain: V does not register kanban_block', async () => {
    expect(await vTools(2)).not.toContain('kanban_block');
  });
  it('legacy chain: V still has no self-block channel', async () => {
    expect(await vTools(null)).not.toContain('kanban_block');
  });
});
