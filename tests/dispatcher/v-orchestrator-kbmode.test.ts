import { LEGACY_PHASE_INSTRUCTIONS } from '../../src/dispatcher/legacy-role-instructions.js';
// tests/dispatcher/v-orchestrator-kbmode.test.ts
import { describe, it, expect, vi } from 'vitest';
import { buildPhaseInstruction, PHASE_INSTRUCTIONS } from '../../src/dispatcher/phase-model.js';
import { VOrchestrator } from '../../src/dispatcher/v-orchestrator.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WikiVaultClient } from '../../src/wiki/wiki-vault-client.js';

describe('v-orchestrator 指令分模式（D9）', () => {
  const ctx = { chainId: 'ch_c1', taskId: 't_t1' };
  it('w2 local：含 skill/空 kb_url 指令，不含 wiki_write', () => {
    const body = buildPhaseInstruction('w2', ctx, 'local');
    expect(body).toContain('skill');
    expect(body).toContain('wiki/sources/ch_c1/t_t1.md');
    expect(body).toContain('kb_url=""');
    expect(body).not.toContain('wiki_write');
  });
  it('w2 remote：与 PHASE_INSTRUCTIONS 原文一致（护栏测试零改动前提）', () => {
    expect(buildPhaseInstruction('w2', ctx, 'remote')).toBe(LEGACY_PHASE_INSTRUCTIONS['w2'] ?? '');
  });
  it.each(['remote', 'local'] as const)('v2 w2/w3 %s delegates publication to the current W contract', mode => {
    for (const phase of ['w2', 'w3'] as const) {
      expect(buildPhaseInstruction(phase, { ...ctx, executionContractVersion: 2 }, mode))
        .toBe(PHASE_INSTRUCTIONS[phase]);
    }
  });
  it('w3 local：收尾同步指令含空 kb_url（taskId 缺省用占位符）', () => {
    const body = buildPhaseInstruction('w3', { chainId: 'ch_c1' }, 'local');
    expect(body).toContain('wiki/sources/ch_c1/t_<你的任务ID>.md');
    expect(body).toContain('kb_url=""');
  });
  it('d local：读 page_path 本地文件 + skill 召回，不含 wiki_read', () => {
    const body = buildPhaseInstruction('d', ctx, 'local');
    expect(body).toContain('page_path');
    expect(body).not.toContain('wiki_read');
  });
  it('dt local：评审页 fs 写 wiki/queries/（审查 M4）', () => {
    const body = buildPhaseInstruction('dt', ctx, 'local');
    expect(body).toContain('wiki/queries/ch_c1/review/');
  });
  it('DT local and remote instructions both require refs from the current checklist contract', () => {
    const refsRequirement = 'review_evidence.issues 每条必须用 refs 标出其对应的 tasks.md dsh-task ref；只引用本链合同内真实 ref，不得编造或跨合同引用。返工轮保留已勾选项 [x]，以本轮未解决 issues 的 refs 关联 D 修复提交；复审对同组 refs 逐项给 resolved=true，禁止伪造勾选翻转。';
    expect(buildPhaseInstruction('dt', ctx, 'remote')).toContain(refsRequirement);
    expect(buildPhaseInstruction('dt', ctx, 'local')).toContain(refsRequirement);
  });
});

/** 修复轮接线证明（Critical-1/2）：buildPhaseInstruction 消费点 + missingParentDelivery baseUrl 透传。 */
describe('v-orchestrator 消费点接线（D9 修复轮）', () => {
  /** local 模式 stub：getEffective().wikiVault.baseUrl='' + mode getter（真实 ConfigProvider 形状的最小子集）。 */
  const localConfigProvider = {
    getEffective: () => ({ wikiVault: { baseUrl: '', pagePrefix: 'projects/' } }),
    mode: 'local',
  } as never;

  function fakeWsCtx() {
    const entity = () => ({ id: 'ws-1', attachSession: async () => {} });
    return {
      get: (name: string) => {
        if (name === 'workspaceRegistry') return {
          resolveByPath: async (p: string) => (p === '/ws/main' ? entity() : undefined),
          create: async () => entity(),
        };
        return undefined;
      },
    };
  }

  it('local versionless chain wake is refused before producing a V context or local phase card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vorch-kbwire-'));
    try {
      // getKbUrlBase=()=>'':completeTask 交付闸与 V 前置校验同走 strict local（否则 kb_url="" 在闸处即被拦，测不到下游透传）
      const svc = new KanbanService(new FileEventStore(dir), () => '');
      const chain = await svc.createChain({ title: 'c', ownerSessionId: 's', workspaceDir: '/ws/main' }, 'human');
      const card = await svc.createSpecCard(chain.id, { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
      await svc.approveSpecCard(card.id, 'human');

      let lastContext = '';
      const lastCreated = { assignee: '', mode: '' };
      const events: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
      const pending: Promise<void>[] = [];
      const agent = {
        followup: vi.fn((msg: { content: { text: string }[] }) => {
          pending.push((async () => {
            const text = msg.content.map((b) => b.text).join('\n');
            lastContext = text;
            const m = text.match(/NEXT_TASK_ASSIGNEE=(\w+) MODE=([\w-]+)/);
            if (!m) return;
            await svc.createTask({ chainId: chain.id, title: `phase-${m[2]}`, assignee: m[1] as never, mode: m[2] as never }, 'v');
            events.push({ name: 'kanban_create', arguments: { assignee: m[1], mode: m[2] } });
            lastCreated.assignee = m[1];
            lastCreated.mode = m[2];
          })());
        }),
        whenIdle: async () => { await Promise.all(pending); },
        session: { events },
      };
      const agents = {
        create: vi.fn(async (opts: { setup?: (c: never) => void }) => {
          opts.setup?.({
            on: () => () => {},
            get: (name: string) => name === 'agentPresets' ? { mount: async () => {} } : undefined,
            tools: { register: () => () => {} },
          } as never);
          return { agent };
        }),
        resume: vi.fn(async () => ({ agent })),
      };
      const orch = new VOrchestrator(fakeWsCtx() as never, svc, agents as never, localConfigProvider, new Map(), {} as unknown as WikiVaultClient);
      const decision = svc.evaluateLegacyExecution({ site: 'v-wake', kind: 'chain', chainId: chain.id });
      expect(decision).toMatchObject({ action: 'refuse', reason: 'legacy-execution-disabled' });
      const before = await svc.snapshot();
      await orch.wakeV(chain.id);
      expect(await svc.snapshot()).toEqual(before);
      expect(lastCreated).toEqual({ assignee: '', mode: '' });
      expect(lastContext).toBe('');
      expect(events).toEqual([]);
      expect(agents.create).not.toHaveBeenCalled();
      expect(agents.resume).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
