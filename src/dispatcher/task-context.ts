/** 任务上下文纯拼装（agent-runner.ts 三拆之第一拆）：按角色/链状态组装派发给角色 agent 的
 *  prompt 上下文。纯函数——只读 configProvider 与 snapshot，无状态机写、无副作用
 *  （ensureLocalKbRoot 幂等建库根除外，与原实现一致）。 */
import type { KanbanService } from '../domain/kanban-service.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { BoardState, ReviewIssue, Task } from '../domain/types.js';
import { ensureLocalKbRoot } from '../wiki/local-kb.js';
import { resolveChainChecklistContract } from '../domain/openspec-checklist.js';
import { requiredDeliveryKeys } from '../domain/delivery-contract.js';
import { semanticParentDeps } from '../domain/task-parents.js';
import { slimParentMetadata } from './context-dedup.js';

/** OpenSpec checklist contract 注入节（v1 链 → D/DT/W3）：唯一来源 = 同链最新已完成 P/openspec
 *  handoff 的 metadata.checklist_contract——不落父 metadata 瘦身通道，taskRefs 超长不得截断。
 *  legacy 链只注入兼容提示，不伪造 refs。 */
function checklistContractSection(state: BoardState, chainId: string, stage: 'd' | 'dt' | 'w3', linkedRework = false): string {
  const chain = state.chains.get(chainId);
  if (!chain || chain.checklistContractVersion !== 1) {
    return '## OpenSpec checklist contract\n- 本链为 legacy 链（无 checklist 合同）：生命周期闸只留兼容留痕、不阻断；不得伪造 refs，也不得代勾任何 tasks.md。';
  }
  const resolved = resolveChainChecklistContract(state, chainId);
  if (resolved.kind === 'invalid') {
    return '## OpenSpec checklist contract\n- 合同解析失败（fail-closed：complete 会被生命周期闸拒绝）：' + resolved.errors.join('; ');
  }
  if (resolved.kind === 'legacy') {
    return '## OpenSpec checklist contract\n- 本链尚无已完成 P 交付，暂无合同可注入（闸按 legacy 兼容处理）。';
  }
  const c = resolved.contract;
  const duty = stage === 'd' && linkedRework
    ? '- 返工纪律：已勾选项保持 [x]，禁止重置或伪造 checkbox 翻转；按关联评审 issues 的 refs 定点修复，以新的 commit_hash + changed_files 交付真实修复；后续 DT 对同组 refs 给 resolved=true。'
    : stage === 'd'
    ? '- 纪律：开工先把 change 目录（artifactsPath）整体复制到 feature worktree 同相对路径；逐项实施，该项验证通过后才把对应 checkbox 由 [ ] 勾为 [x]，并与该项实施同一提交落库；禁止改任务语义文本与 dsh-task marker；禁止完成前一次性全勾选。'
    : stage === 'dt'
      ? '- 纪律：只读核对 worktree 中 tasks.md 勾选态，逐项核对任务/实现/测试一致性；返工复审必须对关联 issue refs 给 resolved=true 才能 pass；只读不得代勾。'
      : '- 纪律：读取 worktree 中 tasks.md 真实勾选态，report.tasks 按 ref/text/done 逐条如实映射（顺序与 tasks.md 一致）；只读不得代勾。';
  return [
    '## OpenSpec checklist contract',
    `- artifactsPath: ${c.artifactsPath}`,
    `- tasksPath: ${c.tasksPath}（P 主工作目录源路径；执行副本 = feature worktree 同相对路径）`,
    `- taskRefs(${c.taskRefs.length}): ${c.taskRefs.join(', ')}`,
    duty,
  ].join('\n');
}

function checklistStageOf(task: Task, state: BoardState): 'd' | 'dt' | 'w3' | null {
  if (task.assignee === 'd' && task.mode === 'execute') return 'd';
  if (task.assignee === 'dt') return 'dt';
  return task.assignee === 'w' && task.mode === 'kb'
    && semanticParentDeps(state.tasks.values(), task.chainId, 'w', 'kb').some(x => x.assignee === 'd') ? 'w3' : null;
}

function completeKeys(task: Task): string {
  if (task.assignee === 'p' && task.mode === 'openspec') return 'artifacts_path,pt_decision,checklist_contract(v1)';
  if (task.assignee === 'd') return 'branch,changed_files,commit_hash|push,tdd(test_files,test_first|skipped.reason)';
  if (task.assignee === 'dt') return 'review_evidence(verdict,issues(refs,resolved),test(exit,runner=vitest),build|typecheck,lint,diff,git,openCodeReview,tdd(test_files,test_first|skipped.reason))';
  if (task.assignee === 'pt') return 'review_evidence(verdict,issues),artifacts_path|review_evidence.reviewPage';
  return requiredDeliveryKeys(task.assignee, task.mode).join(',') || 'summary';
}

function reviewEngineSection(configProvider: ConfigProvider): string {
  const re = configProvider.getEffective().reviewEngine as
    | { mode?: 'delegate' | 'managed'; managed?: { provider?: string; model?: string } }
    | undefined;
  const mode = re?.mode ?? 'delegate';
  const provider = re?.managed?.provider ?? '';
  const model = re?.managed?.model ?? '';
  return [
    '## 评审引擎（配置事实，唯一权威；禁止从历史交接推断）',
    `- reviewEngine.mode = ${mode}${provider && model ? `（managed: provider=${provider} model=${model}）` : ''}`,
    mode === 'managed'
      ? "- 托管：调 ocr_review{sub:'managed', from:<TARGET_BRANCH>, to:<branch>} 一次取归一化 findings；仅当工具返回「托管未配置」指引或 status !== 'completed' 时才静默改走委托（preview → rule → git diff 自评）"
      : "- 委托：ocr_review{sub:'preview'} → ocr_review{sub:'rule'} → 自行 git diff 逐文件评审",
    '- 测试验收范围：运行 `npx vitest run <tdd.test_files>`；全量结果仅留痕不阻断，禁止以范围外基线失败否定任务相关验证。',
    '- 历史 handoff / 旧链交接里的「托管未配置 / 回落委托」等叙述属过期事实，不得当现状。',
  ].join('\n');
}

function resumeDelta(task: Task, state: BoardState, configProvider: ConfigProvider): string {
  const lastClaim = state.events.filter(e => e.taskId === task.id && e.kind === 'task/claimed').at(-1)?.seq ?? 0;
  const decisions = state.events.filter(e => e.taskId === task.id && e.seq > lastClaim
    && (e.kind === 'task/unblocked' || (e.kind === 'task/commented' && (e.author === 'human' || e.author === 'system'))));
  const source = task.reworkOfTaskId ? state.tasks.get(task.reworkOfTaskId) : undefined;
  const dependencies = semanticParentDeps(state.tasks.values(), task.chainId, task.assignee, task.mode);
  const semanticParents = [...state.tasks.values()].filter(candidate => candidate.chainId === task.chainId
    && dependencies.some(dep => dep.assignee === candidate.assignee && dep.mode === candidate.mode));
  const progress = [...new Set([...task.parents, ...semanticParents.map(parent => parent.id), ...(source ? [source.id] : [])])]
    .filter(id => ['done', 'archived'].includes(state.tasks.get(id)?.status ?? ''))
    .map(id => {
      const handoff = state.handoffs.get(id);
      const facts = ['commit_hash', 'changed_files', 'branch', 'worktree_dir', 'artifacts_path']
        .filter(key => handoff?.metadata[key] !== undefined)
        .map(key => `${key}=${JSON.stringify(handoff!.metadata[key])}`);
      return `${id} status=${state.tasks.get(id)!.status}: ${handoff?.summary ?? '(no handoff)'}\n${facts.join('\n')}`;
    });
  const parts = [
    `# Task ${task.id}: ${task.title}`, '## Resume delta',
    `## Prior attempts: ${task.attempts} (resume session)`,
    '## Decisions',
    ...decisions.map(e => `${e.author}: ${e.kind === 'task/commented' ? String(e.payload['body'] ?? '').slice(0, 200) : String(e.payload['reason'] ?? '')}`),
    '## Progress', ...progress,
    '## Next step', `继续未完成修复，遵守角色合同与 TDD；按验证证据调用 kanban_complete 或 kanban_block。complete metadata: ${completeKeys(task)}`,
  ];
  if (task.assignee === 'dt') parts.push(reviewEngineSection(configProvider));
  const lastFailure = state.events.filter(e => e.taskId === task.id && (e.kind === 'task/failed' || e.kind === 'task/blocked')).at(-1);
  if (lastFailure) parts.push('last failure: ' + String(lastFailure.payload['reason'] ?? ''));
  const stage = checklistStageOf(task, state);
  if (stage) {
    const resolved = resolveChainChecklistContract(state, task.chainId);
    let copy = resolved.kind === 'v1'
      ? ['## OpenSpec checklist contract', `artifactsPath=${resolved.contract.artifactsPath}`, `tasksPath=${resolved.contract.tasksPath}`,
        `taskRefs=${resolved.contract.taskRefs.join(',')}`, `complete metadata: ${completeKeys(task)}`,
        stage === 'd' ? task.reworkReviewTaskId ? '返工保留已勾 [x]，禁止伪造翻转；本轮 issue refs 关联新的修复 commit_hash，DT 对同 refs 给 resolved=true。' : '逐项验证后勾选并同提交；保留任务文本与 marker；复制 change 到 feature worktree。' : '只读核对，不得代勾；W3 report.tasks 按 ref/text/done 原序如实映射。'].join('\n')
      : checklistContractSection(state, task.chainId, stage);
    const bytes = Buffer.byteLength(copy, 'utf8');
    if (bytes > 1000) copy += `\n[contract-copy-overflow] bytes=${bytes} limit=1000; all refs preserved`;
    parts.push(copy);
  }
  return parts.join('\n\n');
}

/** 组装派发上下文（原 AgentRunner 私有方法拆模块函数）：方法体与全部技术注释逐字随迁，
 *  唯一差异 this.configProvider → configProvider 显式传参。 */
export function buildContext(
  configProvider: ConfigProvider,
  task: Task,
  state: Awaited<ReturnType<KanbanService['snapshot']>>,
  resume: boolean,
): string {
  if (resume) return resumeDelta(task, state, configProvider);
  const parts: string[] = [`# Task ${task.id}: ${task.title}`, `assignee=${task.assignee} mode=${task.mode}`];
  if ((task.assignee === 'w' && task.mode === 'kb') || task.assignee === 'd') {
    const environment = task.parents.flatMap(id => {
      const metadata = state.handoffs.get(id)?.metadata ?? {};
      return ['page_path', 'branch', 'worktree_dir'].flatMap(key => typeof metadata[key] === 'string' ? [`${key}=${metadata[key]}`] : []);
    });
    if (environment.length) parts.push('## Environment\n' + environment.join('\n'));
  }
  // 权限提示仅对受限角色显示（v 无写、d/execute 全权、p/w 全权但受工具级写护栏约束——写边界不靠 prompt 软约束）
  if (task.assignee !== 'v' && !(task.assignee === 'd' && task.mode === 'execute') && task.assignee !== 'p' && task.assignee !== 'w') {
    parts.push('权限提示：你的权限范围固定在会话工作区（workspace-write），越权操作（如 sandbox_permissions 升级写工作区外）会被自动拒绝且不可重试。遇到拒绝不要重试被拒操作，改用工作区内可行方式记录结果，然后调用 kanban_complete。');
  }
  // D(execute) = 唯一执行者（danger-full-access，无权限提示）——目标仓库内实际写代码 + git 提交推送
  if (task.assignee === 'd' && task.mode === 'execute') {
    if (task.reworkOfTaskId) parts.push('## 执行者职责\n按本轮 issues/refs 定点修复；保留 TDD、测试、构建、feature 分支提交和交付义务。complete metadata 必须带 changed_files、commit_hash 或 push、tdd（代码必须 test_files/test_first；仅文档配置可 skipped.reason）。');
    else parts.push('## 执行者职责\n你是链路唯一执行者（不是只读对齐/校验）：在目标仓库（见 Body 的 TARGET_REPO）内 git worktree/branch → 按规格卡 solution/testing 改代码/README → git commit → git push → 自检（跑测试/构建）。本会话为 full-access（可写目标仓库与 git 凭据已注入），不要做只读对齐/校验交差。调用 kanban_complete 时 metadata 必须带 git 产物证据：changed_files（v1 checklist 链为非空 string[] 仓库相对路径）+ commit_hash 与 push 至少其一，否则完成会被拒绝、链路不会收尾。v1 链仅在 changed_files 全为文档/配置路径（可含 tasks.md）时可声明 tdd.skipped；包含代码路径必须提供 TDD 证据。');
  }
  if (task.body) parts.push(`## Body
${task.body}`);
  if (task.assignee === 'dt') parts.push(reviewEngineSection(configProvider));
  // W local KB 模式：注入本地库根 + llm-wiki 用法 + 排序原则 + 交付约定（remote 模式不注入）。
  // 库内复制/移动补句：DIRECT cp/mv/mkdir 工具永远匹配不到 KB 目标（无 path/file_path
  // 实参）会被护栏拒绝——必须显式指引 W 用 write 工具做库内复制/移动。
  if (task.assignee === 'w' && configProvider.mode === 'local') {
    const kbRoot = ensureLocalKbRoot();
    parts.push(
      '## 知识库（本地模式）',
      `- 本地库根：${kbRoot}（llm-wiki 原生结构；只读仓库源码，唯一可写区域为该库根）；库内复制/移动一律用 write 工具（cp/mv 会被护栏拒绝）`,
      '- 经 skill 工具加载 llm-wiki 完成查写（query/ingest/crystallize）；库未初始化时先按其 init 工作流初始化（幂等）',
      '- 检索排序原则：相关性优先 7 : 新鲜度 3',
      '- 交付：page_path = 库根下 wiki/** 相对路径（如 wiki/sources/ch_<chainId>/t_<taskId>.md）；kb_url = 空串',
      '- 本地模式不 ingest 外部 URL；wiki_search/wiki_read/wiki_write 不可用（未注册）',
    );
  }
  // D/DT local 库根注入（审查修订）：d:execute local 文案称「库根见运行时上下文」，
  // 此处必须真的注入，否则 D 不知道去哪读计划；DT fs 写评审页同理。
  if ((task.assignee === 'd' || task.assignee === 'dt') && configProvider.mode === 'local') {
    parts.push(
      '## 本地知识库（local KB mode）',
      `- 本地库根：${ensureLocalKbRoot()}`,
      task.assignee === 'd'
        ? task.reworkOfTaskId ? '- 本轮仅按返工清单读取修复所需资料；不得重跑源计划流程。' : '- 实施计划原文 = 父任务交接 page_path（库根下 wiki/** 相对路径）→ 直接 fs 读 <库根>/<page_path>；KB 经验召回经 skill 工具加载 llm-wiki（本地库）'
        : '- 评审页经 fs 写 <库根>/wiki/queries/ch_<chainId>/review/<name>.md（库根外一律只读）',
    );
  }
  // 规格卡六段 + 附件注入（经 Chain.specCardId），角色 agent 的输入契约，原汁原味
  const chain = state.chains.get(task.chainId);
  const specCard = chain?.specCardId ? state.specCards.get(chain.specCardId) : null;
  if (specCard && task.reworkOfTaskId) {
    parts.push(`## Spec attachments\n${specCard.attachments.map(a => `${a.kind}:${a.ref}`).join(' | ')}`);
  } else if (specCard && task.assignee === 'w' && task.mode === 'kb') {
    parts.push(`## Spec card (approved)\nproblem: ${specCard.sections.problem.split(/[。！？\n]/, 1)[0]}\nattachments: ${specCard.attachments.map(a => `${a.kind}:${a.ref}`).join(' | ')}`);
  } else if (specCard) {
    parts.push(
      '## Spec card (approved)\n' +
      `problem: ${specCard.sections.problem}\n` +
      `solution: ${specCard.sections.solution}\n` +
      `user_stories: ${specCard.sections.user_stories.join(' | ')}\n` +
      `impl_decisions: ${specCard.sections.impl_decisions.join(' | ')}\n` +
      `testing: ${specCard.sections.testing}\n` +
      `out_of_scope: ${specCard.sections.out_of_scope}\n` +
      `attachments: ${specCard.attachments.map((a) => `${a.kind}:${a.ref}`).join(' | ')}`,
    );
  }
  const parents = task.parents.map((pid) => state.handoffs.get(pid)).filter(Boolean);
  if (parents.length > 0) {
    parts.push('## Parent task results');
    for (const h of parents) {
      parts.push(`- summary: ${h!.summary}`);
      parts.push(`- metadata: ${JSON.stringify(slimParentMetadata((h!.metadata ?? {}) as Record<string, unknown>))}`);
    }
  }
  // OpenSpec checklist contract：仅 D/DT/W3 注入（W2/P/PT 不适用）；v1 合同直接取自同链最新
  // 已完成 P handoff，不走 slimParentMetadata 数组截断通道。
  const checklistStage = checklistStageOf(task, state);
  if (checklistStage) parts.push(checklistContractSection(state, task.chainId, checklistStage, Boolean(task.reworkReviewTaskId)));
  // 阻塞 resume 场景：注入最近阻塞原因 + 阻塞后评论（[blocked-review]/主 agent 方向）
  const blocks = state.events.filter((e) => e.taskId === task.id && e.kind === 'task/blocked');
  const lastBlock = blocks.at(-1);
  if (lastBlock) {
    const sinceBlock = state.events
      .filter((e) => e.taskId === task.id && e.kind === 'task/commented' && e.at >= lastBlock.at && (e.author === 'human' || e.author === 'system'))
      .slice(-5);
    parts.push('## Review guidance (blocked task resume)');
    parts.push('- last block reason: ' + String(lastBlock.payload['reason'] ?? ''));
    if (sinceBlock.length > 0) {
      parts.push('- guidance comments:');
      for (const c of sinceBlock) {
        parts.push(`  - ${c.author}: ${String(c.payload['body'] ?? '').slice(0, 200)}`);
      }
    } else {
      parts.push('- no guidance comments yet: coordinate the fix direction with the orchestrator/human, then call kanban_complete');
    }
  }
  // 返工场景（task.reworkOfTaskId 非空且 reviewStatus='pending'）：
  // 注入上一轮评审的对账状态 + 未修复项速览。完整修复清单由返工卡 body「本轮修复清单」节承载
  //（单一信息源，2026-09-15 P0-3）——避免同一份 issues 在上下文里重复两遍。
  if (task.reworkOfTaskId && task.reviewStatus === 'pending') {
    // 2026-09-15 P0-1 修正：review/failed 的 targetTaskId 恒为 root（原卡），而 reworkOfTaskId 指向
    // 上一张返工卡 —— 必须沿 reworkOfTaskId 链回溯到 root 再匹配。旧实现第 2 张返工卡起永不命中，
    // 注入 "no review/failed evidence found"，P 盲修（ch_1_mu235xfz 不收敛的直接机制 L1）。
    let rootId = task.reworkOfTaskId;
    const seenIds = new Set<string>([rootId]);
    for (;;) {
      const up = state.tasks.get(rootId);
      if (!up?.reworkOfTaskId || seenIds.has(up.reworkOfTaskId)) break;
      rootId = up.reworkOfTaskId;
      seenIds.add(rootId);
    }
    const reviewFailed = [...state.events]
      .reverse()
      .find((e) => e.kind === 'review/failed' && e.payload['targetTaskId'] === rootId);
    parts.push('## Review guidance (rework task)');
    parts.push('- 上游任务: ' + task.reworkOfTaskId + (rootId !== task.reworkOfTaskId ? `（root: ${rootId}）` : ''));
    if (reviewFailed) {
      const evidence = reviewFailed.payload['evidence'] as { issues?: ReviewIssue[] } | undefined;
      const issues = evidence?.issues ?? [];
      const unresolved = issues.filter((i) => i.resolved !== true);
      parts.push(`- 上一轮评审 ${issues.length} 条 issue：未修复 ${unresolved.length} 条、已修复 ${issues.length - unresolved.length} 条。`);
      parts.push('- 完整修复清单（含定位、问题原文与建议改法）见任务体「本轮修复清单」节：逐条处理未修复项，只做定点修复，禁止无关联全文重写与任务编号重排。');
      // PR1 注入去重：未修复项明细不在此重复（完整清单已在 body「本轮修复清单」节，P0-3 单一信息源）
    } else {
      parts.push('- 事件流未找到 review/failed 记录；请先核对任务体「本轮修复清单」节，再完成返工。');
    }
  }
  return parts.join('\n\n');
}
