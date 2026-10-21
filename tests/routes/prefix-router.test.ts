import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parsePrefix, handlePlanRoute, handleOpenspecRoute, handleLearningRoute, OPENSPEC_FIRST_CARD } from '../../src/routes/prefix-router.js';
import { KanbanService } from '../../src/domain/kanban-service.js';
import { FileEventStore } from '../../src/domain/event-store.js';
import type { PlanningChecklist } from '../../src/domain/planning-checklist.js';
import type { CapabilityInput, CapabilityProbe } from '../../src/domain/capability.js';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';

const cfg = DEFAULT_PREFIX_ROUTES;
const FIRST_CARD_DEFAULTS = { ...OPENSPEC_FIRST_CARD };

const capabilityInput = (over: Partial<CapabilityInput> = {}): CapabilityInput => ({
  workspaceDir: '/ws',
  hasNodeToolchain: true,
  openspec: { cli: { present: false }, layout: true },
  installedSkills: ['llm-wiki-skill'],
  registeredPresets: ['kanban-v'],
  mcpServers: ['tapd'],
  requiredPresets: [],
  requiredMcp: [],
  ocr: { cliPresent: false },
  ...over,
});

const fakeProbe = (input: CapabilityInput): CapabilityProbe => ({ probe: async () => input });

/** 新链验证声明（P0-6）：manual 形态无需解析基线，便于纯单测。 */
const MANUAL_VERIFICATION = { version: 1 as const, mode: 'manual' as const, reason: '目标仓库无验证设施', manual: ['人工核对结果'] };

const planChecklist = (): PlanningChecklist => ({
  spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
  manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
  clarifications: [], doubts: [],
  sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
  verification: MANUAL_VERIFICATION,
});


describe('prefix router', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });
  it('detects plan prefix and strips it', () => {
    const r = parsePrefix('/plan: 优化登录模块 / 项目A / auth API', cfg);
    expect(r.kind).toBe('plan');
    expect(r.rest).toContain('优化登录模块');
  });
  it('detects openspec prefix', () => {
    expect(parsePrefix('/openspec: 确认执行', cfg).kind).toBe('openspec');
  });
  it('plain message is none', () => {
    expect(parsePrefix('帮我看看这个', cfg).kind).toBe('none');
  });
  it('distinguishes from slash commands', () => {
    expect(parsePrefix('/plan 项目X', cfg).kind).toBe('none'); // 斜杠命令不带冒号
    expect(parsePrefix('/execute-plan t_1', cfg).kind).toBe('none');
  });
  it('v2: /plan: 零副作用——不建链、不建规格卡、不建任务卡', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-'))));
    const r = await handlePlanRoute('/plan: 优化登录', svc, cfg, 'session_main');
    expect(r.kind).toBe('plan');
    expect(r.chainId).toBeUndefined();
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
  });

  it('v2: /openspec: 用清单建链+规格卡六段+附件+批准', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr2-'))));
    const checklist: PlanningChecklist = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      verification: MANUAL_VERIFICATION,
    };
    // 防线D：建链成功后会同步等首卡——既有用例注入短超时，避免默认 120s 挂住（本用例无 V 建卡 → {pending:true}）
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist, checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    expect(r.kind).toBe('openspec');
    expect(r.chainId).toBeDefined();
    expect(r.specCardId).toBeDefined();
    const state = await svc.snapshot();
    const chain = state.chains.get(r.chainId!)!;
    expect(chain.status).toBe('executing');
    expect(chain.workspaceDir).toBe('/ws');
    const card = state.specCards.get(r.specCardId!)!;
    expect(card.status).toBe('approved');
    expect(card.sections.problem).toBe('p');
    expect(card.attachments.some((a) => a.kind === 'file-prefetch' && a.ref === '/ws/repo')).toBe(true);
    expect(card.attachments.some((a) => a.kind === 'kb' && a.ref === 'projects/ws/checklists/session_main.md')).toBe(true);
    // 0.5.2：所有新 /openspec 链启用 checklist contract v1
    expect(chain.checklistContractVersion).toBe(1);
  });

  it('v2: /openspec: 清单 targetBranch → 规格卡真源字段落库（缺省 null）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr2b-'))));
    const mkChecklist = (targetBranch?: string): PlanningChecklist => ({
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      verification: MANUAL_VERIFICATION,
      ...(targetBranch !== undefined ? { targetBranch } : {}),
    });
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r1 = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist: mkChecklist('release/1.0'), checklistRef: 'projects/ws/checklists/s.md' }, 'session_main');
    expect((await svc.snapshot()).specCards.get(r1.specCardId!)!.targetBranch).toBe('release/1.0');
    const r2 = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws', checklist: mkChecklist(), checklistRef: 'projects/ws/checklists/s.md' }, 'session_main');
    expect((await svc.snapshot()).specCards.get(r2.specCardId!)!.targetBranch).toBeNull();
  });

  it('新链缺 verification → 拒绝建链并指回需求澄清', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-ver1-'))));
    const { verification: _omit, ...noVerification } = planChecklist();
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: noVerification as PlanningChecklist, checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.approved).toBe(false);
    expect(r.reason).toBe('verification-missing');
    expect(r.guidance).toContain('/plan:');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events.length).toBe(0);
  });

  it('新链 manual 声明 → 规格卡携带 verification（不用解析基线）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-ver2-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main');
    expect(r.approved).not.toBe(false);
    const card = (await svc.snapshot()).specCards.get(r.specCardId!)!;
    expect(card.verification).toEqual(MANUAL_VERIFICATION);
  });

  it('workspace-unknown 护栏：workspaceDir 缺失时 fail-fast，禁止建链建卡', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr3-'))));
    const checklist: PlanningChecklist = {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      verification: MANUAL_VERIFICATION,
    };
    for (const ws of [null, '', '   ']) {
      const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: ws, checklist, checklistRef: 'projects/checklists/session_main.md' }, 'session_main');
      expect(r.kind).toBe('openspec');
      expect(r.approved).toBe(false);
      expect(r.reason).toBe('workspace-unknown');
      expect(r.guidance).toContain('/plan:');
      expect(r.chainId).toBeUndefined();
      expect(r.specCardId).toBeUndefined();
    }
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.specCards.size).toBe(0);
    expect(state.tasks.size).toBe(0);
    expect(state.events.length).toBe(0); // 零事件：未产生任何链/卡副作用
  });

  it('detects learning prefix (default and custom)', () => {
    expect(parsePrefix('/learning 优化登录', cfg).kind).toBe('learning');
    expect(parsePrefix('/learning 优化登录', cfg).rest).toContain('优化登录');
    expect(parsePrefix('/learning 优化登录', { plan: '/plan:', openspec: '/openspec:', learning: '/沉淀:', send: '/sms' }).kind).toBe('none');
    expect(parsePrefix('/沉淀: x', { plan: '/plan:', openspec: '/openspec:', learning: '/沉淀:', send: '/sms' }).kind).toBe('learning');
  });

  it('detects send prefix (/sms)：bare、blocked 子命令、自定义前缀', () => {
    expect(parsePrefix('/sms', cfg).kind).toBe('send');
    expect(parsePrefix('/sms', cfg).rest).toBe('');
    expect(parsePrefix('/sms blocked ch_1', cfg).kind).toBe('send');
    expect(parsePrefix('/sms blocked ch_1', cfg).rest).toBe('blocked ch_1');
    expect(parsePrefix('/sms ch_9abc', cfg).rest).toBe('ch_9abc');
    const custom = { ...cfg, send: '/短信' };
    expect(parsePrefix('/短信 x', custom).kind).toBe('send');
    expect(parsePrefix('/sms x', custom).kind).toBe('none');
  });

  it('/learning 精确 chainId → brief + guidance（零副作用）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr1-'))));
    const chain = await svc.createChain({ title: '【需求】A', ownerSessionId: 'session_main' }, 'human');
    const r = await handleLearningRoute('/learning ' + chain.id, svc, cfg, 'session_main');
    expect(r.kind).toBe('learning');
    expect(r.chainId).toBe(chain.id);
    expect(r.brief).toContain('【需求】A');
    expect(r.guidance).toContain('planning_learning_save');
    expect((await svc.snapshot()).chains.size).toBe(1); // 零副作用：不新建链
  });

  it('/learning 空 rest → 最近链', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr2-'))));
    await svc.createChain({ title: '【需求】B', ownerSessionId: 'session_main' }, 'human');
    const r = await handleLearningRoute('/learning', svc, cfg, 'session_main');
    expect(r.kind).toBe('learning');
    expect(r.chainId).toBeDefined();
  });

  it('/learning 歧义 → 候选列表（不猜）；无匹配 → 错误文本（不 throw）', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'lr3-'))));
    const c1 = await svc.createChain({ title: '【需求】X', ownerSessionId: 'session_main' }, 'human');
    await svc.createSpecCard(c1.id, { problem: '同问题', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const c2 = await svc.createChain({ title: '【需求】Y', ownerSessionId: 'session_main' }, 'human');
    await svc.createSpecCard(c2.id, { problem: '同问题', solution: 's', user_stories: [], impl_decisions: [], testing: 't', out_of_scope: 'o' }, 'human');
    const r = await handleLearningRoute('/learning 同问题', svc, cfg, 'session_main') as { error?: string; guidance?: string };
    expect(r.error).toBe('chain-ambiguous');
    expect(r.guidance).toContain(c1.id);
    expect(r.guidance).toContain(c2.id);
    const miss = await handleLearningRoute('/learning 没有这条链', svc, cfg, 'session_main') as { error?: string };
    expect(miss.error).toBe('chain-not-found');
  });
});

describe('/openspec: 同步等首卡（防线D）', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });

  function freshChecklist(): PlanningChecklist {
    return {
      spec: { problem: 'p', solution: 's', user_stories: ['u'], impl_decisions: [], testing: 't', out_of_scope: 'o' },
      manifest: { repo: { localPath: '/ws/repo', dirtyFiles: [] }, files: [] },
      clarifications: [], doubts: [],
      sources: [{ type: 'TAPD', url: 'https://tapd.cn/123', note: '需求单' }], prdCollection: [],
      verification: MANUAL_VERIFICATION,
    };
  }

  it('V 建卡后返回 firstCard={taskId,status}', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr4-'))));
    // 短轮询快速收敛；timeoutMs 留足余量等 10ms 后的建卡动作
    OPENSPEC_FIRST_CARD.timeoutMs = 5_000; OPENSPEC_FIRST_CARD.pollIntervalMs = 2;
    const p = handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws/main', checklist: freshChecklist(), checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
    // 模拟 V 稍后建卡：链由 handleOpenspecRoute 创建（waitFirstCard 之前），重试等链出现后建首张 p 卡
    const t0 = Date.now();
    const createCardOnceChainExists = async (): Promise<void> => {
      const chainId = [...(await svc.snapshot()).chains.keys()][0];
      if (!chainId) {
        if (Date.now() - t0 >= 4_000) return;
        await new Promise((r) => setTimeout(r, 2));
        return createCardOnceChainExists();
      }
      await svc.createTask({ chainId, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    };
    setTimeout(() => { void createCardOnceChainExists(); }, 10);
    const r = await p;
    expect(r.approved).not.toBe(false);
    expect(r.firstCard).toBeDefined();
    expect('taskId' in r.firstCard! && r.firstCard.taskId).toBeTruthy();
    expect('status' in r.firstCard! && r.firstCard.status).toBe('todo');
  });

  it('超时 fail-open：返回 firstCard={pending:true}，不抛错', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr5-'))));
    const prev = { ...OPENSPEC_FIRST_CARD };
    OPENSPEC_FIRST_CARD.timeoutMs = 15; OPENSPEC_FIRST_CARD.pollIntervalMs = 2;
    try {
      const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, { workspaceDir: '/ws/main', checklist: freshChecklist(), checklistRef: 'projects/ws/checklists/session_main.md' }, 'session_main');
      expect(r.approved).not.toBe(false);
      expect(r.firstCard).toEqual({ pending: true });
    } finally { Object.assign(OPENSPEC_FIRST_CARD, prev); }
  });
});

describe('/openspec: 建链 preflight（能力三态）', () => {
  afterEach(() => { Object.assign(OPENSPEC_FIRST_CARD, FIRST_CARD_DEFAULTS); });

  it('布局缺失 → degraded + scaffold，链照常建立并冻结快照', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap1-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { probe: fakeProbe(capabilityInput({ openspec: { cli: { present: false }, layout: false } })) });
    expect(r.approved).not.toBe(false);
    expect(r.chainId).toBeDefined();
    expect(r.capability?.snapshot.openspec.state).toBe('degraded');
    expect(r.capability?.actions).toContainEqual({ kind: 'scaffold', target: 'openspec', changeRoot: '/ws/openspec/changes' });
    const state = await svc.snapshot();
    expect(state.chains.get(r.chainId!)!.capabilities).toEqual(r.capability!.snapshot);
    const created = state.events.find((e) => e.kind === 'chain/created' && e.chainId === r.chainId)!;
    expect(created.payload['capabilities']).toEqual(r.capability!.snapshot);
  });

  it('必需能力缺失 → blocked，返回 capability-required 且零副作用', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap2-'))));
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', {
      probe: fakeProbe(capabilityInput({ registeredPresets: [], requiredPresets: ['kanban-d'] })),
    });
    expect(r.kind).toBe('openspec');
    expect(r.approved).toBe(false);
    expect(r.reason).toBe('capability-required');
    expect(r.capability?.blocked).toBe(true);
    expect(r.guidance).toContain('kanban-d');
    const state = await svc.snapshot();
    expect(state.chains.size).toBe(0);
    expect(state.events.length).toBe(0);
  });

  it('可选能力缺失（ocr/skills）不阻断建链', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap3-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { probe: fakeProbe(capabilityInput({ installedSkills: [], ocr: { cliPresent: false } })) });
    expect(r.approved).not.toBe(false);
    expect(r.capability?.blocked).toBe(false);
    expect(r.capability?.snapshot.ocr).toEqual({ available: false, mode: 'degraded', state: 'degraded' });
  });

  it('建卡复制链快照到 Task.capabilities', async () => {
    const svc = new KanbanService(new FileEventStore(mkdtempSync(join(tmpdir(), 'pr-cap4-'))));
    OPENSPEC_FIRST_CARD.timeoutMs = 20; OPENSPEC_FIRST_CARD.pollIntervalMs = 1;
    const r = await handleOpenspecRoute('/openspec: 确认', svc, cfg, {
      workspaceDir: '/ws', checklist: planChecklist(), checklistRef: 'projects/ws/checklists/s.md',
    }, 'session_main', { probe: fakeProbe(capabilityInput()) });
    const task = await svc.createTask({ chainId: r.chainId!, title: 'p', assignee: 'p', mode: 'openspec' }, 'v');
    expect(task.capabilities).toEqual(r.capability!.snapshot);
    const state = await svc.snapshot();
    expect(state.tasks.get(task.id)!.capabilities).toEqual(r.capability!.snapshot);
  });
});

