/**
 * 门禁反向验证（Lane E2a / task-9）。
 *
 * 目的：证明 `scripts/prompt-budget-check.mts` 与渲染/投影链路**真的会红**，
 * 而不是只要真实语料恰好达标就永远是绿。
 *
 * 方法：每个用例都调用门禁自己导出的纯函数（`measureMachineText`、
 * `maxLineOf`、`productionVerdict`、`productionStructureViolations`、
 * `resumeRatioOf`、`resumeRatioViolation`、`personaDanglingRefs`）以及
 * 渲染器/模板/投影的真实函数，绝不另写一份算法
 * ——复制算法等于测自己，门禁与测试随后必然各自漂移。
 *
 * 六条：
 *   R1 机器 JSON 回弹被抓（jsonChars / machineShare）
 *   R2 超长行被抓（maxLine）
 *   R3 静态规则在续跑重放被抓（resumeRatio 检测器 + 模板层不变式）
 *   R4 删除 policy targets 后语义断言红（渲染级反向验证）
 *   R5 拒绝记录缺 nextAction 时兜底仍给出可执行下一步
 *   R6 角色静态规则串用被抓（模板 allowedKinds 隔离）
 *   R7 persona 悬空引用按三档判（不存在→必删 / 条件出现→必须写成条件句）
 *   R8 长括号注与段级混合度：前者阻塞、后者只报数（各自的判据必须名副其实）
 *
 * 每条用例在 mutation 之前都先断言「原状是干净的」，所以它不是恒真断言：
 * 一旦被守护的实现退化，前半段先红。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildProductionCardText,
  measureMachineText,
  maxLineOf,
  productionVerdict,
  missingPromptFacts,
  resumeRatioOf,
  resumeRatioViolation,
  productionStructureViolations,
  personaDanglingRefs,
  sectionMachineMix,
  sectionBulletViolations,
  BUDGET,
} from '../../scripts/prompt-budget-check.mjs';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import {
  LINE_RULES,
  allowedKinds,
  assertLayerInvariants,
  type LineRule,
} from '../../src/dispatcher/injection-template.js';
import { recentRejections } from '../../src/domain/role-contract.js';
import type { KanbanEvent } from '../../src/domain/types.js';
import { dtViewFixture, staticViewFixture, w3ViewFixture } from '../helpers/role-contract-view-fixture.js';

const ROLE = 'pt' as const;

function renderPt(resume = false): { text: string; emitted: readonly string[]; dropped: readonly string[]; duplicates: readonly string[] } {
  const fixture = staticViewFixture(ROLE);
  const result = renderRoleContractDetailed(fixture.view, { task: fixture.task, resume });
  void fixture.dispose();
  return { text: result.text, emitted: result.emittedKinds, dropped: result.droppedKinds, duplicates: result.duplicates };
}

describe('门禁反向验证：被守护的判定必须真的会红', () => {
  afterEach(() => {
    // R6 会临时改写 LINE_RULES 里一条规则的 roles，必须复原，避免污染同文件后续用例。
    const rule = LINE_RULES.find(candidate => candidate.kind === 'stable-p');
    if (rule) (rule as { roles: unknown }).roles = ['p'];
  });

  it('R1 机器 JSON 回弹（body={"policyRef":…}）必须被判违规', () => {
    // 先证明干净文本不触发：真实 pt 首卡没有 JSON 片段。
    const clean = renderPt().text;
    expect(measureMachineText(clean).jsonChars, '真实 pt 首卡不应含 JSON 片段').toBe(0);
    // 干净文本不得触发**机器转述类**判定。这里只筛这三类，不整数组比空：
    // 体量档位（chars）是另一条线，它是否达标取决于当前落地到哪一波，
    // 与本用例要证明的「JSON/机器标记检测器有效」无关。
    const cleanVerdict = productionVerdict(
      { chars: clean.length, jsonChars: 0, machineShare: measureMachineText(clean).machineShare, maxLine: maxLineOf(clean), resumeRatio: 0.1 },
      ROLE,
      'b',
    );
    expect(cleanVerdict.blocking.filter(item => /^(jsonChars|machineShare|maxLine|resumeRatio)/.test(item))).toEqual([]);

    // 回弹样本：policy 正文以 JSON 形式回到合同里（改动前的真实故障形态）。
    const regression = [
      '- 交付对象挂载位置：handoff.evidence 的顶层键',
      '- 生效修订：body={"policyRef":{"id":"policy-a","revision":3},"targets":[{"id":"target-a","text":"Preserve behavior","mandatory":true}],"verificationRequirements":[{"targetId":"target-a","layer":"unit"}]}',
      '- delivery rules: none applicable',
    ].join('\n');
    const machine = measureMachineText(regression);
    expect(machine.jsonChars, 'JSON 片段必须被计量').toBeGreaterThan(0);
    expect(machine.machineChars).toBe(machine.jsonChars);
    expect(machine.machineShare).toBe(machine.jsonChars / regression.length);

    const overlap = '- identity: p · {"id":"p"}';
    expect(measureMachineText(overlap)).toEqual({
      machineChars: overlap.length, jsonChars: '{"id":"p"}'.length, machineShare: 1,
    });

    const verdict = productionVerdict(
      { chars: regression.length, jsonChars: machine.jsonChars, machineShare: machine.machineShare, maxLine: maxLineOf(regression), resumeRatio: 0.1 },
      ROLE,
      'b',
    );
    expect(verdict.blocking.some(item => item.startsWith('jsonChars')), 'jsonChars 必须进 blocking').toBe(true);
    // machineShare 把 identity 行、provenance 标记与 JSON 一起计入，是比 jsonChars
    // 更宽的网：即使 JSON 被改成别的形态，机器转述仍会被这条线拦住。单独验。
    const noisy = [
      '- identity: p · kanban-p · T [sourceRefs: task:t1]',
      '- 依据：Preserve behavior [source fields: policy.targets]',
      '- 生效修订：body={"policyRef":{"id":"policy-a","revision":3}}',
      '- 当前问题：none',
    ].join('\n');
    expect(measureMachineText(noisy).machineShare).toBeGreaterThan(0.15);
    expect(productionVerdict(
      { chars: noisy.length, jsonChars: measureMachineText(noisy).jsonChars, machineShare: measureMachineText(noisy).machineShare, maxLine: maxLineOf(noisy), resumeRatio: 0.1 },
      ROLE,
      'b',
    ).blocking.some(item => item.startsWith('machineShare'))).toBe(true);
  });

  it('R2 单行超过 200 字符必须被判违规（结构指标只在轨 2 判，单一来源）', () => {
    const clean = renderPt().text;
    expect(maxLineOf(clean), '真实 pt 首卡单行应在 200 以内').toBeLessThanOrEqual(BUDGET.maxLineChars);
    // 干净样本在结构维度上必须零违规，否则下面 mutation 的「变红」不算证据。
    expect(productionStructureViolations(clean).blocking.filter(item => item.startsWith('maxLine'))).toEqual([]);

    const longLine = '- 规则：' + '甲'.repeat(300);
    expect(longLine.length).toBeGreaterThan(200);
    expect(maxLineOf(longLine)).toBeGreaterThan(BUDGET.maxLineChars);

    // 结构指标的判定只有一个来源：轨 2 的 productionStructureViolations。
    // 轨 1（语料）不判结构——语料是合成视图，11 条合成事实挤在一张卡里，
    // 用它判 Instruction Stacking 会把合成密度当产品缺陷（§18.6g）。
    expect(productionStructureViolations(longLine).blocking.some(item => item.startsWith('maxLine'))).toBe(true);
    expect(productionVerdict(
      { chars: longLine.length, jsonChars: 0, machineShare: 0, maxLine: maxLineOf(longLine), resumeRatio: 0.1 },
      ROLE,
      'b',
    ).blocking.some(item => item.startsWith('maxLine'))).toBe(true);
  });

  it('R3 静态规则在续跑重放必须被检测（resumeRatio 检测器 + 模板层不变式）', () => {
    // 机制说明：渲染器对 stable-* 用 `role === 'pt' && !continuation` 守卫，
    // 所以续跑**根本不会 emit** 这些 kind —— 重放回归不会体现为 duplicates
    // （duplicates 只在同一 kind 在一次渲染里被 emit 两次时才记账），
    // 而是体现为续跑体量暴涨。因此真正的探测器是 resumeRatio，且模板层
    // 用「static kind 不得声明为 resume-only」把重放从结构上堵死。
    // 干净基线用 p（实测比值 0.33，明显低于 0.45）；pt 的比值压在边界上，
    // 只用来验「静态规则不进续跑」这一条结构事实，不拿它当比值样本。
    const ptInitial = renderPt(false);
    const ptResumed = renderPt(true);
    expect(ptInitial.text).toContain('OpenSpec 变更规格审查（补充计划审查）');
    expect(ptResumed.text).not.toContain('OpenSpec 变更规格审查（补充计划审查）');

    const pFixture = staticViewFixture('p');
    const initial = renderRoleContractDetailed(pFixture.view, { task: pFixture.task });
    const resumed = renderRoleContractDetailed(pFixture.view, { task: pFixture.task, resume: true });
    void pFixture.dispose();
    expect(initial.text).toContain('OpenSpec 变更规格（补充计划产物）');
    expect(resumed.text).not.toContain('OpenSpec 变更规格（补充计划产物）');

    const ratio = resumeRatioOf(initial.text, resumed.text);
    expect(ratio, 'p 的真实续跑比值应明显低于 0.45').toBeLessThan(BUDGET.resumeRatio);
    expect(resumeRatioViolation(ratio), '真实续跑比值必须达标').toBeNull();

    // 重放样本：续跑文本里又带上了整段静态规则。
    const replayed = resumed.text + '\n\n' + 'OpenSpec 变更规格（补充计划产物）：' + '乙'.repeat(1200);
    const replayedRatio = resumeRatioOf(initial.text, replayed);
    expect(replayedRatio).toBeGreaterThan(BUDGET.resumeRatio);
    expect(resumeRatioViolation(replayedRatio)).toMatch(/^resumeRatio \d\.\d\d>0\.45$/);

    // 模板层：把 static kind 声明成 resume-only 必须被 assertLayerInvariants 拒绝。
    const resumeOnlyStatic: LineRule[] = [
      { kind: 'stable-pt', section: 'delivery', roles: ['pt'], scenarios: ['resume'], stateConditional: true, layer: 'static' },
    ];
    expect(() => assertLayerInvariants(resumeOnlyStatic)).toThrow(/static kind 'stable-pt' is declared resume-only/);

    // 反向：delta kind 声明到首卡也必须被拒绝，否则「只在续跑出现」的层就失效。
    const deltaOnFirstCard: LineRule[] = [
      { kind: 'stable-pt', section: 'delivery', roles: ['pt'], scenarios: ['initial', 'resume'], stateConditional: true, layer: 'delta' },
    ];
    expect(() => assertLayerInvariants(deltaOnFirstCard)).toThrow(/delta kind 'stable-pt' is declared for the first card/);
  });

  it('R4 删除 policy targets 后渲染必须缺语义（渲染级反向验证）', () => {
    // 门禁本身没有「policy targets 是否在文本里」的语义检查——它只量体量与
    // 机器转述占比。所以这一条是**渲染级**反向验证：证明把 targets 抽掉后
    // 渲染文本确实失去该语义，从而 tests/dispatcher/contract-view.test.ts
    // 里 `expect(text).toContain('approved targets:')` 那条断言是真的承重。
    const fixture = staticViewFixture(ROLE);
    const baseline = renderRoleContractDetailed(fixture.view, { task: fixture.task });
    expect(baseline.text).toContain('approved targets:');
    expect(baseline.text).toContain('- target-a=Preserve behavior (mandatory)');
    expect(baseline.text).toContain('verification requirements:');
    expect(baseline.text).toContain('- targetId=target-a; layer=unit');

    // 移除：把 basis 里 policy 条目的 targets 段整段剥掉（模拟 policyTargetSummary 退化）。
    const stripped = {
      ...fixture.view,
      basis: fixture.view.basis.map(entry => entry.id.startsWith('policy:')
        ? { ...entry, text: entry.text.replace(/approved targets:[\s\S]*$/, '') }
        : entry),
    };
    const degraded = renderRoleContractDetailed(stripped, { task: fixture.task });
    expect(degraded.text).not.toContain('approved targets:');
    expect(degraded.text).not.toContain('- target-a=Preserve behavior (mandatory)');
    expect(degraded.text).not.toContain('verification requirements:');
    const required = ['Preserve behavior (mandatory)', 'verification requirements:'];
    expect(missingPromptFacts(degraded.text, required)).toEqual(required);
    expect(missingPromptFacts(baseline.text.repeat(5), required)).toEqual([]);
    const long = productionVerdict({ chars: 90000, jsonChars: 0, machineShare: 0, maxLine: 60, resumeRatio: 0.1 }, ROLE);
    expect(long.blocking).toEqual([]);
    expect(long.advisory.join(' ')).toContain('chars');
    void fixture.dispose();
  });

  it('R5 拒绝记录缺 nextAction 时兜底必须给出可执行下一步', () => {
    const rejection = (payload: Record<string, unknown>): KanbanEvent => ({
      chainId: 'c', taskId: 't', kind: 'task/completion-rejected',
      payload, author: 'p', at: 1, seq: 1,
    }) as KanbanEvent;

    // 兜底点在投影层 recentRejections（boundedText 的 fallback），不是渲染层：
    // 渲染层只负责把 nextAction 原样印出来，所以必须在投影处就被填满。
    const noNextAction = recentRejections([rejection({ code: 'evidence-missing', reason: 'r', fields: ['delivery'] })], 't');
    expect(noNextAction).toHaveLength(1);
    expect(noNextAction[0]!.nextAction).toContain('delivery');
    expect(noNextAction[0]!.nextAction).toContain('kanban_complete');

    const blankNextAction = recentRejections([rejection({ code: 'x', reason: 'r', fields: [], nextAction: '   ' })], 't');
    expect(blankNextAction[0]!.nextAction).toContain('listed fields');
    expect(blankNextAction[0]!.nextAction).toContain('kanban_complete');

    // 渲染层：兜底后的下一步必须真的出现在合同里，否则模型仍然只看到「被拒」。
    const fixture = staticViewFixture('p');
    const withRejection = renderRoleContractDetailed(
      { ...fixture.view, recentRejections: noNextAction },
      { task: fixture.task },
    );
    expect(withRejection.text).toContain('最近被拒：');
    expect(withRejection.text).toContain('下一步=Correct delivery and call kanban_complete again on this same task.');
    void fixture.dispose();
  });

  it('R6 角色静态规则串用（stable-p 进 pt 的 cell）必须被隔离判定抓住', () => {
    const allRoles = ['v', 'p', 'pt', 'w2', 'd', 'dt', 'w3'] as const;
    const allScenarios = ['initial', 'rework', 'resume'] as const;
    const stable = ['stable-p', 'stable-pt', 'stable-d', 'stable-w3-failclosed', 'stable-w2-w3-publication'] as const;
    const owner: Record<string, readonly string[]> = {
      'stable-p': ['p'],
      'stable-pt': ['pt'],
      'stable-d': ['d'],
      'stable-w3-failclosed': ['w3'],
      'stable-w2-w3-publication': ['w2', 'w3'],
    };
    // 干净态：21 个 cell 里没有任何角色拿到别人的静态规则。
    for (const role of allRoles) {
      for (const scenario of allScenarios) {
        const allowed = allowedKinds(role, scenario);
        for (const kind of stable) {
          if (allowed.has(kind)) expect(owner[kind]!.includes(role), role + '/' + scenario + '/' + kind).toBe(true);
        }
      }
    }
    expect(allowedKinds('pt', 'initial').has('stable-p'), 'pt 首卡不得拿到 stable-p').toBe(false);
    expect(allowedKinds('pt', 'initial').has('stable-pt'), 'pt 首卡必须拿到自己的 stable-pt').toBe(true);

    // 串用回归：把 stable-p 的 roles 扩到 pt，同一隔离判定必须翻红。
    // 临时改写 LINE_RULES 是刻意的：要驱动的是渲染器真正使用的 allowedKinds，
    // 而不是在测试里另写一份 resolveCell（那会变成测自己）。afterEach 复原。
    const rule = LINE_RULES.find(candidate => candidate.kind === 'stable-p');
    expect(rule).toBeDefined();
    (rule as { roles: readonly string[] }).roles = ['p', 'pt'];
    expect(allowedKinds('pt', 'initial').has('stable-p'), '串用后隔离判定必须报出 stable-p').toBe(true);
    // 并且层不变式不会替我们挡这一刀：静态层的角色归属只能靠上面的隔离判定，
    // 这条断言把「谁来挡」这件事钉死，防止后续误以为 assertLayerInvariants 覆盖了它。
    expect(() => assertLayerInvariants(LINE_RULES)).not.toThrow();
  });

  it('R7 persona 悬空引用必须按三档判，且条件句不得被误判', () => {
    // persona 是唯一进 system prompt 缓存层的部分，对每一张卡都生效。所以
    // 判定不是「名字出现了」，而是「以什么身份出现」：宿主根本不存在的概念
    // 任何位置都不许有；只在特定卡型存在的事实允许出现，但必须限定在条件句里。
    //
    // 这条用例的价值在**第二组**：早期实现把六个别名一律当禁止词，把 d/dt 里
    // 本来就合规的「当…时」句子判成违规——门禁把合规文案判红，比不判更糟。

    // 第一档：宿主不存在的概念，无条件命中（哪怕写在条件句里也是错的）。
    expect(personaDanglingRefs('d', '- 写纪律由 ToolGuard 约束。')).toHaveLength(1);
    expect(personaDanglingRefs('d', '- 当启用时由 ToolGuard 约束。'), '不存在的概念不接受条件句豁免').toHaveLength(1);
    expect(personaDanglingRefs('d', '- 读取 runnerConstraintKinds 判断。')).toHaveLength(1);

    // 第二档：条件出现的事实，无条件陈述必须报；写成条件句必须放过。
    expect(personaDanglingRefs('d', '- 使用 project-recommendation 方法执行验证。')).toHaveLength(1);
    expect(personaDanglingRefs('d', '- 当合同列出 project-recommendation 方法时，按仓库证据选择。')).toEqual([]);
    expect(personaDanglingRefs('d', '- 把评审遗留建议原文复制进 D 卡 body。')).toHaveLength(1);
    expect(personaDanglingRefs('d', '- 当上下文出现「评审遗留建议」节时，把该节原文复制进 body。')).toEqual([]);
    expect(personaDanglingRefs('d', '- 按 completion descriptor 填写字段。')).toHaveLength(1);
    expect(personaDanglingRefs('d', '- 若工具返回 completion descriptor，按其中字段填写。')).toEqual([]);

    // 干净文案不得被误伤。
    expect(personaDanglingRefs('d', '- 交付可核查的真实本地提交。')).toEqual([]);

    // 真实仓库的 6 个 persona 必须全部零命中：这是门禁的实际输入，不是构造样本。
    for (const role of ['v', 'p', 'pt', 'd', 'dt', 'w2'] as const) {
      expect(personaDanglingRefs(role, readFileSync(`personas/persona-${role === 'w2' ? 'w' : role}.md`, 'utf8')),
        `persona-${role} 不得有悬空引用`).toEqual([]);
    }
  });

  it('R8 长括号注阻塞、段级混合度只报数——两个判据各按自己的口径生效', () => {
    // 干净基线：真实生产视图里 40 字以上的括号注必须为 0，否则下面 mutation 的
    // 「变红」不成立。
    const clean = renderPt().text;
    expect(productionStructureViolations(clean).blocking.filter(item => item.startsWith('longParen'))).toEqual([]);

    // 40 字以上的行内说明 = 长括号注（§14.2 要求 0）：一条独立说明被塞进行内，
    // 整行就不再是能逐条执行的规则。
    const longParenLine = '- 规则：交付前先核对（' + '甲'.repeat(45) + '）。';
    expect(productionStructureViolations(longParenLine).blocking.some(item => item.startsWith('longParen'))).toBe(true);
    // 行内澄清不算：40 字以下属必要限定，删掉反而降低可执行性。
    const shortParenLine = '- 规则：交付前先核对（原文）。';
    expect(productionStructureViolations(shortParenLine).blocking.filter(item => item.startsWith('longParen'))).toEqual([]);

    // 段级混合度：短段里一行 identity 就能把占比推到 39%，所以它只能报数，
    // 不许进 blocking——否则只能靠删身份行或往段里灌内容来「变绿」。
    const shortSection = '## 本轮任务\n- w2 · t_w2 · 首卡 · kernel=w\n';
    const mix = sectionMachineMix(shortSection);
    expect(mix).toHaveLength(1);
    expect(mix[0]!.machineShare).toBeGreaterThan(BUDGET.machineShare);
    expect(productionStructureViolations(shortSection).blocking.filter(item => item.includes('machineShare'))).toEqual([]);
    // 但它必须真的算出差异：全机器段 vs 全事实段不能给出同一个数。
    expect(sectionMachineMix('## 规则\n- 交付前核对计划。\n')[0]!.machineShare).toBe(0);
  });

  it('R9 bullet 超过 22 条必须阻塞——三层拆分已落地，它不是「待收敛」而是可回弹上限', async () => {
    // 干净基线：真实生产视图每一格都已 ≤22，否则下面 mutation 的「变红」不成立。
    // 必须走 `buildProductionCardText`（buildContext → renderCardFacts），而不是
    // 直接渲染 view：直接渲染不含 buildContext 的 D anchor 附录与 retained 判定，
    // 量出来的条数与门禁实际判的那份文本不是同一份。
    // dt/w3 不在 staticViewFixture 里：它们需要真实的 D→DT 已完成链（§18.5.1 Z2），
    // 用各自的工厂取，避免为「凑一个 w3」再造一套假 fixture。
    for (const role of ['v', 'p', 'pt', 'd', 'w2'] as const) {
      const fixture = staticViewFixture(role);
      try {
        const text = buildProductionCardText(fixture, false);
        expect(productionStructureViolations(text).blocking.filter(item => item.startsWith('bullets')),
          `${role} 首卡 bullet 必须已收敛到 ≤${BUDGET.bulletCount}`).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    }
    for (const [role, factory] of [['dt', dtViewFixture], ['w3', w3ViewFixture]] as const) {
      const fixture = await factory();
      try {
        const text = buildProductionCardText(fixture, false);
        expect(productionStructureViolations(text).blocking.filter(item => item.startsWith('bullets')),
          `${role} 首卡 bullet 必须已收敛到 ≤${BUDGET.bulletCount}`).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    }

    // 22 条不报，23 条报错：判据必须名副其实，边界两侧都要有证据。
    const line = (index: number) => '- 事实' + index + '：交付前核对。';
    const atLimit = Array.from({ length: BUDGET.bulletCount }, (_, index) => line(index)).join('\n');
    expect(productionStructureViolations(atLimit).blocking.filter(item => item.startsWith('bullets'))).toEqual([]);
    const overLimit = Array.from({ length: BUDGET.bulletCount + 1 }, (_, index) => line(index)).join('\n');
    expect(productionStructureViolations(overLimit).blocking.some(item => item.startsWith('bullets'))).toBe(true);
  });

  it('R10 单段 bullet 超 §14.1 上限必须阻塞——总数达标掩盖不了某一段的溢出', async () => {
    // 干净基线：真实生产视图每一段都在自己的上限内，否则下面 mutation 的
    // 「变红」不成立。用 `buildProductionCardText` 量的就是门禁判的那份文本。
    for (const role of ['v', 'p', 'pt', 'd', 'w2'] as const) {
      const fixture = staticViewFixture(role);
      try {
        const text = buildProductionCardText(fixture, false);
        expect(sectionBulletViolations(text), `${role} 首卡各段 bullet 必须已收敛`).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    }
    for (const [role, factory] of [['dt', dtViewFixture], ['w3', w3ViewFixture]] as const) {
      const fixture = await factory();
      try {
        const text = buildProductionCardText(fixture, false);
        expect(sectionBulletViolations(text), `${role} 首卡各段 bullet 必须已收敛`).toEqual([]);
      } finally {
        await fixture.dispose();
      }
    }

    // 总数合法但分布溢出：全局 22 条上限看不见它，段级上限必须看见。
    const facts = (count: number) => Array.from({ length: count }, (_, index) => '- 事实' + index + '：交付前核对。');
    const spread = ['## 本轮任务', ...facts(7), '', '## 规则', ...facts(10), '', '## 交付', ...facts(5)].join('\n');
    expect(productionStructureViolations(spread).blocking.filter(item => item.startsWith('bullets'))).toEqual([]);
    expect(sectionBulletViolations(spread)).toEqual(['## 本轮任务 bullets 7>6']);

    // 三段各自恰在上限：一条都不许报。
    const atLimits = ['## 本轮任务', ...facts(6), '', '## 规则', ...facts(22), '', '## 交付', ...facts(10)].join('\n');
    expect(sectionBulletViolations(atLimits)).toEqual([]);

    // 没有上限的段（`## 依据与审计` 可整段省略、条数由真实绑定决定）不许被误判。
    const basis = ['## 依据与审计', ...facts(30)].join('\n');
    expect(sectionBulletViolations(basis)).toEqual([]);
  });
});
