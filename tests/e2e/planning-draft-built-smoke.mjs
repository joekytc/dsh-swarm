import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMainSessionTools, planningBySession } from '../../lib/tools/main-session-tools.js';
import { OPENSPEC_FIRST_CARD } from '../../lib/routes/prefix-router.js';
import { KanbanService } from '../../lib/domain/kanban-service.js';
import { FileEventStore } from '../../lib/domain/event-store.js';
import { PlanningScanJournal } from '../../lib/services/planning-scan-journal.js';
import { FileContractArtifactStore } from '../../lib/services/contract-artifacts.js';
import { WikiError } from '../../lib/wiki/wiki-vault-client.js';
import { Config } from '../../lib/config.js';
import { extractChecklistJson } from '../../lib/domain/planning-checklist.js';

const root = await mkdtemp(join(tmpdir(), 'swarm-built-planning-'));
const previousTimeout = OPENSPEC_FIRST_CARD.timeoutMs;
OPENSPEC_FIRST_CARD.timeoutMs = 0;
try {
  for (const accepted of [false, true]) {
    planningBySession.clear();
    const scope = join(root, accepted ? 'accepted' : 'declined');
    const repo = join(scope, 'repo');
    const artifacts = join(scope, 'artifacts');
    await mkdir(repo, { recursive: true });
    await mkdir(artifacts);
    const service = new KanbanService(new FileEventStore(join(scope, 'events')), undefined,
      new PlanningScanJournal(join(scope, 'planning')), undefined, () => 'acceptance');
    const pages = new Set();
    const wiki = {
      async search() { return [...pages].map(path => ({ path })); },
      async write(path, body) { const target = join(scope, 'kb', path); await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, body); pages.add(path); return { path }; },
      async read(path) { try { return { path, rawMd: await readFile(join(scope, 'kb', path), 'utf8') }; }
        catch (error) { if (error.code === 'ENOENT') throw new WikiError('kb-rejected', 404); throw error; } },
    };
    let questions = 0;
    const tools = new Map();
    const config = Config({ storageDir: scope, contracts: { v2Admission: 'acceptance' } });
    const context = { get(name) {
      if (name === 'kanban') return { service };
      if (name === 'tools') return { register(tool) { tools.set(tool.name, tool); return () => {}; } };
      if (name === 'wiki') return wiki;
      if (name === 'userQuestions') return { async ask(request) {
        questions++;
        assert.match(request.questions[0].question, /启动/);
        assert.match(request.questions[0].detail, /Documentation.*only delivery/);
        return { answers: [{ id: 'planning-policy-approval', selected: [accepted ? '确认清单并开工' : '取消并保留草稿'] }] };
      } };
    } };
    registerMainSessionTools(context, { mode: 'remote', getEffective: () => config },
      { contractArtifactStore: new FileContractArtifactStore(artifacts) });
    const exec = { agent: { session: { header: { id: `built-${accepted}`, cwd: repo, origin: 'user', delegationDepth: 0, agentPreset: 'swarm' } },
      ctx: { get(name) { if (name === 'tools') return { schemas: () => [] }; if (name === 'agentPresets') return { list: async () =>
        ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm'].map(id => ({ id })) }; } } }, signal: new AbortController().signal };
    const route = tools.get('kanban_route');
    await route.execute({ intent: 'plan', message: 'Documentation-only delivery' }, exec);
    const checklist = { requirementName: 'Documentation-only delivery', targetBranch: 'feature/docs',
      spec: { problem: 'Document the workflow', solution: 'Update documentation', user_stories: ['Read the workflow'], impl_decisions: [], testing: 'Review documentation', out_of_scope: 'Source changes' },
      manifest: { repo: { localPath: repo, dirtyFiles: [] }, files: [] }, clarifications: [{ q: 'Scope?', a: 'Documentation only' }], doubts: [],
      sources: [{ type: '其他', url: '', note: 'Built artifact smoke input' }], prdCollection: [], tddPlan: { version: 1, mode: 'tdd', docsOnly: true } };
    const saved = await tools.get('planning_checklist_save').execute({ checklist: JSON.stringify({ checklist }) }, exec);
    assert.equal(saved.status, 'draft');
    assert.equal(questions, 0);
    assert.equal(extractChecklistJson((await wiki.read(saved.ref)).rawMd).status, 'draft');
    planningBySession.clear();
    const result = await route.execute({ intent: 'openspec', message: '确认开工' }, exec);
    assert.equal(questions, 1, JSON.stringify(result));
    const state = await service.snapshot();
    assert.equal(state.chains.size, accepted ? 1 : 0, JSON.stringify(result));
    if (accepted) {
      assert.equal(result.approved, true);
      planningBySession.clear();
      const repeated = await route.execute({ intent: 'openspec', message: '开工' }, exec);
      assert.equal(repeated.chainId, result.chainId);
      assert.equal(questions, 1);
      assert.equal((await service.snapshot()).chains.size, 1);
    } else {
      assert.equal(result.approved, false);
      assert.equal(result.reason, 'declined');
      assert.equal(state.tasks.size, 0);
      assert.equal(extractChecklistJson((await wiki.read(saved.ref)).rawMd).status, 'draft');
    }
  }
  process.stdout.write('built planning smoke: 2/2 pass (approve/recover and decline/preserve)\n');
} finally {
  OPENSPEC_FIRST_CARD.timeoutMs = previousTimeout;
  planningBySession.clear();
  await rm(root, { recursive: true, force: true });
}
