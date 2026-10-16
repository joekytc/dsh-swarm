import { Context } from '@deepseek-ai/cordis';
import Include from '@deepseek-ai/cordis-plugin-include';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import { dump } from 'js-yaml';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContext } from '../../lib/dispatcher/task-context.js';
import { PHASE_INSTRUCTIONS } from '../../lib/dispatcher/phase-model.js';
import { Config, type KanbanConfig } from '../../lib/config.js';

describe('published dsh-swarm prompt composition', () => {
  let cleanup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('loads the packaged plugin from a test cordis.yml and snapshots P/PT/DT prompts', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'dsh-swarm-prompt-loader-'));
    vi.stubEnv('DSH_HOME', join(profile, 'dsh'));
    vi.stubEnv('HOME', join(profile, 'home'));
    vi.useFakeTimers();

    const root = new Context();
    root.baseUrl = pathToFileURL(`${profile}/`).href;
    root.provide('agentPresets', { register: async () => async () => {} } as never);
    root.provide('tools', { guard: () => () => {} } as never);
    await root.plugin(Loader, { baseUrl: pathToFileURL(`${profile}/`).href });
    cleanup = async () => {
      try {
        await root.loader.remove('dsh-swarm');
        await root.loader.await();
      } catch { /* the test may fail before the Loader finishes mounting */ }
      (root as unknown as { emit(name: string): unknown }).emit('dispose');
      rmSync(profile, { recursive: true, force: true });
    };

    const cordisFile = join(profile, 'cordis.yml');
    writeFileSync(cordisFile, dump([{
      id: 'dsh-swarm',
      name: pathToFileURL(resolve('lib/index.js')).href,
      config: Config({ storageDir: join(profile, 'kanban') } as unknown as KanbanConfig),
    }]));
    await root.plugin(Include, { path: 'cordis.yml', initial: [], enableLogs: false });
    await root.loader.await();

    const kanban = root.get('kanban') as unknown as { service: import('../../lib/domain/kanban-service.js').KanbanService };
    expect(kanban?.service).toBeDefined();
    const service = kanban.service;
    const chain = await service.createChain({ title: 'Prompt snapshot', ownerSessionId: 'fixture', workspaceDir: '/repo' }, 'human');
    const specCard = await service.createSpecCard(chain.id, {
      problem: 'APPROVED_PROBLEM', solution: 'APPROVED_SOLUTION', user_stories: ['APPROVED_STORY'],
      impl_decisions: ['APPROVED_DECISION'], testing: 'APPROVED_TESTS', out_of_scope: 'APPROVED_OUT_OF_SCOPE',
    }, 'human', 'main');
    await service.approveSpecCard(specCard.id, 'human');

    const p = await service.createTask({ chainId: chain.id, title: 'Plan', assignee: 'p', mode: 'openspec', body: 'P_INCREMENT' }, 'v');
    const pt = await service.createTask({ chainId: chain.id, title: 'Plan review', assignee: 'pt', mode: 'review-plan', parents: [p.id], body: 'PT_INCREMENT' }, 'v');
    const d = await service.createTask({ chainId: chain.id, title: 'Implement', assignee: 'd', mode: 'execute', body: 'TARGET_BRANCH=main\nD_INCREMENT' }, 'v');
    const dt = await service.createTask({ chainId: chain.id, title: 'Implementation review', assignee: 'dt', mode: 'review-impl', parents: [d.id], body: 'DT_INCREMENT' }, 'v');
    const state = await service.snapshot();
    state.handoffs.set(p.id, {
      summary: 'DUPLICATE_P_SUMMARY',
      metadata: {
        artifacts_path: '/repo/openspec/changes/prompt-demo',
        pt_decision: { needed: true, reason: 'multi-module change' },
        checklist_contract: {
          checklistContractVersion: 1,
          artifactsPath: '/repo/openspec/changes/prompt-demo',
          tasksPath: '/repo/openspec/changes/prompt-demo/tasks.md',
          taskRefs: ['1.1'],
        },
      },
      completedAt: 1,
    });
    state.handoffs.set(d.id, {
      summary: 'DUPLICATE_D_SUMMARY',
      metadata: {
        branch: 'feature/prompt-demo', worktree_dir: '/repo/.worktrees/prompt-demo',
        changed_files: ['src/feature.ts'], commit_hash: 'abcdef0123456789', push: 'origin/feature/prompt-demo',
        tdd: { test_files: ['tests/feature.test.ts'], test_first: true },
        verification: { focused_tests: 'exit 0', build: 'exit 0' },
      },
      completedAt: 1,
    });
    const configProvider = { mode: 'remote', getEffective: () => ({ reviewEngine: { mode: 'managed', managed: { provider: 'fixture', model: 'fixture-model' } } }) } as never;
    const stable = (text: string): string => [
      [chain.id, '<chain>'], [specCard.id, '<spec>'], [p.id, '<p-task>'], [pt.id, '<pt-task>'], [d.id, '<d-task>'], [dt.id, '<dt-task>'],
    ].reduce((result, [actual, replacement]) => result.split(actual!).join(replacement!), text);
    const messages = {
      templates: { p: PHASE_INSTRUCTIONS.p, pt: PHASE_INSTRUCTIONS.pt, dt: PHASE_INSTRUCTIONS.dt },
      p: stable(buildContext(configProvider, p, state, false)),
      pt: stable(buildContext(configProvider, pt, state, false)),
      dt: stable(buildContext(configProvider, dt, state, false)),
    };
    expect(messages).toMatchInlineSnapshot(`
      {
        "dt": "# Task <dt-task>: Implementation review

      assignee=dt mode=review-impl

      权限提示：你的权限范围固定在会话工作区（workspace-write），越权操作（如 sandbox_permissions 升级写工作区外）会被自动拒绝且不可重试。遇到拒绝不要重试被拒操作，改用工作区内可行方式记录结果，然后调用 kanban_complete。

      ## Body
      DT_INCREMENT

      ## DT diff base
      - target_branch=main（source=approved SpecCard.targetBranch）
      ## 评审引擎（配置事实，唯一权威；禁止从历史交接推断）
      - reviewEngine.mode = managed（managed: provider=fixture model=fixture-model）
      - 托管：调 ocr_review{sub:'managed', from:'main', to:<metadata.branch>} 一次取归一化 findings；仅当工具返回「托管未配置」指引或 status !== 'completed' 时才静默改走委托（preview → rule → git diff 自评）
      - 测试验收范围：按 D 声明的 \`tdd.runner\`/\`tdd.command\` 复核（\`review_evidence.test.runner\` 必须与 D 声明逐字一致，D 无声明时回落 vitest）；全量结果仅留痕不阻断，禁止以范围外基线失败否定任务相关验证。
      - 历史 handoff / 旧链交接里的「托管未配置 / 回落委托」等叙述属过期事实，不得当现状。

      ## Spec card (approved)
      problem: APPROVED_PROBLEM
      solution: APPROVED_SOLUTION
      user_stories: APPROVED_STORY
      impl_decisions: APPROVED_DECISION
      testing: APPROVED_TESTS
      out_of_scope: APPROVED_OUT_OF_SCOPE
      attachments: 

      ## Parent task evidence

      - taskId=<d-task>

        metadata={"branch":"feature/prompt-demo","worktree_dir":"/repo/.worktrees/prompt-demo","changed_files":["src/feature.ts"],"commit_hash":"abcdef0123456789","push":"origin/feature/prompt-demo","tdd":{"test_files":["tests/feature.test.ts"],"test_first":true},"verification":{"focused_tests":"exit 0","build":"exit 0"}}

      ## OpenSpec checklist contract
      - 本链为 legacy 链（无 checklist 合同）：生命周期闸只留兼容留痕、不阻断；不得伪造 refs，也不得代勾任何 tasks.md。",
        "p": "# Task <p-task>: Plan

      assignee=p mode=openspec

      ## Body
      P_INCREMENT

      ## Spec card (approved)
      problem: APPROVED_PROBLEM
      solution: APPROVED_SOLUTION
      user_stories: APPROVED_STORY
      impl_decisions: APPROVED_DECISION
      testing: APPROVED_TESTS
      out_of_scope: APPROVED_OUT_OF_SCOPE
      attachments: ",
        "pt": "# Task <pt-task>: Plan review

      assignee=pt mode=review-plan

      权限提示：你的权限范围固定在会话工作区（workspace-write），越权操作（如 sandbox_permissions 升级写工作区外）会被自动拒绝且不可重试。遇到拒绝不要重试被拒操作，改用工作区内可行方式记录结果，然后调用 kanban_complete。

      ## Body
      PT_INCREMENT

      ## Spec card (approved)
      problem: APPROVED_PROBLEM
      solution: APPROVED_SOLUTION
      user_stories: APPROVED_STORY
      impl_decisions: APPROVED_DECISION
      testing: APPROVED_TESTS
      out_of_scope: APPROVED_OUT_OF_SCOPE
      attachments: 

      ## Parent task evidence

      - taskId=<p-task>

        metadata={"artifacts_path":"/repo/openspec/changes/prompt-demo","pt_decision":{"needed":true,"reason":"multi-module change"},"checklist_contract":{"checklistContractVersion":1,"artifactsPath":"/repo/openspec/changes/prompt-demo","tasksPath":"/repo/openspec/changes/prompt-demo/tasks.md","taskRefs":["1.1"]}}",
        "templates": {
          "dt": "## DT 最小任务兜底（实现校验+评审，只读）
      依据完整注入的 \`Spec card (approved)\` 与 D handoff；评审目标是 metadata.branch 指向的 feature 分支，metadata.worktree_dir 定位仓库（而非 TARGET_BRANCH），不猜目标。评审基准只用 DT 上下文 target_branch；缺失则不得猜测或调用 ocr_review，调用 kanban_block(reason 含 target-branch-unresolved) 请求补充分支。核对 changed_files、commit/push、TDD；按 D 声明的 \`tdd.runner\`/\`tdd.command\` 复核测试结果并留存 test/build/typecheck/lint/diff/git 证据。闸已在 D 交卡时于其 worktree 真实执行过 \`tdd.command\`，执行结果留痕在 D 卡 gate detail 里（含退出码与输出尾部）；DT 仍须独立复核验收范围与证据可信度，不得仅凭闸通过就认定测试充分。
      仅 target_branch 已解析时按配置引擎调用 ocr_review；工具不可用时 kanban_block(reason 含 review-tool-unavailable)。交付 review_evidence.test={exit:0,runner:<D 在 tdd.runner 声明的 runner>}（runner 必须与 D 声明逐字一致，D 无声明时回落 vitest）与 verdict/issues；issues 必须引用真实 refs 并含 location/basis/problem/suggestion，返工复审保留 refs/resolved。全量测试失败只留痕，不阻断范围内通过。DT 只读，不改源码/产物、不写业务文件、不提交、不注入凭据。
      review_evidence.issues 每条必须用 refs 标出其对应的 tasks.md dsh-task ref；只引用本链合同内真实 ref，不得编造或跨合同引用。返工轮保留已勾选项 [x]，以本轮未解决 issues 的 refs 关联 D 修复提交；复审对同组 refs 逐项给 resolved=true，禁止伪造勾选翻转。",
          "p": "## P 最小任务兜底（计划者）
      依据完整注入的 \`Spec card (approved)\` 与引用附件；body 只写本轮目标、路径与增量，不复述规格。只读核查目标仓库；产物写 \`openspec/changes/<change_name>/\` 下 proposal.md/design.md/tasks.md。
      交付 metadata.artifacts_path（绝对路径）、合法 pt_decision 与 checklist_contract(v1)；pt_decision 必须带 needed，needed=true 时 reason 必填并说明命中项。needed=true 任一即可：跨 ≥2 模块/目录或改公共 API/共享类型/配置；破坏性(breaking)/API/数据格式/迁移/兼容；≥2 个互斥方案；tasks ≥8 或核心模块重写；安全/权限/并发/迁移；specs 中 spec.md ≥3。needed=false 须全部满足反向条件：单文件/单模块且无公共接口/共享类型/配置改动；无 breaking/外部依赖；方案唯一、tasks <8 且无核心重写；无安全/权限/并发/迁移风险；specs 中 spec.md <3。tasks 每项须是单一可核对终态；禁止把全量测试或全仓库测试作为完成门禁，只列任务相关 tdd.test_files。greenfield 不建仓。P 不改代码、不运行构建/测试、不做 git/worktree/commit/push；事实不足则调用 kanban_block，reason 含 kb-insufficient，不得编造。",
          "pt": "## PT 最小任务兜底（计划评审，只读）
      依据完整注入的 \`Spec card (approved)\` 与 P 的 artifacts_path 评审计划；body 只写评审增量，不复述规格。按五要素核对需求、完整性、逻辑、结构准备度与已声明协议；需求外环境/工具因素不得作为阻断理由。
      交付 metadata.review_evidence（verdict,issues）及 artifacts_path 或 reviewPage。Issue 必须保留 location/basis/problem/suggestion；pass 仅列非阻塞建议。复审先逐条三态对账，保留 legacy/refs/resolved，不得漏掉旧 issue。PT 只读，不改产物/源码、不执行代码、不建卡。",
        },
      }
    `);
  });
});
