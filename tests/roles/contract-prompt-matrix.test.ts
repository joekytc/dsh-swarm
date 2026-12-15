import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry';
import { Context } from '@deepseek-ai/cordis';
import Include, { entryListSchema } from '@deepseek-ai/cordis-plugin-include';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { describe, expect, it } from 'vitest';
import { describeRoleDelivery, validateV2RoleDelivery } from '../../src/domain/role-contract.js';
import type { RoleDeliveryContext } from '../../src/domain/role-contract.js';
import { describeDeliveryKeys, describeDeliveryMount, describeDeliveryShape, effectiveRequiredKeys } from '../../src/dispatcher/contract-context.js';
import {
  installRolePresets,
  packagePresetsDir,
  readPresetDefinition,
  registerRolePresets,
  userPresetsRoot,
} from '../../src/roles/preset-installer.js';
import type { PresetDefinitionLike, PresetRegistryLike } from '../../src/roles/preset-installer.js';
import * as presetInstallerModule from '../../src/roles/preset-installer.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

type PresetRow = {
  id?: string;
  name?: string;
  config?: Record<string, unknown>;
  disabled?: unknown;
};

type RoleKernelComposer = (definition: PresetDefinitionLike, personaText: string) => PresetDefinitionLike;

const PERSONA_PLUGIN = '@deepseek-ai/dsh-persona';
const ROLE_PRESET_IDS = ['kanban-v', 'kanban-p', 'kanban-pt', 'kanban-w', 'kanban-d', 'kanban-dt'] as const;

// 渲染器的段序是稳定契约；段是否出现随场景变化（续跑省略跨卡规则），
// 所以断言写成「有序子序列」而不是固定数组。
const SECTION_ORDER = ['## 本轮任务', '## 规则', '## 交付', '## 依据与审计'] as const;
const SCENARIO_LABELS = { initial: '首卡', rework: '返工', resume: '续跑' } as const;

function getRoleKernelComposer(): RoleKernelComposer | undefined {
  const candidate = (presetInstallerModule as unknown as { composeRoleKernel?: unknown }).composeRoleKernel;
  return typeof candidate === 'function' ? candidate as RoleKernelComposer : undefined;
}

function kernelPresetDefinition(): PresetDefinitionLike {
  return {
    id: 'kanban-p',
    name: 'Planner',
    description: 'definition metadata',
    order: 42,
    plugins: [
      { id: 'tools', name: '@deepseek-ai/dsh-tools', config: { allowed: ['read'] } },
      {
        id: 'persona',
        name: PERSONA_PLUGIN,
        config: { prefix: 'old role text', mode: 'strict' },
        disabled: { __jsExpr: "process.platform === 'win32'" },
      },
    ],
  };
}

function readEntryRows(path: string): PresetRow[] {
  return load(readFileSync(path, 'utf8'), { schema: entryListSchema }) as PresetRow[];
}

function personaPrefix(rows: readonly PresetRow[]): unknown {
  return rows.find(row => row.name === PERSONA_PLUGIN)?.config?.prefix;
}

function isJsExpression(value: unknown): value is { __jsExpr: string } {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && typeof (value as { __jsExpr?: unknown }).__jsExpr === 'string';
}

async function withIsolatedDshHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const previousDshHome = process.env.DSH_HOME;
  const isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-swarm-prompt-kernel-'));
  process.env.DSH_HOME = isolatedHome;
  try {
    return await run(isolatedHome);
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

type ContractContextModule = {
  renderRoleContract?: (view: unknown) => string;
};

const contractContextModules = (import.meta as ImportMeta & {
  glob: (pattern: string) => Record<string, () => Promise<unknown>>;
}).glob('../../src/dispatcher/contract-context.ts');

async function loadContractContext(): Promise<ContractContextModule | undefined> {
  const load = contractContextModules['../../src/dispatcher/contract-context.ts'];
  return load ? await load() as ContractContextModule : undefined;
}

describe('role contract prompt matrix', () => {
  const fixture = promptFixture();

  // 挂载说明必须由 descriptor.mount 决定（唯一来源），而不是写死字符串：
  // 写死会造出第二套权威 —— descriptor 改了而提示词没改，两者静默分叉，
  // 模型只能猜层级（2026-10-29 t_7_mvsg59r7 实测事故的根因形态）。
  it('derives the delivery mount statement from the descriptor mount', () => {
    expect(describeDeliveryMount('metadata')).toContain('handoff.metadata');
    // 文案必须随 mount 变化：写死 'metadata' 的实现无法通过这一条。
    const other = describeDeliveryMount('handoff' as never);
    expect(other).toContain('handoff.handoff');
    expect(other).not.toBe(describeDeliveryMount('metadata'));
  });

  it('gives V2 P OpenSpec delta guidance and PT review criteria without adding a delivery field', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;

    const pView = fixture.matrix.find(item => item.role === 'p' && item.scenario === 'initial')!.view;
    const ptView = fixture.matrix.find(item => item.role === 'pt' && item.scenario === 'initial')!.view;
    const dView = fixture.matrix.find(item => item.role === 'd' && item.scenario === 'initial')!.view;
    const pPrompt = module.renderRoleContract(pView);
    const ptPrompt = module.renderRoleContract(ptView);
    const dPrompt = module.renderRoleContract(dView);

    expect(pPrompt).toContain('## Capabilities');
    expect(pPrompt).toContain('specs/{capability-path}/spec.md');
    expect(pPrompt).toContain('openspec/config.yaml');
    expect(pPrompt).toContain('spec-driven');
    expect(pPrompt).toContain('GIVEN / WHEN / THEN');
    expect(pPrompt).toContain('正常场景');
    expect(pPrompt).toContain('异常/边界');
    // 原来锁：旧文案「不得直接改全局 `openspec/specs/`」。
    // 现在锁：同一条边界的现行文案 —— 计划阶段只写当前 change 目录，
    // 全局 specs 的同步由归档采纳阶段完成。语义仍是「计划阶段不得直接写全局 specs」。
    expect(pPrompt).toContain('计划阶段只写当前 `openspec/changes/{change_name}/`');
    expect(pPrompt).toContain('全局 `openspec/specs/` 的同步在归档采纳阶段由项目流程完成');
    expect(pPrompt).toContain('不新增 DSH handoff 字段');

    expect(ptPrompt).toContain('OpenSpec 变更规格审查');
    expect(ptPrompt).toContain('review_evidence');
    expect(ptPrompt).toContain('验收场景');
    expect(ptPrompt).toContain('不新增 P handoff 字段');
    expect(ptPrompt).toContain('不增加独立的 spec.md 机器完成门禁');
    expect(dPrompt).not.toContain('OpenSpec 变更规格审查');

    const pSchema = describeRoleDelivery('p', pView.deliveryContext as never).schema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(pSchema.properties).not.toHaveProperty('specs');
    expect(pSchema.required).not.toContain('specs');
  });

  it.each(fixture.matrix)('$role / $scenario renders current identity, basis and exact delivery shape', async ({ role, scenario, view }) => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;

    const rendered = module.renderRoleContract(view);
    // 原来锁：固定三段 `['## 本轮任务','## 依据与边界','## 交付与受阻处理']` 必须逐字出现。
    // 现在锁：渲染器改为四段（本轮任务 / 规则 / 交付 / 依据与审计）且**省略空段**，
    // 因此不能硬编码「四段都在」。等价语义 = 出现的段名必须是四段序列的**有序子序列**，
    // 且 `## 本轮任务` 必在首位（旧断言真正想守的是「段序稳定 + 身份段打头」）。
    const headings = rendered.match(/^## .+$/gm) ?? [];
    expect(headings[0]).toBe('## 本轮任务');
    let sectionCursor = 0;
    for (const heading of headings) {
      const at = (SECTION_ORDER as readonly string[]).indexOf(heading, sectionCursor);
      expect(at, `段名必须是四段序列的有序子序列，实际出现：${heading}`).toBeGreaterThanOrEqual(0);
      sectionCursor = at;
    }
    // 原来锁：`phase=<role>`、`contractVersion=<v>`、`taskId=<id>` 三条独立字段。
    // 现在锁：identity 行改为紧凑形态 `- <role> · <taskId> · <首卡|返工|续跑>`，
    // 仅在偏离默认时才追加 `kernel=` / `contractVersion=`。等价语义 = 角色、任务 id、
    // 轮次三个事实仍在同一行；contractVersion 只在非默认（非 v2）时才必须可发现。
    const identity = rendered.split('\n').find(line => line.startsWith(`- ${role} · `));
    expect(identity, `${role} 的 identity 行`).toBeDefined();
    expect(identity).toContain(role === 'v' ? 'null (legal for V)' : `task-${role}-current`);
    expect(identity).toContain(SCENARIO_LABELS[scenario]);
    if (view.contractVersion === 'v2') {
      expect(rendered).not.toContain('contractVersion=');
    } else {
      expect(identity).toContain(`contractVersion=${view.contractVersion}`);
    }
    expect(rendered).toContain(`CURRENT_TASK_${role}_${scenario}`);
    expect(rendered).toContain(`CURRENT_DELIVERY_${role}_${scenario}`);
    if (scenario === 'resume') {
      // A continuation delta carries only this round's state; the first
      // card's stable basis/upstream facts and reference table are not replayed.
      expect(rendered).not.toContain(`CURRENT_BASIS_${role}_${scenario}`);
      expect(rendered).not.toContain('CURRENT_UPSTREAM_APPROVED_PLAN');
      expect(rendered).not.toContain('ref:policy-current');
      expect(rendered).toContain('本次恢复');
    } else {
      expect(rendered).toContain(`CURRENT_BASIS_${role}_${scenario}`);
      expect(rendered).toContain('CURRENT_UPSTREAM_APPROVED_PLAN');
      expect(rendered).toContain('ref:policy-current');
      expect(rendered).toContain('ref:plan-current');
    }
    expect(rendered).toContain('targetBranch=release/qa');
    expect(rendered).toContain('environment=unknown');
    expect(rendered).not.toContain('kanban_block(');
    expect(rendered).toContain('reasonCode=contract-context-unavailable');
    // 原来锁：ref:policy-current / ref:plan-current 在非续跑格各出现 1 次、续跑格 0 次。
    // 现在锁：5 行纯 ref 合并成单行 `引用：...`（首卡/返工才有），续跑仍不重发引用表。
    // 等价语义 = 「首卡带引用事实、续跑不带引用表」，用引用行本身断言而不只数次数。
    const referenceLine = rendered.split('\n').find(line => line.startsWith('引用：'));
    const expectedRefCount = scenario === 'resume' ? 0 : 1;
    expect(rendered.match(/ref:policy-current/g) ?? []).toHaveLength(expectedRefCount);
    expect(rendered.match(/ref:plan-current/g) ?? []).toHaveLength(expectedRefCount);
    if (scenario === 'resume') {
      expect(referenceLine).toBeUndefined();
    } else {
      expect(referenceLine).toBeDefined();
      expect(referenceLine).toContain('ref:policy-current');
      expect(referenceLine).toContain('ref:plan-current');
    }
    expect(rendered).not.toContain(fixture.resolvedFullText);

    // 渲染器把 view.bindings 合并进 roleBindings 后才算 descriptor（contract-context.ts
    // 的 deliveryContext 组装）。这里必须用同一份合并上下文，否则 example 会退化成
    // non-copyable、pt 的 reviewPage 也会丢 —— 那是测试写法问题，不是产品行为。
    const descriptor = describeRoleDelivery(role, {
      ...view.deliveryContext,
      roleBindings: view.bindings,
    } as never);
    // The authoritative JSON schema lives in the kanban_complete tool
    // description; the prompt carries only descriptor-derived key names.
    // 原来锁：渲染文本含 declared 全量键名 join，且不含 schema JSON。
    // 现在锁：required 与 declared 同集合时只印 required 一行；续跑只留 required。
    // 等价语义 = 「键名必须来自 descriptor」在两种形态下都成立，且 required 集合
    // 恒等于 descriptor.schema.required（续跑也必须满足的那一半）。
    // dt 的必填性写在 anyOf 分支里，顶层没有 required；用渲染器同一个函数取
    // 有效必填集，否则这条断言会替「required=[] 骗模型」背书。
    const requiredKeys = effectiveRequiredKeys(descriptor.schema);
    expect(rendered).toContain(
      `- delivery keys (handoff.metadata; derived from describeRoleDelivery): required=[${requiredKeys.join(', ')}]`,
    );
    if (scenario !== 'resume') {
      expect(rendered).toContain(describeDeliveryKeys(descriptor.schema));
    }
    expect(rendered).not.toContain(JSON.stringify(descriptor.schema));
    // 交付对象的挂载位置必须是系统事实并出现在每格提示词里 —— 否则模型只能猜层级，
    // 猜错时报出与真因不符的「缺键」错误（2026-10-29 t_7_mvsg59r7 实测事故）。
    // 原来锁：每格都含 describeDeliveryMount(mount) 原文 + 一行「交付对象挂载位置」。
    // 现在锁：挂载说明属跨卡规则，续跑不重发；p/pt 的 v2 首卡改用
    // 「挂载位置 + 格式以 kanban_completion_descriptor 为准」的合并句。
    // 等价语义 = 每一格都能从渲染文本里读出 handoff.<mount> 这个系统事实。
    expect(descriptor.mount).toBe('metadata');
    const mountStatement = describeDeliveryMount(descriptor.mount);
    if (scenario === 'resume') {
      expect(rendered).not.toContain(mountStatement);
      expect(rendered).toContain('handoff.metadata');
    } else if ((role === 'p' || role === 'pt') && view.contractVersion === 'v2') {
      expect(rendered).toContain('交付对象挂载位置：handoff.metadata 的**顶层键**');
      expect(rendered).toContain('格式以 kanban_completion_descriptor 为准');
    } else {
      expect(rendered).toContain(mountStatement);
    }
    // 原来锁：`kernel=<role>`，w2/w3 都归一成 kernel=w。
    // 现在锁：identity 行只在 kernel 偏离 phase 时才打印 kernel=。
    // 等价语义 = 「W2/W3 共用 W kernel」这一事实仍可从 identity 读出。
    const expectedKernel = role === 'w2' || role === 'w3' ? 'w' : role;
    if (expectedKernel === role) {
      expect(rendered).not.toContain('kernel=');
    } else {
      expect(identity).toContain(`kernel=${expectedKernel}`);
    }
    const issues = view.issues as Array<{
      ref: string;
      status: 'open' | 'resolved' | 'unknown';
      text?: string;
      criterion?: string;
      suggestion?: string;
    }>;
    if (scenario === 'initial') {
      for (const issue of issues) {
        if (issue.status === 'open') {
          expect(rendered).toContain(`open issue ref=${issue.ref} status=open`);
          expect(rendered).not.toContain(issue.text ?? '');
          expect(rendered).not.toContain(issue.criterion ?? '');
          expect(rendered).not.toContain(issue.suggestion ?? '');
        }
      }
    }
    if (scenario === 'rework') {
      const lines = rendered.split('\n');
      for (const issue of issues) {
        if (issue.status === 'open') {
          expect(rendered).toContain(issue.text ?? '');
          expect(rendered).toContain(issue.criterion ?? '');
          expect(lines).toContain(`- suggestion ref=${issue.ref}: ${issue.suggestion}`);
          const problemLine = lines.find(line => line.startsWith(`- open issue ref=${issue.ref};`));
          expect(problemLine).toBeDefined();
          expect(problemLine).not.toContain('suggestion=');
        }
        if (issue.status === 'resolved') {
          expect(rendered).toContain(`resolved issue ref=${issue.ref}`);
          expect(rendered).not.toContain(issue.text ?? '');
        }
        if (issue.status === 'unknown') {
          expect(rendered).toContain(`issue ref=${issue.ref} status=unknown`);
          expect(rendered).not.toContain(issue.text ?? '');
        }
      }
      expect(rendered).toContain('revision-pending');
      expect(rendered).toContain('revision-active');
    }
    if (scenario === 'resume') {
      expect(rendered).toContain('本次恢复');
      expect(rendered).toContain('USER_RECOVERY_DIRECTION_CURRENT');
      expect(rendered).toContain('checkpoint-current');
      expect(rendered).toContain('inspect the latest bound receipt');
      expect(rendered).toContain('status=blocked');
      // Recovery source refs belong to the first-card reference table; a
      // continuation keeps the recovery facts, not a replay of that table.
      // 锁真正存在的那一行（F5 之后是 `引用：…`）：原来锁的
      // `有效引用（去重）：` 前缀在渲染里已不存在，那条断言恒真、什么都没验。
      expect(rendered).not.toContain('引用：');
      expect(rendered).toContain('contractVersion=unknown');
      const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
      for (const issue of issues) {
        if (!currentIssueRefs.has(issue.ref)) {
          expect(rendered).not.toContain(issue.ref);
          if (issue.text) expect(rendered).not.toContain(issue.text);
          if (issue.criterion) expect(rendered).not.toContain(issue.criterion);
          if (issue.suggestion) expect(rendered).not.toContain(issue.suggestion);
        } else if (issue.status === 'open') {
          expect(rendered).toContain(issue.text ?? '');
          expect(rendered).toContain(issue.criterion ?? '');
        } else if (issue.status === 'resolved') {
          expect(rendered).toContain(`resolved issue ref=${issue.ref}`);
          expect(rendered).not.toContain(issue.text ?? '');
        }
      }
    }

    // 原来锁：渲染文本完全不含 `<...>` 形式的 token（防止未解析的占位符漏进提示词）。
    // 现在锁：新增了唯一的合法尖括号标记 `<prov refs="N" />`（溯源标记，N 为引用数）。
    // 等价语义 = 「没有未解析占位符」—— 把已知的合法标记剥掉后，仍不得残留任何 `<...>`。
    expect(rendered.replace(/<prov refs="\d+" \/>/g, '')).not.toMatch(/<[^>]+>/);
  });

  it.each(['p', 'pt', 'w2', 'd', 'dt', 'w3', 'v'] as const)('%s initial card hides rework issue details', async role => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const entry = fixture.matrix.find(item => item.role === role && item.scenario === 'initial')!;
    const rendered = module.renderRoleContract(entry.view);
    for (const issue of entry.view.issues) {
      if (issue.status === 'open') {
        expect(rendered).not.toContain(issue.text);
        expect(rendered).not.toContain(issue.criterion);
        expect(rendered).not.toContain(issue.suggestion);
      }
    }
  });

  it.each(['initial', 'rework', 'resume'] as const)('%s filters only issue-owned stale view references', async scenario => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const entry = fixture.matrix.find(item => item.role === 'p' && item.scenario === scenario)!;
    const view = entry.view;
    const unknownIssue = view.issues.find(issue => issue.status === 'unknown')!;
    const currentIssueRefs = new Set(view.recovery?.currentIssueRefs ?? []);
    const currentIssue = view.issues.find(issue => issue.status === 'open'
      && (scenario !== 'resume' || currentIssueRefs.has(issue.ref)))!;
    const staleSourceRef = unknownIssue.sourceRefs?.[0]!;
    const currentSourceRef = currentIssue.sourceRefs?.[0]!;
    const generalReference = 'ref:general-current';
    const rendered = module.renderRoleContract({
      ...view,
      references: [
        ...view.references,
        unknownIssue.ref,
        staleSourceRef,
        currentIssue.ref,
        currentSourceRef,
        generalReference,
      ],
    });
    // 原来锁：从 `有效引用（去重）：\n` 到 `\n当前问题：` 之间取引用表正文。
    // 现在锁：引用表合并成单行 `引用：a, b, c`，取该行正文即可。
    // 等价语义 = 「引用表是一个独立可定位的段落」，与行数无关。
    const referenceSection = (rendered.split('\n').find(line => line.startsWith('引用：')) ?? '')
      .replace(/^引用：/, '');

    if (scenario === 'resume') {
      // Reference filtering is a first-card concern: a continuation delta
      // does not replay the deduplicated reference table at all.
      expect(referenceSection).toBe('');
      expect(rendered).not.toContain('引用：');
      expect(rendered).not.toContain(staleSourceRef);
      expect(rendered).not.toContain(unknownIssue.ref);
    } else {
      expect(referenceSection).toContain('ref:policy-current');
      expect(referenceSection).toContain('ref:plan-current');
      expect(referenceSection).toContain(generalReference);
      expect(referenceSection).toContain(currentIssue.ref);
      expect(referenceSection).toContain(currentSourceRef);
      expect(referenceSection).toContain(unknownIssue.ref);
      expect(referenceSection).toContain(staleSourceRef);
    }
  });

  it('keeps explicit current issue refs without detail records when stale issue sources collide', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const entry = fixture.matrix.find(item => item.role === 'p' && item.scenario === 'resume')!;
    const view = entry.view;
    const staleIssue = view.issues.find(issue => issue.status === 'unknown')!;
    const activeMissingRef = 'ref:active-missing-issue-record';
    const entrySharedRef = 'ref:entry-shared-with-stale-issue';
    const recoverySharedRef = 'ref:recovery-shared-with-stale-issue';
    const task = view.task.map((taskEntry, index) => index === 0
      ? { ...taskEntry, sourceRefs: [...taskEntry.sourceRefs, entrySharedRef] }
      : taskEntry);
    const issues = view.issues.map(issue => issue.ref === staleIssue.ref
      ? { ...issue, sourceRefs: [...(issue.sourceRefs ?? []), activeMissingRef, entrySharedRef, recoverySharedRef] }
      : issue);
    const recovery = {
      ...view.recovery!,
      currentIssueRefs: [...view.recovery!.currentIssueRefs, activeMissingRef],
      sourceRefs: [...view.recovery!.sourceRefs, recoverySharedRef],
    };
    const rendered = module.renderRoleContract({
      ...view,
      task,
      issues,
      recovery,
      references: [...view.references, staleIssue.ref, ...(staleIssue.sourceRefs ?? []), activeMissingRef, entrySharedRef, recoverySharedRef],
    });
    // 段提取必须按当前真实渲染取：引用表是单行 `引用：…`（F5 合并后），
    // 用它切出来才不会得到空串——空串会让下面的 toContain 全部恒假、
    // not.toContain 全部恒真，整条用例就失去意义。
    const referenceSection = rendered.split('\n').find(line => line.startsWith('引用：')) ?? '';
    // 续跑把当前问题压成一行（`当前问题：…`），条目前缀 `- ` 被剥掉；
    // 首卡是标题加条目。两种形态都要能取到问题段，否则得到空串、
    // 下面的 toContain 全部恒假、not.toContain 全部恒真。
    const issueSection = rendered.includes('当前问题：\n')
      ? rendered.split('当前问题：\n')[1]?.split('\n绑定：')[0] ?? ''
      : rendered.split('\n').filter(line => line.startsWith('当前问题：')).join('\n');

    // A resumed card is a delta: the reference table and stale issue
    // sources are not replayed, but the current issue set still reaches
    // the model through the issue section.
    expect(referenceSection, '续跑不重发引用表').toBe('');
    expect(rendered).not.toContain('引用：');
    expect(rendered).not.toContain(staleIssue.ref);
    for (const staleSourceRef of staleIssue.sourceRefs ?? []) {
      expect(rendered).not.toContain(staleSourceRef);
    }
    // 续跑把问题条目合并成一行并剥掉 `- ` 前缀，首卡保留条目形态：
    // 断言只钉住条目正文，不钉住它前面的列表符号。
    expect(issueSection).toContain(`issue ref=${activeMissingRef} status=unknown`);
    expect(issueSection).not.toContain(staleIssue.text);
  });

  it.each(['pt', 'dt'] as const)('%s example is bound to the current review target and accepted by the receiver', async role => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const entry = fixture.matrix.find(item => item.role === role && item.scenario === 'initial')!;
    const context = entry.view.deliveryContext as RoleDeliveryContext;
    const currentTarget = context.currentTarget!;
    const expectedTarget = role === 'pt'
      ? { kind: 'plan', taskId: currentTarget.taskId, policyRef: currentTarget.policyRef, planRef: currentTarget.planRef }
      : { kind: 'delivery', taskId: currentTarget.taskId, policyRef: currentTarget.policyRef, planRef: currentTarget.planRef, codeDigest: currentTarget.codeDigest };
    const rendered = module.renderRoleContract(entry.view);
    // 原来锁：渲染文本里那行 `- shape example: {…JSON…}` 可被 JSON.parse 出来。
    // 现在锁：示例不再以 JSON 落进提示词，改为 descriptor 的 examples[0] 走
    // describeDeliveryShape 变成字段路径行。断言对象随之改为「同一份 descriptor」：
    // 示例的 review_evidence.target 必须绑定当前评审目标、必须被接收方校验通过、
    // 且渲染文本印出的字段路径必须与 describeDeliveryShape(示例) 逐字一致。
    // 等价语义 = 「提示词里的示例就是 descriptor 里那份、且绑定当前目标」。
    const descriptor = describeRoleDelivery(role, {
      ...entry.view.deliveryContext,
      roleBindings: entry.view.bindings,
    } as never);
    const example = descriptor.examples[0] as Record<string, unknown>;
    expect(example).toBeDefined();
    const reviewEvidence = example['review_evidence'] as { target?: unknown };
    expect(reviewEvidence.target).toEqual(expectedTarget);
    expect(validateV2RoleDelivery(role, example, context)).toEqual([]);
    expect(rendered).toContain(describeDeliveryShape(example));
    expect(rendered).not.toContain(JSON.stringify(example));
  });

  it('marks role-generated or unavailable values as non-copyable instead of presenting a valid-looking placeholder', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const d = fixture.matrix.find(item => item.role === 'd' && item.scenario === 'initial')!;
    const rendered = module.renderRoleContract(d.view);
    // 原来锁：一行 `- shape example: analysis-required (not copyable as delivery)` 的 JSON 前导。
    // 现在锁：不可复制的示例改印 `- 待补字段：…` 的字段名清单（同一条「不可当交付复制」语义，
    // 只是不再把 378–1039 字符的 JSON 塞进提示词）。
    // 等价语义 = 示例明确标为不可复制，且待补字段被点名，模型不会把它当合法交付照抄。
    expect(rendered).not.toContain('- shape example:');
    expect(rendered).toContain('- 待补字段：');
    expect(rendered).toContain('changed_files（实现后）');
    expect(rendered).toContain('commit_hash（提交后）');
    expect(rendered).toContain('commitHash');
    expect(rendered).toContain('branch=feature/current-contract');
    expect(rendered).toContain('worktreeDir=/repo/.worktrees/current-contract');
    expect(rendered.replace(/<prov refs="\d+" \/>/g, '')).not.toMatch(/<[^>]+>/);
  });

  it('keeps a bound commit value current in a non-copyable D diagnostic when other delivery fields are missing', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const d = fixture.matrix.find(item => item.role === 'd' && item.scenario === 'rework')!;
    const commitHash = 'current-commit-from-view';
    const view = {
      ...d.view,
      bindings: d.view.bindings.map(binding => binding.name === 'commitHash'
        ? { name: 'commitHash', status: 'bound', value: commitHash }
        : binding),
    };
    const rendered = module.renderRoleContract(view);
    // 原来锁：`"commitHash":"<value>"` 出现在 shape example JSON 里。
    // 现在锁：绑定值出现在绑定行 `commitHash=<value>`，且待补字段清单里不再点名
    // commit_hash（已绑定就不该再列为待补）。
    // 等价语义 = 已绑定的 commit 是当前事实，诊断仍不可复制但不再要求补这个字段。
    expect(rendered).toContain(`commitHash=${commitHash}`);
    expect(rendered).not.toContain('commit_hash（提交后）');
    expect(rendered).toContain('- 待补字段：');
  });

  it('routes a missing binding without inviting the role to guess or promising it will be supplied', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const d = fixture.matrix.find(item => item.role === 'd' && item.scenario === 'initial')!;
    const missingBinding = {
      ...d.view,
      bindings: [{ name: 'targetBranch', status: 'missing' }],
    };
    const rendered = module.renderRoleContract(missingBinding);
    expect(rendered).toContain('targetBranch=missing');
    expect(rendered).not.toContain('kanban_block(');
    expect(rendered).toContain('reasonCode=contract-context-unavailable');
    expect(rendered).not.toMatch(/guess|系统将提供|system will provide/i);
  });

  it('keeps W2 and W3 on the shared W kernel while naming each phase explicitly', async () => {
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    const w2 = fixture.matrix.find(item => item.role === 'w2' && item.scenario === 'initial')!;
    const w3 = fixture.matrix.find(item => item.role === 'w3' && item.scenario === 'initial')!;
    // 原来锁：`kernel=w; phase=w2` / `kernel=w; phase=w3` 这条内联三元串。
    // 现在锁：identity 行是 `- w2 · task-w2-current · 首卡 · kernel=w`，phase 由行首角色名承载。
    // 等价语义 = 「W2/W3 共用 W kernel，同时各自 phase 名可读」。
    for (const [role, view] of [['w2', w2.view], ['w3', w3.view]] as const) {
      const rendered = module.renderRoleContract(view);
      const identity = rendered.split('\n').find(line => line.startsWith(`- ${role} · `));
      expect(identity, `${role} identity 行`).toBeDefined();
      expect(identity).toContain('kernel=w');
      // phase 名不再以 phase= 打印，而是 identity 行首的角色名本身。
      expect(identity!.startsWith(`- ${role} · `)).toBe(true);
      expect(rendered).not.toContain('phase=w2');
      expect(rendered).not.toContain('phase=w3');
    }
  });

  it('carries the authoritative publication rules for W2 and W3 in the role contract', async () => {
    // The publication rule has one authority: the W role contract. The
    // published page identity, the kb_url and the receipt come from the bound
    // publication tool, so the model may not derive a versioned path or a
    // content digest. The stage body in phase-model only names the tool and
    // the intent, so this contract text must carry the rule itself.
    const module = await loadContractContext();
    expect(module?.renderRoleContract).toBeTypeOf('function');
    if (!module?.renderRoleContract) return;
    for (const role of ['w2', 'w3'] as const) {
      const view = fixture.matrix.find(item => item.role === role && item.scenario === 'initial')!.view;
      const rendered = module.renderRoleContract(view);
      expect(rendered).toContain('### Publication tool');
      // 原来锁：三句长文案「使用受绑定发布工具」「以工具回执为准」「模型不得推导版本化路径或内容 digest」。
      // 现在锁：同一规则压缩成一句 —— 工具回执是唯一来源，模型不得自行推导路径/digest。
      // 等价语义 = 「page_path / kb_url / digest 只取工具回执值」这条权威没有被削弱。
      expect(rendered).toContain('用受绑定发布工具；page_path、kb_url、digest 只取工具回执值。');
      expect(rendered).toContain('page_path');
      expect(rendered).toContain('kb_url');
      expect(rendered).toContain('digest');
      expect(rendered).toContain('只取工具回执值');
    }
  });
});

describe('canonical role prompt kernel composition', () => {
  it('keeps fixed execution algorithms out of the composed D kernel', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;
    const definition = readPresetDefinition(packagePresetsDir(), 'kanban-d');
    expect(definition).toBeDefined();
    const persona = readFileSync(join(packagePresetsDir(), 'persona-d.md'), 'utf8');
    const prefix = composeRoleKernel(definition!, persona).plugins
      .find(row => row.name === PERSONA_PLUGIN)?.config as { prefix: string };

    expect(prefix.prefix).not.toContain('任何非零退出码（包括 126/127、command not found）都计为失败');
    expect(prefix.prefix).not.toContain('本链任务项 ≥3');
    expect(prefix.prefix).not.toContain('test.exit=0');
    expect(prefix.prefix).toContain('真实本地提交');
    expect(prefix.prefix).toContain('不得写 KB');
  });

  it.each(['p', 'pt', 'w', 'v', 'dt'] as const)('keeps dynamic algorithms out of the composed %s kernel', (role) => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;
    const definition = readPresetDefinition(packagePresetsDir(), `kanban-${role}`);
    const persona = readFileSync(join(packagePresetsDir(), `persona-${role}.md`), 'utf8');
    const prefix = composeRoleKernel(definition!, persona).plugins
      .find(row => row.name === PERSONA_PLUGIN)?.config as { prefix: string };
    expect(prefix.prefix).toContain('{{model}}');
    expect(prefix.prefix).not.toContain('test.exit=0');
    expect(prefix.prefix).not.toContain('SpecCard.tddPlan');
    expect(prefix.prefix).not.toContain('任何非零退出码');
    expect(prefix.prefix).not.toContain('门禁拒绝或本任务阻塞时');
    expect(prefix.prefix).not.toContain('sandbox_permissions');
    expect(prefix.prefix).not.toContain('kb-insufficient');
  });

  it('clones the preset definition without mutating its source', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const original = structuredClone(definition);
    const composed = composeRoleKernel(definition, 'canonical role kernel');

    expect(definition).toEqual(original);
    expect(composed).not.toBe(definition);
    expect(composed.plugins).not.toBe(definition.plugins);
  });

  it('changes only the unique persona prefix and preserves preset metadata and sibling rows', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const composed = composeRoleKernel(kernelPresetDefinition(), 'canonical role kernel');

    expect(composed).toEqual({
      id: 'kanban-p',
      name: 'Planner',
      description: 'definition metadata',
      order: 42,
      plugins: [
        { id: 'tools', name: '@deepseek-ai/dsh-tools', config: { allowed: ['read'] } },
        {
          id: 'persona',
          name: PERSONA_PLUGIN,
          config: { prefix: 'canonical role kernel', mode: 'strict' },
          disabled: { __jsExpr: "process.platform === 'win32'" },
        },
      ],
    });
  });

  it('fails closed when the preset has no persona plugin row', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const missingPersona: PresetDefinitionLike = {
      ...definition,
      plugins: definition.plugins.filter(row => row.name !== PERSONA_PLUGIN),
    };

    expect(() => composeRoleKernel(missingPersona, 'canonical role kernel'))
      .toThrow(/exactly one.*@deepseek-ai\/dsh-persona/);
  });

  it('fails closed when the preset has multiple persona plugin rows', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const persona = definition.plugins.find(row => row.name === PERSONA_PLUGIN)!;
    const duplicatePersona: PresetDefinitionLike = {
      ...definition,
      plugins: [...definition.plugins, persona],
    };

    expect(() => composeRoleKernel(duplicatePersona, 'canonical role kernel'))
      .toThrow(/exactly one.*@deepseek-ai\/dsh-persona/);
  });

  it('replaces the unique persona kernel when its plugin row is nested in a group', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const persona = definition.plugins.find(row => row.name === PERSONA_PLUGIN)!;
    const nestedGroup = {
      id: 'nested-tools',
      name: '@deepseek-ai/dsh-group',
      group: true,
      config: [persona],
    } as unknown as PresetDefinitionLike['plugins'][number];
    const nestedDefinition: PresetDefinitionLike = {
      ...definition,
      plugins: [...definition.plugins.filter(row => row.name !== PERSONA_PLUGIN), nestedGroup],
    };

    const composed = composeRoleKernel(nestedDefinition, 'nested canonical role kernel');
    const composedGroup = composed.plugins.find(row => row.id === 'nested-tools');
    const composedPersona = (composedGroup?.config as PresetDefinitionLike['plugins'])
      .find(row => row.name === PERSONA_PLUGIN);

    expect((composedPersona?.config as Record<string, unknown>).prefix).toBe('nested canonical role kernel');
  });

  it('fails closed when a nested group duplicates the top-level persona row', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const nestedGroup = {
      id: 'nested-tools',
      name: '@deepseek-ai/dsh-group',
      group: true,
      config: [{ id: 'nested-persona', name: PERSONA_PLUGIN, config: { prefix: 'duplicate' } }],
    } as unknown as PresetDefinitionLike['plugins'][number];
    const duplicateDefinition: PresetDefinitionLike = {
      ...definition,
      plugins: [...definition.plugins, nestedGroup],
    };

    expect(() => composeRoleKernel(duplicateDefinition, 'canonical role kernel'))
      .toThrow(/exactly one.*@deepseek-ai\/dsh-persona/);
  });

  it('deeply clones non-persona rows and nested config before replacing the persona prefix', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const sourceTools = definition.plugins[0]!;
    const sourceConfig = sourceTools.config as { allowed: string[] };
    const composed = composeRoleKernel(definition, 'canonical role kernel');
    const composedTools = composed.plugins[0]!;
    const composedConfig = composedTools.config as { allowed: string[] };

    expect(composedTools).not.toBe(sourceTools);
    expect(composedConfig).not.toBe(sourceConfig);
    expect(composedConfig.allowed).not.toBe(sourceConfig.allowed);
    expect(composedConfig.allowed).toEqual(['read']);
  });

  it('fails closed when the persona config or prefix is malformed', () => {
    const composeRoleKernel = getRoleKernelComposer();
    expect(composeRoleKernel).toBeTypeOf('function');
    if (!composeRoleKernel) return;

    const definition = kernelPresetDefinition();
    const malformedPersona: PresetDefinitionLike = {
      ...definition,
      plugins: definition.plugins.map(row => row.name === PERSONA_PLUGIN
        ? { ...row, config: { prefix: 42 } }
        : row),
    };

    expect(() => composeRoleKernel(malformedPersona, 'canonical role kernel'))
      .toThrow(/persona.*config\.prefix.*string/i);
  });

  // PT 的评审要素与「需求外因素不单独阻断」是角色内核职责（总计划 v1.1 T10 Step 3：
  // canonical persona 只保留职责与硬边界），阶段内核已不再复述，故在此钉住 persona 侧承载。
  it('carries the PT review elements and the out-of-scope non-blocking rule in the canonical persona', () => {
    const persona = readFileSync(join(packagePresetsDir(), '..', 'personas', 'persona-pt.md'), 'utf8');
    expect(persona).toContain('五要素');
    expect(persona).toContain('需求、完整性、逻辑、结构准备度与已声明协议');
    expect(persona).toContain('需求外环境／工具因素不得作为阻断理由');
  });

  // 评审遗留建议的复制义务由 canonical D persona 承载（G0 收缩后阶段内核不再复述）：
  // 缺它会让 D 卡静默丢掉 PT pass 留档的、合同允许 D 取舍的建议。
  it('carries the review-advice copy duty in the canonical D persona', () => {
    const persona = readFileSync(join(packagePresetsDir(), '..', 'personas', 'persona-d.md'), 'utf8');
    expect(persona).toContain('评审遗留建议');
    expect(persona).toContain('原文完整复制');
    expect(persona).toContain('不得删改省略');
  });

  it('carries the project-method and middleware interruption rules in the canonical D persona', () => {
    const persona = readFileSync(join(packagePresetsDir(), '..', 'personas', 'persona-d.md'), 'utf8');
    expect(persona).toContain('project-recommendation');
    expect(persona).toContain('user-requirement');
    expect(persona).toContain('不得用自述冒充系统实跑');
    expect(persona).toContain('运行时中断/中继等待用户选择');
  });

  it('tells DT to assess project method changes against the same approved targets', () => {
    const persona = readFileSync(join(packagePresetsDir(), '..', 'personas', 'persona-dt.md'), 'utf8');
    expect(persona).toContain('project-recommendation');
    expect(persona).toContain('不因 runner/命令变化单独判 `method-revision-required`');
    expect(persona).toContain('user-requirement');
    expect(persona).toContain('可信实跑记录');
  });

  it('keeps only the model interpolation in each authored preset persona prefix', () => {
    for (const id of ROLE_PRESET_IDS) {
      const rows = readEntryRows(join(packagePresetsDir(), id, 'agent.cordis.yml'));
      expect(personaPrefix(rows), id).toBe('由 {{model}} 模型驱动。');
    }
  });

  it('emits the canonical persona text identically through directory and registry paths', async () => {
    await withIsolatedDshHome(async () => {
      await installRolePresets({}, { registerWaitMs: 1 });
      const registered = new Map<string, PresetDefinitionLike>();
      const registry: PresetRegistryLike = {
        register: async definition => {
          registered.set(definition.id, definition);
          return async () => undefined;
        },
      };
      const registration = await registerRolePresets(registry, ROLE_PRESET_IDS, packagePresetsDir());

      expect(registration.registered).toEqual([...ROLE_PRESET_IDS]);
      expect(registration.failed).toEqual([]);
      for (const id of ROLE_PRESET_IDS) {
        const role = id.slice('kanban-'.length);
        const directoryRows = readEntryRows(join(userPresetsRoot(), id, 'agent.cordis.yml'));
        const canonicalText = readFileSync(join(packagePresetsDir(), `persona-${role}.md`), 'utf8');

        expect(directoryRows, id).toEqual(registered.get(id)?.plugins);
        expect(personaPrefix(directoryRows), id).toBe(canonicalText);
        expect(personaPrefix(directoryRows), id).toContain('{{model}}');
      }
    });
  });

  it('disposes successful runtime role preset registrations with the Cordis plugin fiber', async () => {
    await withIsolatedDshHome(async () => {
      const expectedPresetIds = ['kanban-v', 'kanban-p', 'kanban-w', 'kanban-d', 'kanban-pt', 'kanban-dt', 'swarm'];
      const registeredIds: string[] = [];
      const disposedIds: string[] = [];
      const registry: PresetRegistryLike = {
        register: async definition => {
          registeredIds.push(definition.id);
          return async () => { disposedIds.push(definition.id); };
        },
      };
      const root = new Context();
      const removeRegistry = root.provide('agentPresets', registry as never);
      let report: Awaited<ReturnType<typeof installRolePresets>> | undefined;
      const fiber = root.plugin(async ctx => {
        report = await installRolePresets(ctx, { registerWaitMs: 1 });
      });

      try {
        await fiber;

        expect(report?.runtimeMode).toBe('runtime');
        expect(report?.runtimeRegistered).toEqual(expectedPresetIds);
        expect(report?.runtimeFailed).toEqual([]);
        expect(registeredIds).toEqual(expectedPresetIds);
        expect(disposedIds).toEqual([]);

        await fiber.dispose();

        expect(disposedIds).toEqual([...expectedPresetIds].reverse());
        await fiber.dispose();
        expect(disposedIds).toEqual([...expectedPresetIds].reverse());
      } finally {
        await fiber.dispose();
        removeRegistry();
      }
    });
  });

  it('round-trips JavaScript condition nodes through directory YAML serialization', async () => {
    await withIsolatedDshHome(async () => {
      await installRolePresets({}, { registerWaitMs: 1 });
      const id = 'kanban-d';
      const sourceRows = readEntryRows(join(packagePresetsDir(), id, 'agent.cordis.yml'));
      const emittedPath = join(userPresetsRoot(), id, 'agent.cordis.yml');
      const emittedText = readFileSync(emittedPath, 'utf8');
      const emittedRows = readEntryRows(emittedPath);
      const sourceExpressions = sourceRows.filter(row => isJsExpression(row.disabled))
        .map(row => ({ id: row.id, name: row.name, disabled: row.disabled }));
      const emittedExpressions = emittedRows.filter(row => isJsExpression(row.disabled))
        .map(row => ({ id: row.id, name: row.name, disabled: row.disabled }));

      expect(sourceExpressions.length).toBeGreaterThan(0);
      expect(emittedText).toContain('!!js');
      expect(emittedExpressions).toEqual(sourceExpressions);
    });
  });

  it('leaves the swarm preset file and registry definition unchanged', async () => {
    await withIsolatedDshHome(async () => {
      await installRolePresets({}, { registerWaitMs: 1 });
      const sourcePath = join(packagePresetsDir(), 'swarm', 'agent.cordis.yml');
      const emittedPath = join(userPresetsRoot(), 'swarm', 'agent.cordis.yml');
      const registered = new Map<string, PresetDefinitionLike>();
      const registry: PresetRegistryLike = {
        register: async definition => {
          registered.set(definition.id, definition);
          return async () => undefined;
        },
      };

      await registerRolePresets(registry, ['swarm'], packagePresetsDir());

      expect(readFileSync(emittedPath, 'utf8')).toBe(readFileSync(sourcePath, 'utf8'));
      expect(registered.get('swarm')).toEqual(readPresetDefinition(packagePresetsDir(), 'swarm'));
    });
  });

  // Task 4 — 跨层重复账本（frozen inventory 的可执行形式）：
  // 稳定规则只在动态角色合同里定义一次，persona 承载通用职责，工具描述承载 schema/护栏说明。
  describe('Task 4 cross-layer duplicate ledger', () => {
    const repoRoot = join(packagePresetsDir(), '..');
    const read = (relative: string): string => readFileSync(join(repoRoot, relative), 'utf8');
    const dynamicText = (): string => readdirSync(join(repoRoot, 'src/dispatcher'))
      .filter(name => name.endsWith('.ts'))
      .map(name => read(`src/dispatcher/${name}`)).join('\n');
    const toolText = (): string => read('src/roles/toolsets.ts') + '\n' + read('src/tools/kanban-tools.ts');
    const personaText = (role: string): string => read(`personas/persona-${role}.md`);

    const stableRules = [
      { id: 'stable-p', anchor: 'OpenSpec 变更规格（补充计划产物）' },
      { id: 'stable-pt', anchor: 'OpenSpec 变更规格审查（补充计划审查）' },
      { id: 'stable-d', anchor: '包拆分与委派门槛' },
      { id: 'stable-w3-failclosed', anchor: '### W3 publication fail-closed' },
      { id: 'stable-w2-w3-publication', anchor: '### Publication tool' },
    ] as const;

    it('keeps every stable rule in exactly one prompt layer', () => {
      const dynamic = dynamicText();
      const tool = toolText();
      for (const rule of stableRules) {
        const inDynamic = dynamic.includes(rule.anchor);
        const inTool = tool.includes(rule.anchor);
        const inPersona = ['v', 'p', 'pt', 'w', 'd', 'dt'].some(role => personaText(role).includes(rule.anchor));
        expect(inDynamic, `${rule.id} must be defined in the dynamic layer`).toBe(true);
        expect(inTool, `${rule.id} must not be copied into tool descriptions`).toBe(false);
        expect(inPersona, `${rule.id} must not be copied into persona files`).toBe(false);
      }
    });

    it('does not leak V orchestration duties into worker personas or the V2 dynamic layer', () => {
      const vOnlyDuties = [
        '不实施、不评审',
        '不冒充任务执行者',
        '不重复创建系统正在处理的任务',
        '不批准策略或验收条件',
        '不指定未获系统允许的父关系或路径',
      ];
      const dynamic = dynamicText();
      expect(personaText('v')).toContain(vOnlyDuties[0]);
      expect(personaText('v')).toContain(vOnlyDuties[1]);
      for (const role of ['p', 'pt', 'w', 'd', 'dt']) {
        for (const duty of vOnlyDuties) {
          expect(personaText(role), `persona-${role} must not carry V duty: ${duty}`).not.toContain(duty);
        }
      }
      for (const duty of vOnlyDuties) expect(dynamic, `V2 dynamic must not restate V duty: ${duty}`).not.toContain(duty);
    });

    it('emits role-only stable rules under the matching role guard', async () => {
      // 原来锁：`src/dispatcher/contract-context.ts` 源码文本里的 emit('stable-*', …)
      // 三元表达式逐字匹配（断言实现写法，重构即碎）。
      // 现在锁：只断言渲染行为 —— 每条稳定规则只在匹配角色的首卡出现，
      // 其它角色不出现；w3 的 fail-closed 规则还要求 errorRoutes 命中
      // publication-blocked 才出现；续跑不重发稳定规则。
      // 等价语义 = 「稳定规则有且只有一个角色的守卫」，与实现如何拼字符串无关。
      const module = await loadContractContext();
      expect(module?.renderRoleContract).toBeTypeOf('function');
      if (!module?.renderRoleContract) return;
      const matrix = promptFixture().matrix;
      const allRoles = ['v', 'p', 'pt', 'w2', 'w3', 'd', 'dt'] as const;
      const viewOf = (role: string, scenario: string) =>
        matrix.find(item => item.role === role && item.scenario === scenario)!.view;

      // role → 只允许出现的稳定规则锚点；未列出的角色一条都不该有。
      const guard: Record<string, readonly string[]> = {
        p: ['OpenSpec 变更规格（补充计划产物）'],
        pt: ['OpenSpec 变更规格审查（补充计划审查）'],
        d: ['包拆分与委派门槛'],
        w2: ['### Publication tool'],
        w3: ['### Publication tool'],
      };
      const everyAnchor = Object.values(guard).flat();
      for (const role of allRoles) {
        const rendered = module.renderRoleContract(viewOf(role, 'initial'));
        for (const anchor of everyAnchor) {
          const allowed = (guard[role] ?? []).includes(anchor);
          expect(
            rendered.includes(anchor),
            `${role} 首卡${allowed ? '必须' : '不得'}出现稳定规则「${anchor}」`,
          ).toBe(allowed);
        }
      }

      // W3 fail-closed 规则的守卫是「w3 且存在 publication-blocked 错误路由」，
      // 不是单纯的 w3 —— 用同一份 errorRoutes 在 w2 上验证角色守卫真的存在。
      const blockedRoute = {
        condition: 'publication-blocked',
        reasonCode: 'publication-blocked',
        owner: 'system',
        machineCheck: 'publication.receipt',
        nextAction: '如实报告当前事实，状态由服务端判定',
      };
      const w3Base = viewOf('w3', 'initial');
      const w2Base = viewOf('w2', 'initial');
      expect(module.renderRoleContract(w3Base)).not.toContain('### W3 publication fail-closed');
      expect(module.renderRoleContract({
        ...w3Base,
        errorRoutes: [...w3Base.errorRoutes, blockedRoute],
      } as never)).toContain('### W3 publication fail-closed');
      expect(module.renderRoleContract({
        ...w2Base,
        errorRoutes: [...w2Base.errorRoutes, blockedRoute],
      } as never)).not.toContain('### W3 publication fail-closed');

      // 续跑是增量：稳定规则不重发。
      for (const role of allRoles) {
        const rendered = module.renderRoleContract(viewOf(role, 'resume'));
        for (const anchor of everyAnchor) {
          expect(rendered, `${role} 续跑不得重发稳定规则「${anchor}」`).not.toContain(anchor);
        }
      }
    });
  });

});
