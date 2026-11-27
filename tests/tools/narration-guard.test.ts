import { describe, it, expect } from 'vitest';
import { buildOpenspecNarrationRule, KANBAN_HANDOFF_RULE } from '../../src/tools/main-session-tools.js';
import { buildPlanningGuidance } from '../../src/routes/planning-driver.js';
import type { PrefixRoutes } from '../../src/config.js';

const routes = { plan: '/plan:', openspec: '/openspec:', learning: '/learning' } as unknown as PrefixRoutes;

describe('narration guard keywords（护栏测试：文案被删/被改即红）', () => {
  it('静态铁律锁「逐字复制 + 禁止编造」', () => {
    const s = KANBAN_HANDOFF_RULE(routes);
    expect(s).toContain('只能逐字复制自工具结果');
    expect(s).toContain('禁止编造或沿用旧对话里的编号');
  });

  it('动态规则逐字引用 chainId/specCardId 与首卡成功', () => {
    const s = buildOpenspecNarrationRule({ chainId: 'ch_1_x', specCardId: 'sc_2_y', firstCard: { taskId: 't_1_z', status: 'todo' } });
    expect(s).toContain('chainId=ch_1_x');
    expect(s).toContain('specCardId=sc_2_y');
    expect(s).toContain('taskId=t_1_z');
    expect(s).toContain('首卡已创建');
    expect(s).toContain('禁止出现本结果之外的任何编号');
  });

  it('动态规则对 pending 超时必须声明「首卡尚未创建」', () => {
    const s = buildOpenspecNarrationRule({ chainId: 'ch_1_x', specCardId: 'sc_2_y', firstCard: { pending: true } });
    expect(s).toContain('首卡尚未创建');
    expect(s).toContain('禁止声称建卡成功');
  });

  it('无 firstCard（旧返回体）时要求复核后再汇报', () => {
    const s = buildOpenspecNarrationRule({ chainId: 'ch_1_x', specCardId: 'sc_2_y' });
    expect(s).toContain('以 kanban_show 复核后再汇报');
  });
});

describe('KANBAN_HANDOFF_RULE swarm 分叉', () => {
  it('swarm 形态：确认闸 + intent 建链，无「提醒用户 /openspec:」', () => {
    const s = KANBAN_HANDOFF_RULE(routes, { swarm: true });
    expect(s).toContain('确认闸');
    expect(s).toContain("intent:'openspec'");
    expect(s).toContain('确认清单并开工');
    expect(s).not.toContain('提醒用户 ' + routes.openspec);
    expect(s).toContain('逐字复制'); // 叙述铁律两形态共有
    // greenfield 由 planning_checklist_save 的 captureDraftRepo 自动探测
    // （src/tools/planning-tools.ts:46-72），规划文案不再要求 agent 手动声明。
    expect(s).not.toContain('greenfield:true');
  });
  it('两形态澄清期均含 prd 采集 + 决策可追溯（来源三有）', () => {
    for (const s of [KANBAN_HANDOFF_RULE(routes, { swarm: true }), KANBAN_HANDOFF_RULE(routes)]) {
      expect(s).toContain('PRD 链接必采集'); // PRD 由父代理 CLI/skill 优先、CDP 兜底
      expect(s).toContain('每条问答完整决策正文，禁缩写');
      expect(s).toContain('每条决策可追溯（问答/源码/文档位置至少其一，冲突值标【已调整】/【已确认】）');
    }
  });
  it('前缀形态（缺省）：文本与旧版一致（兼容铁律）', () => {
    const s = KANBAN_HANDOFF_RULE(routes);
    expect(s).toContain('提醒用户 ' + routes.openspec);
    expect(s).not.toContain('intent');
    expect(s).not.toContain('greenfield:true');
  });
});

describe('buildPlanningGuidance swarm 分叉', () => {
  it('swarm 形态：第 8 条为确认闸语义，无「提醒用户」与旧命令字样', () => {
    const s = buildPlanningGuidance(routes, { swarm: true });
    expect(s).not.toContain('提醒用户');
    expect(s).not.toContain(routes.openspec); // 不教旧命令，确认闸走 intent
    expect(s).toContain('确认闸');
    expect(s).toContain('草稿落库后展示清单摘要与 ref');
    // 确认闸调用必须带 restoreRef：意图形式仍走 intent，但必须指向刚保存的那份草稿，
    // 不能退回「取最近一份清单」。断言钉住完整调用形状，比旧的闭括号形式更严。
    expect(s).toContain("kanban_route{intent:'openspec',restoreRef:ref}");
    expect(s).toContain('确认清单并开工');
    expect(s).toContain('不先索要聊天确认再重复弹卡');
    // 其余条目不动
    expect(s).toContain('grill-me');
    expect(s).toContain('planning_checklist_save');
    expect(s).toContain('禁止任何 git/源码写入');
  });
  it('前缀形态（缺省）：第 8 条与旧版一致（兼容铁律）', () => {
    const s = buildPlanningGuidance(routes);
    expect(s).toContain('收尾：提醒用户以 ' + routes.openspec + ' 确认执行结束规划阶段——' + routes.openspec + ' 会从清单建链并自动串行执行。');
    expect(s).not.toContain('确认闸');
  });
});
