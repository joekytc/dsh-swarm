// tests/dispatcher/v2-role-state-authority.test.ts
// S3 RED: the V2 role model must not be able to seal a task into blocked
// from a prompt sentence. State writes belong to the server-side FailureFact
// gate (S1/S2); the prompt only states facts, and the tool surface must not
// expose kanban_block on an adopted V2 chain.
import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { installRoleTools } from '../../src/roles/toolsets.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { approvedPolicyAdmission } from '../helpers/v2-admission-fixture.js';

const src = (rel: string) => fileURLToPath(new URL('../../src/' + rel, import.meta.url));

const ROLES = ['v', 'p', 'w', 'd', 'pt', 'dt'] as const;
type Role = typeof ROLES[number];

function fakeKanban(executionContractVersion: 2 | null) {
  const task = { id: 't-1', chainId: 'ch-1', assignee: 'p', mode: 'openspec', status: 'running' };
  const chain = { id: 'ch-1', executionContractVersion };
  return {
    snapshot: async () => ({
      tasks: new Map<string, unknown>([['t-1', task]]),
      chains: new Map<string, unknown>([['ch-1', chain]]),
      events: [] as unknown[],
    }),
  };
}

async function registered(role: Role, executionContractVersion: 2 | null): Promise<string[]> {
  const names: string[] = [];
  const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
  await installRoleTools(ctx as never, role, {
    kanban: fakeKanban(executionContractVersion) as never,
    wiki: {} as never,
    taskId: 't-1',
  });
  return names;
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function realV2Task() {
  const dir = mkdtempSync(join(tmpdir(), 'v2-state-authority-'));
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
    title: 'v2 role state authority', ownerSessionId: 'owner', workspaceDir: fixture.tempDir,
    executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
  }, 'human');
  const spec = await service.createSpecCard(chain.id, {
    problem: 'p', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o',
  }, 'human');
  await service.approveSpecCard(spec.id, 'human');
  const task = await service.createTask({ chainId: chain.id, title: 'V', assignee: 'v', mode: 'kb' }, 'v');
  return { service, task };
}

describe('S3 — structured error routes (no prompt-tool imperative)', () => {
  it('RoleContractErrorRoute exposes machine facts, not a free-form action string', () => {
    const text = readFileSync(src('domain/role-contract.ts'), 'utf8');
    const iface = text.slice(text.indexOf('export interface RoleContractErrorRoute'), text.indexOf('export interface RoleContractRecovery'));
    expect(iface).toContain('reasonCode:');
    expect(iface).toContain("owner: 'system' | 'human-decision' | 'human-env' | 'agent'");
    expect(iface).toContain('machineCheck:');
    expect(iface).toContain('nextAction:');
    expect(iface).not.toMatch(/^\s*action\s*:/m);
  });

  it('no errorRoutes construction site in V2 src still carries an action: field', () => {
    const files = [
      'dispatcher/contract-view.ts',
      'dispatcher/v-orchestrator.ts',
      'dispatcher/contract-context.ts',
      'helpers/contract-prompt-fixture.ts',
    ];
    for (const file of files) {
      const path = file.startsWith('helpers/')
        ? fileURLToPath(new URL('../../tests/' + file, import.meta.url))
        : src(file);
      const text = readFileSync(path, 'utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].includes('errorRoutes:')) continue;
        const window = lines.slice(i, i + 20).join('\n');
        expect(window, file + ':' + (i + 1)).not.toMatch(/\baction\s*:/);
      }
    }
  });

  it('V2 prompt files contain no kanban_block( tool-call imperative', () => {
    for (const file of [
      'dispatcher/contract-context.ts',
      'dispatcher/contract-view.ts',
      'dispatcher/v-orchestrator.ts',
    ]) {
      const text = readFileSync(src(file), 'utf8');
      expect(text, file).not.toContain('kanban_block(');
      expect(text, file).not.toContain('按错误路由阻塞');
    }
  });

  it('renderRoleContract states facts only: no tool call, with reasonCode and owner', () => {
    const fixture = promptFixture();
    for (const row of fixture.matrix) {
      const rendered = renderRoleContract(row.view as never);
      expect(rendered, row.role + '/' + row.scenario).not.toContain('kanban_block(');
      expect(rendered, row.role + '/' + row.scenario).not.toContain('按错误路由阻塞');
      expect(rendered, row.role + '/' + row.scenario).not.toContain('-> kanban_block');
      expect(rendered, row.role + '/' + row.scenario).toContain('reasonCode=contract-context-unavailable');
      expect(rendered, row.role + '/' + row.scenario).toContain('owner=');
    }
  });
});

describe('S3 — V2 role tool surface has no second blocked write channel', () => {
  it('adopted V2 chains do not register kanban_block for any role', async () => {
    for (const role of ROLES) {
      const names = await registered(role, 2);
      expect(names, role).not.toContain('kanban_block');
    }
  });

  it('legacy chains keep kanban_block for worker roles; V has no self-block channel', async () => {
    for (const role of ROLES) {
      const names = await registered(role, null);
      if (role === 'v') expect(names, role).not.toContain('kanban_block');
      else expect(names, role).toContain('kanban_block');
    }
  });

  it('production V2 chain: installing role tools never writes task/blocked', async () => {
    const { service, task } = await realV2Task();
    const names: string[] = [];
    const ctx = { tools: { register: vi.fn((def: { name?: string }) => { names.push(def.name ?? ''); }) } };
    await installRoleTools(ctx as never, 'p', {
      kanban: service, wiki: {} as never, taskId: task.id,
    });
    expect(names).not.toContain('kanban_block');
    const state = await service.snapshot();
    expect(state.events.filter(e => e.taskId === task.id && e.kind === 'task/blocked')).toHaveLength(0);
  });
});
