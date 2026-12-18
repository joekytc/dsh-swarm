import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import { handleOpenspecRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { PlanningScanJournal } from '../../src/services/planning-scan-journal.js';
import { approvePlanningChecklist, acceptingV2UserQuestions } from '../helpers/planning-approval-fixture.js';

vi.mock('../../src/services/capability-probe.js', () => ({
  createCapabilityProbe: vi.fn(() => { throw new Error('capability probe must not run during /openspec'); }),
}));

const baselineSha = 'a'.repeat(40);
const capabilities = {
  openspec: { layout: true, validator: 'local', state: 'available' },
  skills: { installed: ['llm-wiki-skill'], state: 'available' },
  presets: { registered: ['kanban-v'], state: 'available' },
  mcp: { tapd: true, semble: false, codegraph: false },
  ocr: { available: false, mode: 'degraded', state: 'degraded' },
} as const;
const original = { ...OPENSPEC_FIRST_CARD };

afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, original); });

async function createCard(explicitBase: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'prefix-baseline-'));
  const service = new KanbanService(new FileEventStore(dir), undefined,
    new PlanningScanJournal(join(dir, 'planning-journal')), undefined, () => 'acceptance');
  const repoDir = '/ws/repo';
  const targetBranch = 'feat/work';
  const draft = {
    spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
    manifest: { repo: { localPath: repoDir, dirtyFiles: [] }, files: [] },
    clarifications: [{ q: 'scope?', a: 'implement the frozen checklist' }], doubts: [],
    sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: 'spec' }], prdCollection: [],
    tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, capabilities, targetBranch,
    ...(explicitBase ? { targetRepos: [{ path: repoDir, role: 'primary', baseBranch: 'master', targetBranch,
      baselineSha, mergeTarget: null }] } : {}),
  } as unknown as PlanningChecklist;
  const { checklist, artifactStore } = await approvePlanningChecklist(draft,
    { sessionId: 'session_main', repoDir, baselineSha });
  if (explicitBase) {
    expect(checklist.executionContract?.policy.body.repo).toMatchObject({
      baseBranch: 'master', targetBranch: 'feat/work', baselineSha, mergeTarget: null,
    });
  }
  OPENSPEC_FIRST_CARD.timeoutMs = 10;
  OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
  const result = await handleOpenspecRoute('/openspec: confirm', service, DEFAULT_PREFIX_ROUTES,
    { workspaceDir: repoDir, checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main',
    { contractArtifactStore: artifactStore, v2Admission: { mode: 'acceptance' }, userQuestions: acceptingV2UserQuestions,
      execution: { agent: { session: { id: 'live-main' } } } });
  expect(result.specCardId, JSON.stringify(result)).toBeDefined();
  return (await service.snapshot()).specCards.get(result.specCardId!)!;
}

describe('openspec SpecCard attachments from approved repositories', () => {
  it('attaches every targetRepos entry in approved order while leaving the legacy single-repo body unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prefix-multi-attach-'));
    const service = new KanbanService(new FileEventStore(dir), undefined,
      new PlanningScanJournal(join(dir, 'planning-journal')), undefined, () => 'acceptance');
    const repoDir = '/ws/repo';
    const additionalDir = '/ws/repo-b';
    const targetBranch = 'feat/work';
    const draft = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: repoDir, dirtyFiles: [] }, files: [] },
      clarifications: [{ q: 'scope?', a: 'implement the frozen checklist' }], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: 'spec' }], prdCollection: [],
      tddPlan: { version: 1, mode: 'tdd', docsOnly: true }, capabilities, targetBranch,
      targetRepos: [
        { path: repoDir, role: 'primary', baseBranch: 'master', targetBranch, baselineSha, mergeTarget: null },
        { path: additionalDir, role: 'additional', baseBranch: 'master', targetBranch, baselineSha: 'b'.repeat(40), mergeTarget: null },
      ],
    } as unknown as PlanningChecklist;
    const { checklist, artifactStore } = await approvePlanningChecklist(draft,
      { sessionId: 'session_main', repoDir, baselineSha, additionalBaselines: ['b'.repeat(40)] });
    OPENSPEC_FIRST_CARD.timeoutMs = 10;
    OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const result = await handleOpenspecRoute('/openspec: confirm', service, DEFAULT_PREFIX_ROUTES,
      { workspaceDir: repoDir, checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main',
      { contractArtifactStore: artifactStore, v2Admission: { mode: 'acceptance' }, userQuestions: acceptingV2UserQuestions,
        execution: { agent: { session: { id: 'live-main' } } } });
    const card = (await service.snapshot()).specCards.get(result.specCardId!)!;
    expect(card.attachments.filter(item => item.kind === 'file-prefetch').map(item => item.ref))
      .toEqual([repoDir, additionalDir]);
    expect(card.attachments.filter(item => item.kind === 'file-prefetch').map(item => item.name))
      .toEqual(['需求澄清清单(仓库事实)', '需求澄清清单(仓库事实 #2)']);
    expect(card.status).toBe('approved');
  });
});

describe('openspec card baseline from the approved policy', () => {
  it('stores baseBranch as baselineRef while retaining the delivery targetBranch', async () => {
    const card = await createCard(true);
    expect(card).toMatchObject({ targetBranch: 'feat/work', baselineRef: 'master', baselineSha });
  });

  it('preserves targetBranch as the baselineRef for a legacy policy', async () => {
    const card = await createCard(false);
    expect(card).toMatchObject({ targetBranch: 'feat/work', baselineRef: 'feat/work', baselineSha });
  });
});
