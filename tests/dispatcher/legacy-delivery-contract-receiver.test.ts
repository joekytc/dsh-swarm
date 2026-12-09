import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { parseChainReport } from '../../src/domain/im-message.js';
import { buildContext } from '../../src/dispatcher/task-context.js';

const configProvider = { mode: 'remote', getEffective: () => ({}) } as never;

let dshHome: string;
let previousDshHome: string | undefined;

beforeEach(() => {
  previousDshHome = process.env.DSH_HOME;
  dshHome = mkdtempSync(join(tmpdir(), 'legacy-contract-receiver-dsh-home-'));
  process.env.DSH_HOME = dshHome;
});

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousDshHome;
  rmSync(dshHome, { recursive: true, force: true });
});

function completeKeysOf(prompt: string): string[] {
  const line = prompt.split('\n').find(candidate => candidate.startsWith('- complete metadata fields:'));
  expect(line, 'prompt must declare one complete-metadata line').toBeDefined();
  return line!.slice('- complete metadata fields:'.length).split(',').map(value => value.trim()).filter(Boolean);
}

function schemaOf(prompt: string): Record<string, unknown> {
  const line = prompt.split('\n').find(candidate => candidate.startsWith('- exact output schema:'));
  expect(line, 'prompt must declare one exact output schema').toBeDefined();
  return JSON.parse(line!.slice('- exact output schema:'.length).trim()) as Record<string, unknown>;
}

function metadataFor(role: 'p' | 'pt' | 'dt' | 'd' | 'w', keys: readonly string[], options: { v1?: boolean } = {}): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  for (const key of keys) {
    switch (key) {
      case 'artifacts_path':
        metadata.artifacts_path = '/repo/openspec/changes/a';
        break;
      case 'pt_decision':
        metadata.pt_decision = { needed: false };
        break;
      case 'checklist_contract':
        metadata.checklist_contract = {
          checklistContractVersion: 1,
          artifactsPath: '/repo/openspec/changes/a',
          tasksPath: '/repo/openspec/changes/a/tasks.md',
        };
        break;
      case 'review_evidence':
        metadata.review_evidence = role === 'dt'
          ? {
              verdict: 'pass',
              issues: [],
              test: { exit: 0, runner: 'vitest' },
              build: { exit: 0 },
              lint: { exit: 0 },
              diff: { files: ['src/a.ts'] },
              git: { branch: 'feat/a' },
              openCodeReview: { conclusion: 'pass' },
              tdd: { test_files: ['src/a.test.ts'], test_first: true },
            }
          : { verdict: 'pass', issues: [] };
        break;
      case 'artifacts_path|review_evidence.reviewPage|reviewPage':
        metadata.artifacts_path = '/repo/openspec/changes/a';
        break;
      case 'changed_files':
        metadata.changed_files = ['src/a.ts'];
        break;
      case 'branch':
        metadata.branch = 'feat/a';
        break;
      case 'commit_hash|push':
        metadata.commit_hash = 'deadbeef';
        break;
      case 'worktree_dir':
        metadata.worktree_dir = '/repo/.worktrees/feature';
        break;
      case 'tdd':
        metadata.tdd = { test_files: ['src/a.test.ts'], test_first: true };
        break;
      case 'kb_url':
        metadata.kb_url = 'https://kb.example/#/page/projects/repo/ch_1/t_1.md';
        break;
      case 'page_path':
        metadata.page_path = 'projects/repo/ch_1/t_1.md';
        break;
      default:
        throw new Error(`test cannot materialize advertised key: ${key}`);
    }
  }
  return metadata;
}

async function complete(
  service: KanbanService,
  taskId: string,
  role: 'p' | 'pt' | 'dt' | 'd' | 'w',
  metadata: Record<string, unknown>,
): Promise<void> {
  if ((await service.snapshot()).tasks.get(taskId)?.status !== 'running') {
    await service.claimTask(taskId, 'system');
  }
  const task = await service.completeTask(taskId, {
    summary: `${role} receiver-minimal delivery`,
    metadata,
    completedAt: Date.now(),
  }, role, { boundTaskId: taskId });
  expect(task.status).toBe('done');
}

async function withLegacyChain(
  label: string,
  run: (service: KanbanService, chainId: string) => Promise<void>,
  checklistContractVersion?: 1,
): Promise<void> {
  const storage = mkdtempSync(join(tmpdir(), `legacy-contract-receiver-${label}-`));
  try {
    const service = new KanbanService(new FileEventStore(storage));
    const chain = await service.createChain({
      title: label,
      ownerSessionId: 'session',
      workspaceDir: '/repo',
      ...(checklistContractVersion === 1 ? { checklistContractVersion: 1 as const } : {}),
    }, 'human');
    await run(service, chain.id);
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
}

describe('legacy delivery contract matches the real receiver', () => {
  it('P advertises only the non-checklist receiver keys and the minimal delivery completes', async () => {
    await withLegacyChain('p', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      const prompt = buildContext(configProvider, task, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);
      const schema = schemaOf(prompt);

      expect(keys).toEqual(['artifacts_path', 'pt_decision']);
      expect(schema.required).toEqual(['artifacts_path', 'pt_decision']);
      expect(JSON.stringify(schema)).not.toContain('execution_plan');
      expect(JSON.stringify(schema)).not.toContain('pt_risk');
      expect(JSON.stringify(schema)).not.toContain('checklist_contract');
      await complete(service, task.id, 'p', metadataFor('p', keys));
    });
  });

  it('PT advertises verdict/issues plus one artifact alias and completes without review_evidence.target', async () => {
    await withLegacyChain('pt', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await complete(service, p.id, 'p', metadataFor('p', ['artifacts_path', 'pt_decision']));
      const pt = await service.createTask({ chainId, title: 'PT', assignee: 'pt', mode: 'review-plan', parents: [p.id] }, 'v');
      const prompt = buildContext(configProvider, pt, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);
      const schema = schemaOf(prompt);

      expect(keys).toEqual(['review_evidence', 'artifacts_path|review_evidence.reviewPage|reviewPage']);
      expect(JSON.stringify(schema)).not.toContain('target');
      await complete(service, pt.id, 'pt', metadataFor('pt', keys));
      const stored = (await service.snapshot()).handoffs.get(pt.id)!.metadata['review_evidence'] as Record<string, unknown>;
      expect(stored).not.toHaveProperty('target');
    });
  });

  it('PT accepts the nested review_evidence.reviewPage alias when artifacts_path is absent', async () => {
    await withLegacyChain('pt-review-page', async (service, chainId) => {
      const pt = await service.createTask({ chainId, title: 'PT', assignee: 'pt', mode: 'review-plan' }, 'v');
      await complete(service, pt.id, 'pt', {
        review_evidence: {
          verdict: 'pass',
          issues: [],
          reviewPage: { pagePath: 'projects/repo/review/pt.md', kbUrl: 'https://kb.example/#/page/projects/repo/review/pt.md' },
        },
      });
    });
  });

  it('DT advertises the build|typecheck alternative explicitly while submitting one structured key', async () => {
    await withLegacyChain('dt-build-typecheck', async (service, chainId) => {
      const d = await service.createTask({ chainId, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await complete(service, d.id, 'd', metadataFor('d', ['changed_files', 'commit_hash|push', 'tdd']));
      const dt = await service.createTask({ chainId, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      const prompt = buildContext(configProvider, dt, await service.snapshot(), false);

      expect(prompt).toContain('build|typecheck');
      await complete(service, dt.id, 'dt', metadataFor('dt', ['review_evidence']));
    });
  });

  it('W2 advertises only kb_url/page_path and its minimal delivery completes', async () => {
    await withLegacyChain('w2', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await complete(service, p.id, 'p', metadataFor('p', ['artifacts_path', 'pt_decision']));
      const w2 = await service.createTask({ chainId, title: 'W2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      const prompt = buildContext(configProvider, w2, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['kb_url', 'page_path']);
      expect(prompt).not.toContain('optional W3 report');
      await complete(service, w2.id, 'w', metadataFor('w', keys));
    });
  });

  it('D distinguishes ordinary legacy from checklist-v1 and both advertised minimums complete', async () => {
    await withLegacyChain('d', async (service, chainId) => {
      const d = await service.createTask({ chainId, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      const prompt = buildContext(configProvider, d, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['changed_files', 'commit_hash|push', 'tdd']);
      expect((schemaOf(prompt).required as string[])).not.toContain('worktree_dir');
      await complete(service, d.id, 'd', metadataFor('d', keys));
    });

    await withLegacyChain('d-v1', async (service, chainId) => {
      const d = await service.createTask({ chainId, title: 'D v1', assignee: 'd', mode: 'execute' }, 'v');
      const prompt = buildContext(configProvider, d, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['changed_files', 'commit_hash|push', 'tdd', 'worktree_dir']);
      expect(prompt).toContain('checklist-v1 链的 worktree_dir(absolute execution path)');
      await complete(service, d.id, 'd', metadataFor('d', keys, { v1: true }));
    }, 1);
  });

  it('DT and its resume advertise review_evidence, not D completion keys, and the minimum completes', async () => {
    await withLegacyChain('dt', async (service, chainId) => {
      const d = await service.createTask({ chainId, title: 'D', assignee: 'd', mode: 'execute' }, 'v');
      await complete(service, d.id, 'd', metadataFor('d', ['changed_files', 'commit_hash|push', 'tdd']));
      const dt = await service.createTask({ chainId, title: 'DT', assignee: 'dt', mode: 'review-impl', parents: [d.id] }, 'v');
      await service.claimTask(dt.id, 'system');
      await service.comment(dt.id, 'resume review', 'human');
      const prompt = buildContext(configProvider, dt, await service.snapshot(), true);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['review_evidence']);
      expect(prompt).toContain('complete metadata: review_evidence');
      expect(prompt).not.toContain('complete metadata: changed_files');
      const schemaLine = prompt.split('\n').find(line => line.startsWith('- exact output schema:'))!;
      const schema = JSON.parse(schemaLine.slice('- exact output schema:'.length)) as Record<string, unknown>;
      expect(JSON.stringify(schema)).not.toContain('target');
      expect(JSON.stringify(schema)).toContain('openCodeReview');
      await complete(service, dt.id, 'dt', metadataFor('dt', keys));
    });
  });

  it('legacy W3 uses the D-parent phase and advertises the consumer-compatible optional report shape', async () => {
    await withLegacyChain('w3', async (service, chainId) => {
      const p = await service.createTask({ chainId, title: 'P', assignee: 'p', mode: 'openspec' }, 'v');
      await complete(service, p.id, 'p', metadataFor('p', ['artifacts_path', 'pt_decision']));
      const w2 = await service.createTask({ chainId, title: 'W2', assignee: 'w', mode: 'kb', parents: [p.id] }, 'v');
      await complete(service, w2.id, 'w', metadataFor('w', ['kb_url', 'page_path']));
      const d = await service.createTask({ chainId, title: 'D', assignee: 'd', mode: 'execute', parents: [w2.id] }, 'v');
      await complete(service, d.id, 'd', metadataFor('d', ['changed_files', 'commit_hash|push', 'tdd']));
      const w3 = await service.createTask({ chainId, title: 'W3', assignee: 'w', mode: 'kb', parents: [d.id] }, 'v');
      const state = await service.snapshot();
      const w2Prompt = buildContext(configProvider, w2, state, false);
      const w3Prompt = buildContext(configProvider, w3, state, false);
      const keys = completeKeysOf(w3Prompt);
      const reportShapeLine = w3Prompt.split('\n').find(line => line.startsWith('- optional W3 report fields:'));

      expect(completeKeysOf(w2Prompt)).toEqual(['kb_url', 'page_path']);
      expect(keys).toEqual(['kb_url', 'page_path']);
      expect(w2Prompt).not.toContain('optional W3 report fields:');
      expect(reportShapeLine).toBeDefined();
      expect(reportShapeLine).toContain('requirement,status,branch,acceptance,verification,leftovers,todos');
      const report = {
        requirement: 'ship', status: 'done', branch: 'feat/a', acceptance: 'ok', verification: 'tests',
        leftovers: [], todos: [],
      };
      expect(parseChainReport(report)).toEqual(report);
      await complete(service, w3.id, 'w', metadataFor('w', keys));
    });
  });

  it('W2 resume from its body task keeps the receiver schema', async () => {
    await withLegacyChain('w2-resume-receiver', async (service, chainId) => {
      const w2 = await service.createTask({
        chainId, title: 'W2', assignee: 'w', mode: 'kb',
        body: '产出路径规则：projects/repo/ch_1/t_1.md（禁止自造路径）',
      }, 'v');
      await service.claimTask(w2.id, 'system');
      await service.comment(w2.id, 'resume W2', 'human');
      const prompt = buildContext(configProvider, w2, await service.snapshot(), true);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['kb_url', 'page_path']);
      expect(prompt).toContain('## Body');
      expect(prompt).toContain('projects/repo/ch_1/t_1.md');
      expect(prompt).toContain('- exact output schema:');
      await complete(service, w2.id, 'w', metadataFor('w', keys));
    });
  });

  it('P only adds checklist_contract when the chain is checklist-v1', async () => {
    await withLegacyChain('p-v1', async (service, chainId) => {
      const task = await service.createTask({ chainId, title: 'P v1', assignee: 'p', mode: 'openspec' }, 'v');
      const prompt = buildContext(configProvider, task, await service.snapshot(), false);
      const keys = completeKeysOf(prompt);

      expect(keys).toEqual(['artifacts_path', 'pt_decision', 'checklist_contract']);
      expect(schemaOf(prompt).required).toEqual(keys);
      await complete(service, task.id, 'p', metadataFor('p', keys, { v1: true }));
    }, 1);
  });
});
