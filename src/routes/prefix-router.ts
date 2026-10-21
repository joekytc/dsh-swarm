import { KanbanService, buildChainTitle } from '../domain/kanban-service.js';
import { buildLearningBrief, resolveLearningChainId } from '../domain/memory.js';
import { resolveCapabilities, type CapabilityGateResult, type CapabilityProbe } from '../domain/capability.js';
import { createCapabilityProbe } from '../services/capability-probe.js';
import { resolveVerificationBaseline } from '../services/kanban-provider.js';
import { validateVerificationDeclaration, type VerificationDeclarationV1 } from '../domain/verification.js';
import type { PlanningChecklist } from '../domain/planning-checklist.js';
import type { PrefixRoutes } from '../config.js';

/** 防线D：/openspec: 建链后同步等待首张任务卡的最长时长与轮询间隔（fail-open：超时返回 pending，
 *  由链级看门狗接管）。可变对象供测试注入短值（vitest 文件级隔离）。 */
export const OPENSPEC_FIRST_CARD = { timeoutMs: 120_000, pollIntervalMs: 1_000 };

export interface PrefixRouteResult {
  kind: 'plan' | 'openspec' | 'learning' | 'send' | 'none';
  chainId?: string;
  specCardId?: string;
  rest: string;
  brief?: string;
  guidance?: string;
  error?: string;
  /** /openspec: 建链结果；false=被护栏拦截（reason 说明原因），未建任何链/卡。 */
  approved?: boolean;
  reason?: string;
  /** 防线D：建链后同步等待的首卡结果。{taskId,status}=V 已建卡；{pending:true}=等待超时（fail-open，看门狗接管）。 */
  firstCard?: { taskId: string; status: string } | { pending: true };
  /** 建链 preflight 结果（快照 + 可供 GUI/IM 渲染的动作）。 */
  capability?: CapabilityGateResult;
}

export function parsePrefix(message: string, cfg: PrefixRoutes): PrefixRouteResult {
  const trimmed = message.trim();
  if (trimmed.startsWith(cfg.plan)) return { kind: 'plan', rest: trimmed.slice(cfg.plan.length).trim() };
  if (trimmed.startsWith(cfg.openspec)) return { kind: 'openspec', rest: trimmed.slice(cfg.openspec.length).trim() };
  if (trimmed.startsWith(cfg.learning)) return { kind: 'learning', rest: trimmed.slice(cfg.learning.length).trim() };
  if (trimmed.startsWith(cfg.send)) return { kind: 'send', rest: trimmed.slice(cfg.send.length).trim() };
  return { kind: 'none', rest: trimmed };
}

/** v2：/plan: 零副作用——不建链/规格卡/任务卡，仅返回路由结果（workspaceDir/sessionId 由 main-session-tools 捕获）。 */
export async function handlePlanRoute(
  message: string,
  _service: KanbanService,
  cfg: PrefixRoutes,
  _ownerSessionId: string,
): Promise<PrefixRouteResult> {
  return parsePrefix(message, cfg);
}

export interface OpenspecPlanningInput {
  workspaceDir: string | null;
  checklist: PlanningChecklist;
  checklistRef: string; // KB page path 或临时目录路径（checklist 完整资料落点）
  /** /plan: rest 原始需求描述；null=无 /plan: 捕获（回退 checklist.problem 首句/未命名需求）。 */
  requirementName?: string | null;
}

/** 建链 preflight 依赖（可注入，测试不真探测）：缺省用真实探测，OCR 安装包未配置则不提供安装。 */
export interface OpenspecRouteDeps {
  probe?: CapabilityProbe;
  requiredPresets?: string[];
  requiredMcp?: string[];
  ocrPackage?: { packageName: string; version: string } | null;
  /** 验证声明基线解析（只读 git）；缺省用 kanban-provider 的实现，测试可注入。 */
  resolveBaseline?: (repoDir: string, ref: string | null) => Promise<{ ref: string; sha: string } | null>;
}

/** 新链验证声明闸：缺失/非法 → 拒绝建链（文案指回需求澄清）；基线解析失败仅 command 拒绝。 */
async function resolveVerification(
  planning: OpenspecPlanningInput,
  cfg: PrefixRoutes,
  resolveBaseline: NonNullable<OpenspecRouteDeps['resolveBaseline']>,
): Promise<{ ok: true; value: VerificationDeclarationV1 } | { ok: false; reason: string; guidance: string }> {
  const declared = planning.checklist.verification;
  if (!declared) {
    return {
      ok: false, reason: 'verification-missing',
      guidance: [
        '## 建链被拦截：缺少验证声明（verification-missing）',
        '新链必须在需求澄清清单中声明验证方式（command 或 manual），人工批准后才可建链。',
        `处理步骤：回到需求澄清，补 verification 段后重发 ${cfg.plan} <需求描述>，再发 ${cfg.openspec} 确认。`,
        '禁止：跳过声明直接建链；禁止插件自行探测语言/runner 猜测验证命令。',
      ].join('\n'),
    };
  }
  const checked = validateVerificationDeclaration(declared);
  if (!checked.ok) {
    return {
      ok: false, reason: 'verification-invalid',
      guidance: [
        '## 建链被拦截：验证声明非法（verification-invalid）',
        ...checked.errors.map((error) => '- ' + error),
        `处理步骤：修正需求澄清清单的 verification 段后重发 ${cfg.openspec} 确认。`,
      ].join('\n'),
    };
  }
  const value = checked.value;
  if (value.mode === 'command' || value.baselineSha === undefined) {
    const repoDir = planning.checklist.manifest.repo.localPath || planning.workspaceDir || '';
    const baseline = await resolveBaseline(repoDir, planning.checklist.targetBranch ?? null);
    if (baseline) return { ok: true, value: { ...value, baselineRef: baseline.ref, baselineSha: baseline.sha } };
    if (value.mode === 'command') {
      const branch = planning.checklist.targetBranch ?? '(未声明)';
      return {
        ok: false, reason: 'baseline-unresolved',
        guidance: [
          '## 建链被拦截：无法解析验证基线（baseline-unresolved）',
          `目标分支：${branch}；仓库：${repoDir || '(未知)'}`,
          'command 声明的 source 必须能在基线提交中核对，因此基线不可解析时拒绝建链。',
          '处理步骤：确认目标分支已推送到远端或本地存在，或改用 manual 声明后重试。',
        ].join('\n'),
      };
    }
  }
  return { ok: true, value };
}

function capabilityGuidance(
  capability: CapabilityGateResult,
  required: { presets: string[]; mcp: string[] },
  cfg: PrefixRoutes,
): string {
  const lines = ['## 建链被拦截：能力缺失（capability-required）'];
  if (capability.snapshot.openspec.state === 'blocked') {
    lines.push('- OpenSpec：工作区不可用，先发送 ' + cfg.plan + ' <需求描述> 捕获工作区');
  }
  if (capability.snapshot.presets.state === 'blocked') {
    lines.push('- 必需 preset 缺失：' + required.presets.join(', ') + '（检查插件启动期 preset 安装/注册）');
  }
  const missingMcp = required.mcp.filter((name) => !capability.snapshot.mcp[name as 'tapd' | 'semble' | 'codegraph']);
  if (missingMcp.length > 0) lines.push('- 必需 MCP 未注册：' + missingMcp.join(', ') + '（插件不代装，请先在宿主配置）');
  lines.push('可选动作：安装 / 仅本地继续 / 取消。');
  return lines.join('\n');
}

/** v2：/openspec: 建链——从清单机械映射规格卡六段 → 挂 file-prefetch(仓库 localPath)+kb(清单页) → 批准 → executing。 */
export async function handleOpenspecRoute(
  message: string,
  service: KanbanService,
  cfg: PrefixRoutes,
  planning: OpenspecPlanningInput,
  ownerSessionId: string,
  deps: OpenspecRouteDeps = {},
): Promise<PrefixRouteResult> {
  const parsed = parsePrefix(message, cfg);
  if (parsed.kind !== 'openspec') return parsed;
  // 护栏前移（fail-fast）：无 workspaceDir 的链会让 V 在 getVAgent 抛 workspace-unknown
  // 且被 dispatcher 静默吞掉（链上零任务 → 无任何后续事件重试）→ 空壳链死锁。
  // 典型成因：主 agent 进程重启后 planningBySession 重建，仅重存清单未重走 /plan:，
  // workspaceDir 为 null。此处禁止建链建卡，引导用户先 /plan: 重新捕获工作区。
  if (!planning.workspaceDir || !planning.workspaceDir.trim()) {
    return {
      kind: 'openspec', approved: false, reason: 'workspace-unknown', rest: parsed.rest,
      guidance: [
        '## 建链被拦截：workspaceDir 缺失（workspace-unknown）',
        '当前规划上下文没有目标仓库工作区（多为主 agent 重启后清单内存重建所致）。',
        '处理步骤（严格顺序）：',
        '1. 重新发送 ' + cfg.plan + ' <需求描述> 让主 agent 捕获工作区（必要时按提示注册工作区）；',
        '2. 清单仍在时重发 ' + cfg.openspec + ' 确认即可建链；清单丢失则重新澄清后再确认。',
        '禁止：在无工作区时建链建卡；猜测工作区路径。',
      ].join('\n'),
    };
  }
  const probe = deps.probe ?? createCapabilityProbe({ requiredPresets: deps.requiredPresets, requiredMcp: deps.requiredMcp });
  const probed = await probe.probe(planning.checklist.manifest.repo.localPath || planning.workspaceDir, { workspaceDir: planning.workspaceDir });
  const capability = resolveCapabilities({
    ...probed,
    workspaceDir: planning.workspaceDir,
    requiredPresets: deps.requiredPresets ?? probed.requiredPresets,
    requiredMcp: deps.requiredMcp ?? probed.requiredMcp,
    ocrPackage: deps.ocrPackage ?? probed.ocrPackage ?? null,
  });
  if (capability.blocked) {
    return {
      kind: 'openspec', approved: false, reason: 'capability-required', rest: parsed.rest, capability,
      guidance: capabilityGuidance(capability, {
        presets: deps.requiredPresets ?? probed.requiredPresets,
        mcp: deps.requiredMcp ?? probed.requiredMcp,
      }, cfg),
    };
  }
  // 验证声明：新链批准前必须已声明（旧清单缺失 → 拒绝建链，指回需求澄清）；基线只读解析在此完成
  const verification = await resolveVerification(planning, cfg, deps.resolveBaseline ?? resolveVerificationBaseline);
  if (!verification.ok) {
    return { kind: 'openspec', approved: false, reason: verification.reason, rest: parsed.rest, guidance: verification.guidance, capability };
  }
  const chain = await service.createChain({
    title: buildChainTitle(planning.checklist.requirementName ?? planning.requirementName ?? null, parsed.rest, planning.checklist.spec.problem),
    ownerSessionId, workspaceDir: planning.workspaceDir,
    checklistContractVersion: 1, // 0.5.2：所有新 /openspec 链启用 checklist contract v1
    capabilities: capability.snapshot,
  }, 'human');
  // targetBranch：清单声明（P 产出/human 确认）→ 规格卡字段；缺省 null（闸门回落 body 文本）
  const card = await service.createSpecCard(chain.id, planning.checklist.spec, 'human', planning.checklist.targetBranch ?? null, verification.value);
  await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(仓库事实)', kind: 'file-prefetch', ref: planning.checklist.manifest.repo.localPath }, 'v');
  await service.addSpecCardAttachment(card.id, { name: '需求澄清清单(完整资料)', kind: 'kb', ref: planning.checklistRef }, 'v');
  await service.approveSpecCard(card.id, 'human');
  const firstCard = await waitFirstCard(service, chain.id);
  return { kind: 'openspec', chainId: chain.id, specCardId: card.id, rest: parsed.rest, firstCard, capability };
}

/** 防线D：轮询看板等首张任务卡（任意 assignee/mode，V 首轮建 p 卡）。成功即返；
 *  超时 fail-open 返回 {pending:true}——不挂死工具调用，失败面由链级看门狗兜底。 */
async function waitFirstCard(
  service: KanbanService,
  chainId: string,
): Promise<PrefixRouteResult['firstCard']> {
  const deadline = Date.now() + OPENSPEC_FIRST_CARD.timeoutMs;
  for (;;) {
    const state = await service.snapshot();
    const t = [...state.tasks.values()].filter((x) => x.chainId === chainId).at(-1);
    if (t) return { taskId: t.id, status: t.status };
    if (Date.now() >= deadline) return { pending: true };
    await new Promise((r) => setTimeout(r, Math.min(OPENSPEC_FIRST_CARD.pollIntervalMs, Math.max(1, deadline - Date.now()))));
  }
}

/** /learning 零副作用引导文案：命令串从 config 派生，歧义/未找到时注入主 agent。
 *  五类准入判据（0.3.1）：A 犯错教训 / B 可复用模式 / C 环境陷阱 / D 协作契约 / E 效率模式，
 *  全不满足 → 「无新经验」；样式/文案/字段名等一次性平凡变更明确排除。 */
export function buildLearningGuidance(routes: PrefixRoutes): string {
  return [
    '## 经验蒸馏指令（' + routes.learning + '）',
    '消化上方「链上下文 + 机械信号证据包」，逐条对照以下准入判据，只沉淀满足其一的经验；全部不满足 → 明确回复「无新经验」，禁止硬凑。',
    'A【犯错教训】链上 阻塞/返工/评审失败/审计警告 累计 ≥2 次（见信号统计）：lesson 写根因 + 下次如何避免，并引用证据包中的具体信号（哪张卡/哪个环节）。tags 加 mistake。',
    'B【可复用模式】同类动作/流程/逻辑重复出现 ≥2 次：lesson 列出重复出现的具体步骤或行为模式，达到照着做就能复现的可复制程度。tags 加 reusable。',
    'C【环境陷阱】环境/工具的客观事实坑（配置语法/依赖版本/构建链路/生效条件）踩 1 次即可沉淀：lesson 写触发条件 + 正确做法，evidence 附报错原文/diff/命令输出等机械痕迹。tags 加 env-trap。',
    'D【协作契约】用户反复确认的流程偏好与验收口径（≥2 次明确表达或被执行）：lesson 写成可执行规则（何时、做什么、算完成）。tags 加 collab-contract。',
    'E【效率模式】实测省轮次/省时间的动作序列：必须给量化依据（省几轮/避免几次返工/少多少排查），无量化不沉淀。tags 加 efficiency。',
    '排除：样式/文案/字段名等一次性平凡变更不构成经验（除非引发 A 类信号）；只出现 1 次且无失败信号、又不满足 C/E 类证据要求的观察不沉淀。',
    '每条 LearningEntry：title 一句话≤80 字符；evidence 必须填本链 chain id；tags 按上述类别标记。调 planning_learning_save 入库。',
    'scope=chain 存需求级 projects/<repoSlug>/<chainId>/learnings/；仓库通用经验用 scope=project（projects/<repoSlug>/learnings/，repoSlug 由链 workspaceDir 派生）。',
  ].join('\n');
}

/** v2：/learning 零副作用——不建链建卡，仅机械提取证据包供主 agent 蒸馏。歧义返回候选列表，链不存在返回错误文本（不 throw）。 */
export async function handleLearningRoute(
  message: string,
  service: KanbanService,
  cfg: PrefixRoutes,
  _ownerSessionId: string,
): Promise<PrefixRouteResult> {
  const parsed = parsePrefix(message, cfg);
  if (parsed.kind !== 'learning') return parsed;
  const state = await service.snapshot();
  const resolved = resolveLearningChainId(state, parsed.rest);
  if (resolved === null) {
    return { kind: 'learning', rest: parsed.rest, error: 'chain-not-found', guidance: `未找到可蒸馏经验的链。可用 ${cfg.learning} <chainId> 指定，或先经 ${cfg.plan}${cfg.openspec} 建立链路。` };
  }
  if ('candidates' in resolved) {
    const list = resolved.candidates.map((c) => `- ${c.chainId} ${c.title}`).join('\n');
    return { kind: 'learning', rest: parsed.rest, error: 'chain-ambiguous', guidance: `匹配到多条链，请用 ${cfg.learning} <chainId> 精确指定：\n${list}` };
  }
  const brief = buildLearningBrief(state, resolved.chainId);
  return { kind: 'learning', chainId: resolved.chainId, rest: parsed.rest, brief, guidance: buildLearningGuidance(cfg) };
}
