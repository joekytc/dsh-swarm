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
import { PHASE_INSTRUCTIONS as SOURCE_PHASE_INSTRUCTIONS } from '../../src/dispatcher/phase-model.js';
import { LEGACY_PHASE_INSTRUCTIONS } from '../../src/dispatcher/legacy-role-instructions.js';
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
    state.events.push({
      seq: Math.max(0, ...state.events.map(event => event.seq)) + 1,
      chainId: chain.id,
      taskId: d.id,
      kind: 'task/gate-skipped',
      payload: { reason: 'gates disabled; no gate command ran' },
      author: 'system',
      at: 2,
    });
    const gateSkippedSeq = state.events.find(event => event.taskId === d.id && event.kind === 'task/gate-skipped')!.seq;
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
    // Source intent and packaged legacy behavior are separate acceptance surfaces.
    expect(SOURCE_PHASE_INSTRUCTIONS.p).toBe('## P 阶段任务\n按本轮 P 角色合同形成计划与风险判定。');
    const dPrompt = buildContext(configProvider, d, state, false);
    const dReworkPrompt = buildContext(configProvider, { ...d, reworkOfTaskId: 'source-d-task' }, state, false);
    expect(SOURCE_PHASE_INSTRUCTIONS.d).toContain('按本轮 D 角色合同实施当前生效计划并交付。');
    // The v2 stage intent no longer carries role duties, and it must not ask
    // the model to self-report the greenfield marker: on a v2 chain the
    // approved spec card fact drives the marker injection, and the scaffold
    // obligation reaches the role through the role contract view.
    expect(SOURCE_PHASE_INSTRUCTIONS.d).not.toContain('greenfield scaffold');
    expect(SOURCE_PHASE_INSTRUCTIONS.d).not.toContain('GREENFIELD=1');
    // The legacy chain keeps its original stage body verbatim.
    expect(LEGACY_PHASE_INSTRUCTIONS.d).toContain('greenfield scaffold');
    expect(SOURCE_PHASE_INSTRUCTIONS['d']!.length).toBeLessThanOrEqual(900);
    for (const prompt of [dPrompt, dReworkPrompt]) {
      expect(prompt).toContain('gates.enabled=true');
      expect(prompt).toContain('complete 本身不证明命令运行');
    }
    // The stage kernel no longer carries the legacy role duties, so the
    // compensation has to be proven at the packaged level: the legacy prompt
    // body is the only place that still tells P/PT/DT what to write and what
    // not to do. If the compensation were dropped, the legacy chain would
    // silently lose these obligations.
    expect(messages.p).toContain('## Legacy execution contract');
    expect(messages.p).toContain('artifacts_path');
    // This chain was created directly without a checklist version. Its prompt must name the
    // receiver's actual P delivery keys and explicitly withhold the v1-only contract field.
    expect(messages.p).toMatch(/legacy 接收端机械校验[^\n]*artifacts_path[^\n]*pt_decision/);
    expect(messages.p).toContain('本链非 checklist-v1，不要求 checklist_contract');
    expect(messages.p).not.toContain('checklist_contract(v1)');
    expect(messages.p).toContain('只读仓库，不运行建构建或测试');
    expect(messages.pt).toContain('## Legacy execution contract');
    expect(messages.pt).toContain('review_evidence={verdict,issues}');
    expect(messages.pt).toContain('需求映射、完整性、逻辑一致性、结构准备度');
    expect(messages.dt).toContain('## Legacy execution contract');
    expect(messages.dt).toContain('OCR 不可用或失败不阻塞 DT');
    expect(messages.dt).not.toContain('缺少评审引擎才 block review-tool-unavailable');
    expect(messages.dt).toContain('不重跑 D 任意命令');
    // The D legacy duties are compensation for the removed stage kernel, so
    // the delegation rule has to survive at the packaged level too.
    expect(dPrompt).toContain('## Legacy execution duties');
    expect(dPrompt).toContain('子代理驱动');
    expect(dPrompt).toContain('委派深度上限 1 层');
    expect(SOURCE_PHASE_INSTRUCTIONS.dt).toBe('## DT 阶段任务\n按本轮 DT 角色合同评审当前实现。');
    expect(messages.dt).toContain('只有 task/gate-passed 证明系统已执行冻结 command');
    expect(messages.dt).toContain('不得从 D complete/handoff 推断命令已运行');
    expect(messages.dt).toContain('不得重跑任意 D 命令');
    expect(SOURCE_PHASE_INSTRUCTIONS['dt']!.length).toBeLessThanOrEqual(900);
    expect(messages.dt).toContain(`latest task/gate-skipped seq=${gateSkippedSeq} status=unverified (D parent <d-task>)`);
    expect(messages.dt).not.toContain('gates disabled; no gate command ran');
    expect(messages.dt).toContain('测试验收范围以 SpecCard 冻结的 TddPlan 为准');
    expect(messages.dt).toContain('成功的 D 闸会把实际执行的 runner/command/source 规范回 D handoff');
    expect(messages.dt).not.toContain('测试验收范围：按 D 声明的 tdd.runner/tdd.command 评估');
    expect(messages).toMatchInlineSnapshot(`
      {
        "dt": "# Task <dt-task>: Implementation review

      executionContractMode=legacy

      assignee=dt mode=review-impl

      ## Delivery contract
      - complete metadata fields: review_evidence
      - legacy 接收端机械校验 review_evidence；DT 还校验 test、build|typecheck、lint、diff、git、openCodeReview、tdd，以及 test.runner 与 D 声明一致。
      - 交付对象挂载位置：handoff.metadata 的**顶层键**（键名见下方 schema；不要放进 metadata.handoff 或其它嵌套层）
      - exact output schema: {"type":"object","properties":{"review_evidence":{"anyOf":[{"type":"object","properties":{"verdict":{"const":"pass"},"issues":{"type":"array","items":{"type":"object"}},"test":{"type":"object","properties":{"exit":{"const":0},"runner":{"const":"vitest"}},"required":["exit","runner"]},"build":{"type":"object"},"typecheck":{"type":"object"},"lint":{"type":"object"},"diff":{"type":"object"},"git":{"type":"object"},"openCodeReview":{"type":"object"},"tdd":{"anyOf":[{"type":"object","properties":{"test_files":{"type":"array","items":{"type":"string","minLength":1},"minItems":1},"test_first":{"type":"boolean"}},"required":["test_files"]},{"type":"object","properties":{"skipped":{"type":"object","properties":{"reason":{"type":"string","minLength":1}},"required":["reason"]}},"required":["skipped"]}]},"tddUnavailableApproved":{"const":true}},"required":["verdict","issues","test","lint","diff","git","openCodeReview","tdd"],"anyOf":[{"type":"object","properties":{"build":{"type":"object"}},"required":["build"]},{"type":"object","properties":{"typecheck":{"type":"object"}},"required":["typecheck"]}]},{"type":"object","properties":{"verdict":{"const":"fail"},"issues":{"type":"array","items":{"type":"object"}},"test":{"type":"object","properties":{"exit":{"type":"number"},"runner":{"const":"vitest"}},"required":["exit","runner"]},"build":{"type":"object"},"typecheck":{"type":"object"},"lint":{"type":"object"},"diff":{"type":"object"},"git":{"type":"object"},"openCodeReview":{"type":"object"},"tdd":{"anyOf":[{"type":"object","properties":{"test_files":{"type":"array","items":{"type":"string","minLength":1},"minItems":1},"test_first":{"type":"boolean"}},"required":["test_files"]},{"type":"object","properties":{"skipped":{"type":"object","properties":{"reason":{"type":"string","minLength":1}},"required":["reason"]}},"required":["skipped"]}]},"tddUnavailableApproved":{"const":true}},"required":["verdict","issues","test","lint","diff","git","openCodeReview","tdd"],"anyOf":[{"type":"object","properties":{"build":{"type":"object"}},"required":["build"]},{"type":"object","properties":{"typecheck":{"type":"object"}},"required":["typecheck"]}]}]}},"required":["review_evidence"]}
      - shape example: {"review_evidence":{"verdict":"pass","issues":[],"test":{"exit":0,"runner":"vitest"},"build":{"exit":0},"lint":{"exit":0},"diff":{"files":["<repo-relative path>"]},"git":{"branch":"<feature branch>"},"openCodeReview":{"conclusion":"pass"},"tdd":{"test_files":["<test path>"],"test_first":true}}}
      - fallback reason: D/DT delivery requires non-empty current plan items
      - complete metadata 按既有 legacy 角色指令与接收端反馈提交；不得借用其它 phase 的 schema。

      ## Legacy execution contract
      - KB mode=not-applicable
      - Legacy 实证范围：D 的交付提交/worktree、范围、规格映射、构建/类型检查和测试证据；如果缺少 D 闸记录，把执行标为 unverified，不重跑 D 任意命令。
      - target 可解析时优先按当前 reviewEngine.mode 使用 ocr_review；OCR 不可用或失败不阻塞 DT，应根据批准目标、diff、源码调用链和真实验证证据独立只读评审并记录 OCR 状态及依据，证据不足不得自动通过。target 未解析仍按 target-branch-unresolved 处理。
      - 交付 review_evidence={verdict,issues,...}。legacy test 形状必须为 test = { exit: 0, runner: "<D 声明的 runner>" }；critical/high 问题须附定位、触发、依据、影响与真实证据，证据文件首行为 [exit code: N]。
      - Red evidence 可用测试提交早于实现、同提交 tdd.red.exit!=0 或真实输出证明；只读核对 tasks.md，不代勾、不修源码、不提交、不注入凭据。
      - 按系统反馈处理可纠正的字段与引用；能力故障先恢复，权限或批准边界变化交既定流程，不绕过 ToolGuard。
      ### 长任务心跳
      - 长任务（长时间命令、大批量文件处理、跨多轮工具调用）期间应主动发心跳保活，否则看门狗可能按 stale 超时回收本卡。
      - 心跳是幂等的保活动作：它只表示"我还在干活"，不会被当成失败重试，也不会消耗重试预算。
      - 不要用反复发心跳来重试失败操作；失败的真实原因与下一步仍按下方错误路由处理。

      权限提示：你的权限范围固定在会话工作区（workspace-write），越权操作（如 sandbox_permissions 升级写工作区外）会被自动拒绝且不可重试。遇到拒绝不要重试被拒操作，改用工作区内可行方式记录结果，然后调用 kanban_complete。

      ## Body
      DT_INCREMENT

      ## DT diff base
      - target_branch=main（source=approved SpecCard.targetBranch）
      ## 评审引擎（配置事实，唯一权威；禁止从历史交接推断）
      - reviewEngine.mode = managed（managed: provider=fixture model=fixture-model）
      - 托管：优先调 ocr_review{sub:'managed', from:'main', to:<metadata.branch>}；OCR 缺失或失败时按工具指引直接依据 git diff、源码与真实验证证据独立评审，记录 OCR 状态。
      - 测试验收范围以 SpecCard 冻结的 TddPlan 为准；成功的 D 闸会把实际执行的 runner/command/source 规范回 D handoff，review_evidence.test.runner 必须与该 canonical runner 一致（D 无 runner 声明时回落 vitest）。D 卡 complete 本身不证明闸已执行。下方 system gate summary 中，只有 task/gate-passed 证明系统已执行冻结 command（含按 tdd.test_files 展开的占位符）并接受结果；task/gate-skipped 或无事件为 unverified；task/gate-failed 可能是执行前置门失败或命令失败，不能单凭事件类型推断执行。系统闸判据：超时优先归环境类；超时以外任何非空 signal 都打回，不论退出码；仅无退出码且无 signal 才归环境类；ShellExecutor 缺失或调用被拒也归环境类；任何非零退出码（包括 126/127、command not found）都打回。summary 不含 event detail 或命令输出；不得从 D complete/handoff 推断命令已运行，不得重跑任意 D 命令或绕过 DT 只读 ToolGuard。仅使用 DT 允许的只读证据；无法独立核实命令范围或结果时如实说明缺证，并仍须独立评估验证范围与证据充分性。全量结果仅留痕不阻断，禁止以范围外基线失败否定任务相关验证。
      - 历史 handoff / 旧链交接里的「托管未配置 / 回落委托」等叙述属过期事实，不得当现状。

      ## D gate event summary (read-only)
      - latest task/gate-skipped seq=9 status=unverified (D parent <d-task>)
      - task/gate-passed means the system gate executed the D-declared command and accepted its result; task/gate-skipped or no event means unverified; task/gate-failed may be a preflight or command failure and does not by itself prove execution.
      - This summary omits event detail and command output. DT must review verification scope independently, remain read-only, and never rerun arbitrary D commands or bypass its ToolGuard.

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
      - 本链为 legacy 链（无 checklist 合同）：生命周期闸只留兼容留痕、不阻断；不得代勾任何 tasks.md。",
        "p": "# Task <p-task>: Plan

      executionContractMode=legacy

      assignee=p mode=openspec

      ## Delivery contract
      - complete metadata fields: artifacts_path, pt_decision
      - legacy 接收端机械校验：artifacts_path、pt_decision；pt_decision 必须含布尔 needed，needed=true 时含非空 reason。
      - 交付对象挂载位置：handoff.metadata 的**顶层键**（键名见下方 schema；不要放进 metadata.handoff 或其它嵌套层）
      - exact output schema: {"type":"object","properties":{"artifacts_path":{"type":"string","minLength":1},"pt_decision":{"anyOf":[{"type":"object","properties":{"needed":{"const":false},"reason":{"type":"string","minLength":1}},"required":["needed"]},{"type":"object","properties":{"needed":{"const":true},"reason":{"type":"string","minLength":1}},"required":["needed","reason"]}]}},"required":["artifacts_path","pt_decision"]}
      - shape example: {"artifacts_path":"<absolute openspec change path>","pt_decision":{"needed":false}}

      ## Legacy execution contract
      - KB mode=not-applicable
      - 基于批准规格和父任务交接写出 proposal.md/design.md/tasks.md；仓库事实不足时只读查证，不查外网。
      - 交接 metadata 带 artifacts_path 绝对路径、合法 pt_decision；本链非 checklist-v1，不要求 checklist_contract。needed=true/false 均写具体 reason；按实现包和实质风险判断，不以文档数量机械触发。
      - tasks.md 每项须有单一、可独立核对的完成终态并保留 marker \`<!-- dsh-task:<ref> -->\`，交付时保持 [ ]；proposal.md 含「上游协议遵循说明」，只对账规格卡声明的协议。
      - testing 段与冻结的 SpecCard.tddPlan 逐字对齐 runner/command/source/testFiles，不引入计划外 runner、依赖或测试框架。
      - 只读仓库，不运行建构建或测试，不改源码、不执行 Git、不安装依赖；不改规格卡、不写 KB、不建卡。
      - 按系统反馈处理可纠正的字段与引用；能力故障先恢复，权限或批准边界变化交既定流程，不绕过 ToolGuard。
      ### 长任务心跳
      - 长任务（长时间命令、大批量文件处理、跨多轮工具调用）期间应主动发心跳保活，否则看门狗可能按 stale 超时回收本卡。
      - 心跳是幂等的保活动作：它只表示"我还在干活"，不会被当成失败重试，也不会消耗重试预算。
      - 不要用反复发心跳来重试失败操作；失败的真实原因与下一步仍按下方错误路由处理。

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

      executionContractMode=legacy

      assignee=pt mode=review-plan

      ## Delivery contract
      - complete metadata fields: review_evidence, artifacts_path|review_evidence.reviewPage|reviewPage
      - legacy 接收端机械校验：review_evidence.verdict、review_evidence.issues 与 artifacts_path|review_evidence.reviewPage|reviewPage 之一；target 等 v2 字段不受校验。verdict=fail 必须至少一条未解决的 critical/high issue。
      - artifacts_path 位于 handoff.metadata 顶层，值为非空字符串。
      - review_evidence.reviewPage 位于 handoff.metadata.review_evidence 内，形状为 { pagePath, kbUrl }。
      - 顶层 reviewPage 是兼容别名，权威位置是 review_evidence.reviewPage；兼容值为 handoff.metadata.reviewPage 的非空字符串。
      - 交付对象挂载位置：handoff.metadata 的**顶层键**（键名见下方 schema；不要放进 metadata.handoff 或其它嵌套层）
      - exact output schema: {"type":"object","properties":{"review_evidence":{"type":"object","properties":{"verdict":{"enum":["pass","fail"]},"issues":{"type":"array","items":{"type":"object"}},"reviewPage":{"type":"object","properties":{"pagePath":{"type":"string","minLength":1},"kbUrl":{"type":"string","minLength":1}},"required":["pagePath","kbUrl"],"additionalProperties":false}},"required":["verdict","issues"]},"artifacts_path":{"type":"string","minLength":1},"reviewPage":{"type":"string","minLength":1}},"anyOf":[{"type":"object","properties":{"review_evidence":{"type":"object","properties":{"verdict":{"enum":["pass","fail"]},"issues":{"type":"array","items":{"type":"object"}},"reviewPage":{"type":"object","properties":{"pagePath":{"type":"string","minLength":1},"kbUrl":{"type":"string","minLength":1}},"required":["pagePath","kbUrl"],"additionalProperties":false}},"required":["verdict","issues"]},"artifacts_path":{"type":"string","minLength":1}},"required":["review_evidence","artifacts_path"]},{"type":"object","properties":{"review_evidence":{"type":"object","properties":{"verdict":{"enum":["pass","fail"]},"issues":{"type":"array","items":{"type":"object"}},"reviewPage":{"type":"object","properties":{"pagePath":{"type":"string","minLength":1},"kbUrl":{"type":"string","minLength":1}},"required":["pagePath","kbUrl"],"additionalProperties":false}},"required":["verdict","issues","reviewPage"]}},"required":["review_evidence"]},{"type":"object","properties":{"review_evidence":{"type":"object","properties":{"verdict":{"enum":["pass","fail"]},"issues":{"type":"array","items":{"type":"object"}},"reviewPage":{"type":"object","properties":{"pagePath":{"type":"string","minLength":1},"kbUrl":{"type":"string","minLength":1}},"required":["pagePath","kbUrl"],"additionalProperties":false}},"required":["verdict","issues"]},"reviewPage":{"type":"string","minLength":1}},"required":["review_evidence","reviewPage"]}]}
      - shape example: {"review_evidence":{"verdict":"pass","issues":[]},"artifacts_path":"<absolute inherited artifacts path>"}

      ## Legacy execution contract
      - KB mode=not-applicable
      - 只读核对需求映射、完整性、逻辑一致性、结构准备度及声明协议；环境、工具或凭证等需求外事项不得单独阻断。按 SpecCard.tddPlan 核对计划 testing。
      - 交付 review_evidence={verdict,issues}，并带 artifacts_path 或 reviewPage。Issue 必须有定位、依据、问题和建议；pass 只列非阻塞建议。
      - 复审逐条三态对账并保留旧 issue 的 refs、resolved 与 legacy: true 标记；先判断旧账是否清零，未修复项继续 fail，不因轮次自动降级批准标准。
      - 只读源码和计划，不修改产物，不执行开发验证，不建卡、不改规格、不写 KB。
      - 按系统反馈处理可纠正的字段与引用；能力故障先恢复，权限或批准边界变化交既定流程，不绕过 ToolGuard。
      ### 长任务心跳
      - 长任务（长时间命令、大批量文件处理、跨多轮工具调用）期间应主动发心跳保活，否则看门狗可能按 stale 超时回收本卡。
      - 心跳是幂等的保活动作：它只表示"我还在干活"，不会被当成失败重试，也不会消耗重试预算。
      - 不要用反复发心跳来重试失败操作；失败的真实原因与下一步仍按下方错误路由处理。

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

        metadata={"artifacts_path":"/repo/openspec/changes/prompt-demo","pt_decision":{"needed":true,"reason":"multi-module change"},"checklist_contract":{"checklistContractVersion":1,"artifactsPath":"/repo/openspec/changes/prompt-demo","tasksPath":"/repo/openspec/changes/prompt-demo/tasks.md"}}",
        "templates": {
          "dt": "## DT 阶段任务
      按本轮 DT 角色合同评审当前实现。",
          "p": "## P 阶段任务
      按本轮 P 角色合同形成计划与风险判定。",
          "pt": "## PT 阶段任务
      按本轮 PT 角色合同评审当前计划。",
        },
      }
    `);
  });
});
