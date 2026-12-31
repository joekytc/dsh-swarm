import { tddPlanSha256, validateTddPlan, type TddPlanV1 } from '../domain/tdd-plan.js';
import { randomUUID } from 'node:crypto';
import { canonicalDigest, type ApprovalReceipt, type ArtifactRef, type ContractArtifactStore, type PlanningPolicyReceipt, type PolicyBody, type Versioned } from '../domain/execution-contract.js';
import { approvedRepoBindings, branchSemanticsOf, validatePolicy } from '../domain/contract-policy.js';
import { canonicalChecklistSnapshot, collectPlanningSourceRefs, resolveChecklistDeliveryBranch, validatePlanningChecklist, validatePolicyCandidateForChecklist, type PlanningChecklist } from '../domain/planning-checklist.js';
import { buildRepoSlug } from '../domain/memory.js';
import { validateCapabilitySnapshot, type CapabilityAction, type CapabilitySnapshot } from '../domain/capability.js';
import { readRunnerScanArtifact, type CustomScriptFact, type RunnerScan, type RunnerScanArtifactRecord, type TddPlanPreflightResult } from './tdd-plan-preflight.js';
import type { RuntimeUserMessageProof } from './runtime-user-input.js';
export type TddPlanConfirmationContext =
  | { kind: 'checklist'; sessionId: string; repoDir: string; evidence: string[] }
  | { kind: 'spec-card'; chainId: string; specCardId: string; revision: number };
export type TddPlanConfirmationRequest = { plan: TddPlanV1; context: TddPlanConfirmationContext };
export type TddPlanConfirmationResult =
  | { ok: true; planSha256: string; context: TddPlanConfirmationContext }
  | { ok: false; reason: 'custom'; userFeedback: string }
  | { ok: false; reason: 'service-unavailable' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' };
/** Optional capability seam mirrors dsh-user-questions' agent-scoped request and cancellation contract. */
export type UserQuestionsLike = {
  ask(req: { agent?: unknown; signal?: AbortSignal; questions: Array<{ id: string; header: string; question: string; detail?: string; intent?: { kind: 'approval'; approve: string; reject: string }; options?: Array<{ label: string; description?: string }> }> }):
    Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>;
};

export interface PlanningPolicyDeltaEntry {
  kind: 'added' | 'removed' | 'changed';
  section: string;
  item: string;
  before?: string;
  after?: string;
}

export type PlanningChecklistSupplementEntry = PlanningPolicyDeltaEntry;

export interface PlanningPolicyBaseline {
  /** Set only after planning_checklist_save readback and v2 receipt/checklist verification. */
  verified: true;
  checklistRef: string;
  checklist: PlanningChecklist;
  executionContract: { version: 2; policy: Versioned<PolicyBody>; approvalRef: string };
  receiptId: string;
  runnerScanRef?: ArtifactRef;
  runnerScanSourceRefs?: string[];
}

/** A v1 policy receipt is trusted for PolicyBody only; it has no checklist snapshot to reuse as an approved baseline. */
export interface PlanningPolicyLegacyBaseline {
  verified: true;
  executionContract: { version: 2; policy: Versioned<PolicyBody>; approvalRef: string };
  receiptId: string;
  sourceRefs: string[];
  runnerScan?: { ref: ArtifactRef; targetBranch: string | null; baselineSha: string | null; sourceRefs: string[] };
}

export interface PendingPlanningPolicyApproval {
  sessionId: string;
  requestDigest: string;
  candidateDigest: string;
  confirmationPhrase: string;
  displayText: string;
  callSeq: number;
  expiresAt: number;
  basePolicyDigest?: string;
  deltaDigest?: string;
  checklistDigest?: string;
  checklistDeltaDigest?: string;
}

/** In-memory, session-scoped continuation. Expiry fails closed and session teardown clears it. */
export class PlanningPolicyApprovalContinuationStore {
  private readonly pending = new Map<string, PendingPlanningPolicyApproval>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  constructor(ttlMs = 30 * 60_000, maxEntries = 100) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  put(record: PendingPlanningPolicyApproval): void {
    if (!record.sessionId || !Number.isSafeInteger(record.callSeq) || !Number.isFinite(record.expiresAt)) return;
    if (this.pending.size >= this.maxEntries && !this.pending.has(record.sessionId)) {
      this.pending.delete(this.pending.keys().next().value!);
    }
    this.pending.set(record.sessionId, structuredClone(record));
  }

  get(sessionId: string, now = Date.now()): PendingPlanningPolicyApproval | null {
    const record = this.pending.get(sessionId);
    if (!record) return null;
    if (record.expiresAt <= now || record.expiresAt > now + this.ttlMs) {
      this.pending.delete(sessionId);
      return null;
    }
    return structuredClone(record);
  }

  take(sessionId: string, now = Date.now()): PendingPlanningPolicyApproval | null {
    const record = this.get(sessionId, now);
    if (record) this.pending.delete(sessionId);
    return record;
  }

  delete(sessionId: string): void { this.pending.delete(sessionId); }
  clear(): void { this.pending.clear(); }
}

export interface PlanningPolicyApprovalRequest {
  userQuestions?: UserQuestionsLike;
  artifactStore?: ContractArtifactStore;
  /** Untrusted P/user proposal. It is validated and shown verbatim before any receipt is made. */
  policyCandidate: unknown;
  context: { sessionId: string; repoDir: string };
  /** Constructed by the server from the saved checklist; never supplied inside the candidate. */
  sourceRefs: readonly string[];
  /** Optional read-back-verified RunnerScan artifact; its ref is included in the stored approval bundle. */
  runnerScanRef?: ArtifactRef;
  /** Full server-generated impact snapshot; approval fails closed if absent, incomplete, or non-JSON. */
  impact?: unknown;
  /** Trusted saved baseline and deterministic policy delta, loaded by the server from restoreRef. */
  baseline?: PlanningPolicyBaseline;
  legacyBaseline?: PlanningPolicyLegacyBaseline;
  delta?: readonly PlanningPolicyDeltaEntry[];
  candidateChecklist?: PlanningChecklist;
  checklistDelta?: readonly PlanningChecklistSupplementEntry[];
  legacyChecklistRebind?: boolean;
  /** Exact raw user message proof bound to a subsequent tool call; never model-authored approval metadata. */
  continuation?: { proof: RuntimeUserMessageProof; pendingCallSeq: number; confirmationPhrase: string; candidateDigest: string; checklistDigest?: string; checklistDeltaDigest?: string };
  execution?: { agent?: unknown; signal?: AbortSignal; callId?: string };
}

export type PlanningPolicyApprovalResult =
  | { ok: true; policy: Versioned<PolicyBody>; receipt: PlanningPolicyReceipt; approvalRef: string }
  | { ok: false; reason: 'custom'; userFeedback: string }
  | { ok: false; reason: 'pending'; continuation: { candidateDigest: string; confirmationPhrase: string; displayText: string; checklistDigest?: string; checklistDeltaDigest?: string } }
  | { ok: false; reason: 'invalid-candidate'; diagnostic: { paths: string[]; nextAction: string } }
  | { ok: false; reason: 'invalid-impact'; diagnostic: { paths: string[]; nextAction: string } }
  | { ok: false; reason: 'service-unavailable' | 'artifact-store-unavailable' | 'caller-unresolved' | 'declined' | 'timeout' | 'cancelled' | 'invalid-answer' | 'store-failed' | 'invalid-continuation' };

const exactPlainObject = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const ownKeys = Reflect.ownKeys(value);
  return ownKeys.every(key => typeof key === 'string') && ownKeys.length === keys.length && keys.every(key => Object.hasOwn(value, key));
};

function approvalArtifactRef(raw: unknown): ArtifactRef | null {
  if (!exactPlainObject(raw, ['path', 'sha256', 'mediaType', 'complete'])) return null;
  const ref = raw as unknown as ArtifactRef;
  return typeof ref.path === 'string' && ref.path.length > 0 && /^[a-f0-9]{64}$/.test(ref.sha256)
    && typeof ref.mediaType === 'string' && ref.mediaType.length > 0 && typeof ref.complete === 'boolean'
    ? ref : null;
}

function parseApprovalRef(raw: unknown): ArtifactRef | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const ref = approvalArtifactRef(parsed);
    return ref && JSON.stringify(ref) === raw ? ref : null;
  } catch { return null; }
}

const PLANNING_IMPACT_KEYS = ['tddPlan', 'tddPreflight', 'runnerScanArtifact', 'capabilities', 'capabilityActions', 'targetBranch'] as const;
const MAX_POLICY_DELTA_CHAIN_DEPTH = 256;
type PlanningApprovalImpact = {
  tddPlan: TddPlanV1 | null;
  tddPreflight: TddPlanPreflightResult | null;
  runnerScanArtifact: { ref: ArtifactRef; record: RunnerScanArtifactRecord } | null;
  capabilities: CapabilitySnapshot;
  capabilityActions: CapabilityAction[];
  targetBranch: string | null;
};
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}
function isBaseline(value: unknown): boolean {
  return value === null || (isPlainRecord(value) && typeof value.ref === 'string' && typeof value.sha === 'string');
}
function isRunnerScan(value: unknown): value is RunnerScan {
  if (!isPlainRecord(value) || typeof value.complete !== 'boolean' || !Array.isArray(value.outcomes) || !Array.isArray(value.errors)) return false;
  return value.outcomes.every(item => isPlainRecord(item) && typeof item.path === 'string'
    && ['observed', 'absent', 'unreadable', 'unexamined'].includes(String(item.status)))
    && value.errors.every(item => isPlainRecord(item) && ['enumerate', 'read'].includes(String(item.operation))
      && typeof item.path === 'string' && typeof item.code === 'string');
}
function isCustomScriptFacts(value: unknown): value is CustomScriptFact[] {
  return Array.isArray(value) && value.every(item => isPlainRecord(item) && typeof item.source === 'string'
    && typeof item.command === 'string' && isStringArray(item.localTargets));
}
function isRecommendation(value: unknown): boolean {
  return isPlainRecord(value) && typeof value.runner === 'string' && isStringArray(value.command)
    && typeof value.source === 'string' && isStringArray(value.testPattern) && isStringArray(value.evidence);
}
function isPreflightImpact(value: unknown): value is TddPlanPreflightResult | null {
  if (value === null) return true;
  if (!isPlainRecord(value)) return false;
  if (value.ok === false) return typeof value.code === 'string' && typeof value.reason === 'string'
    && (value.baseline === undefined || isBaseline(value.baseline))
    && (value.evidence === undefined || isStringArray(value.evidence))
    && (value.scan === undefined || isRunnerScan(value.scan))
    && (value.customScriptFacts === undefined || isCustomScriptFacts(value.customScriptFacts))
    && (value.recommendation === undefined || value.recommendation === null || isRecommendation(value.recommendation));
  if (value.ok !== true || !isBaseline(value.baseline) || !isPlainRecord(value.source) || value.source.ok !== true
    || !(value.source.path === null || typeof value.source.path === 'string')
    || !(value.source.anchor === null || typeof value.source.anchor === 'string')) return false;
  if (value.scope === null) return true;
  if (!isPlainRecord(value.scope)) return false;
  return (value.scope.kind === 'explicit-files' && isStringArray(value.scope.files))
    || (value.scope.kind === 'explicit-patterns' && isStringArray(value.scope.patterns))
    || (value.scope.kind === 'runner-default' && isStringArray(value.scope.patterns));
}
function isRunnerScanImpact(value: unknown): value is PlanningApprovalImpact['runnerScanArtifact'] {
  if (value === null) return true;
  if (!isPlainRecord(value) || approvalArtifactRef(value.ref) === null || !isPlainRecord(value.record)) return false;
  const record = value.record;
  return record.version === 1 && record.kind === 'tdd-runner-scan' && isPlainRecord(record.context)
    && typeof record.context.repoDir === 'string'
    && (record.context.targetBranch === null || typeof record.context.targetBranch === 'string')
    && isBaseline(record.context.baseline) && isRunnerScan(record.scan) && isStringArray(record.evidence)
    && isCustomScriptFacts(record.customScriptFacts) && isStringArray(record.sourceRefs)
    && (record.recommendation === null || isRecommendation(record.recommendation));
}
function isCapabilityAction(value: unknown): value is CapabilityAction {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false;
  if (value.kind === 'install') return (value.target === 'openspec' || value.target === 'ocr')
    && typeof value.packageName === 'string' && typeof value.version === 'string' && value.scope === 'project';
  if (value.kind === 'scaffold') return value.target === 'openspec' && typeof value.changeRoot === 'string';
  if (value.kind === 'configure') return value.target === 'mcp' && isStringArray(value.servers);
  if (value.kind === 'continue-local') return value.target === 'openspec';
  return value.kind === 'cancel';
}
function parsePlanningImpact(raw: unknown): PlanningApprovalImpact | null {
  if (!exactPlainObject(raw, PLANNING_IMPACT_KEYS)) return null;
  const value = raw as Record<string, unknown>;
  if (value.tddPlan !== null && !validateTddPlan(value.tddPlan).ok) return null;
  if (!isPreflightImpact(value.tddPreflight) || !isRunnerScanImpact(value.runnerScanArtifact)
    || validateCapabilitySnapshot(value.capabilities).length > 0
    || !Array.isArray(value.capabilityActions) || !value.capabilityActions.every(isCapabilityAction)
    || !(value.targetBranch === null || typeof value.targetBranch === 'string')) return null;
  return structuredClone(value) as unknown as PlanningApprovalImpact;
}
function markdownLiteral(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]/g, ' ↵ ')
    .replace(/[!-~]/g, char => /^[A-Za-z0-9]$/.test(char) ? char : `\\${char}`);
}
const quoted = markdownLiteral;
function approvalList<T>(values: readonly T[], render: (value: T) => string, empty: string): string[] {
  return values.length ? values.map(value => `- ${render(value)}`) : [`- ${empty}`];
}
function stateText(state: CapabilitySnapshot['openspec']['state']): string {
  return state === 'available' ? '可用' : state === 'degraded' ? '有缺口' : '阻断';
}
function displayBaseline(baseline: { ref: string; sha: string } | null | undefined): string {
  return baseline ? `${quoted(baseline.sha)}（${quoted(baseline.ref)}）` : '未解析';
}
function formatTddPlan(plan: TddPlanV1 | null): string[] {
  if (!plan) return ['- 清单未单独指定测试工具和计划。'];
  if (plan.mode === 'unavailable') return [
    `- 自动化测试暂不可用：${quoted(plan.unavailable?.reason ?? '未说明原因')}。`,
    ...approvalList(plan.unavailable?.evidence ?? [], quoted, '未提供相关证据'),
  ];
  if (plan.docsOnly) return ['- 只核对文档，不运行自动化测试。'];
  if (plan.existingRunner) return [
    `- 测试工具：${quoted(plan.existingRunner.runner)}。`,
    `- 验证命令：${quoted(plan.existingRunner.command.join(' '))}`,
    `- 测试范围：${plan.existingRunner.testPattern.map(quoted).join('、')}`,
    `- 配置依据：${quoted(plan.existingRunner.source)}`,
    ...approvalList(plan.existingRunner.evidence, quoted, '未提供配置证据'),
  ];
  if (plan.plan) return [
    `- 验证方式：需先配置测试工具 ${quoted(plan.plan.runner)}。`,
    `- 配置依据：${quoted(plan.plan.source)}`,
    `- 安装依赖的命令（本次不会执行）：${quoted(plan.plan.installCommand.join(' '))}`,
    `- 测试命令：${quoted(plan.plan.command.join(' '))}`,
    `- 测试范围：${plan.plan.testFiles.map(quoted).join('、')}`,
    `- 计划写入测试配置：${plan.plan.writeFiles.map(file => quoted(file.path)).join('、') || '未列出'}`,
    `- 新增业务文件：${plan.plan.implementationFiles?.map(quoted).join('、') || '未列出'}`,
  ];
  return ['- 测试计划没有可显示的执行方式；请修订后再审批。'];
}
function formatRunnerConstraint(value: string): string {
  if (value === 'tddPlan.docsOnly=true') return '只核对文档，不运行自动化测试。';
  const match = /^runner=([^;]+); source=([^;]+); command=(\[[\s\S]*\])$/.exec(value);
  if (match) {
    try {
      const command: unknown = JSON.parse(match[3]!);
      if (isStringArray(command)) return `测试工具：${quoted(match[1]!)}；配置依据：${quoted(match[2]!)}；执行命令：${quoted(command.join(' '))}`;
    } catch { /* show unrecognized constraints as literal text below */ }
  }
  return `其他运行要求（原文）：${quoted(value)}`;
}
function formatClassifiedRunnerConstraint(value: string, kind: 'project-recommendation' | 'user-requirement' | undefined): string {
  const label = kind === 'project-recommendation' ? '拟分类：项目推荐；' : kind === 'user-requirement' ? '拟分类：用户要求；' : '';
  return label + formatRunnerConstraint(value);
}
function formatVerificationScope(scope: PolicyBody['verificationRequirements'][number]['scope']): string {
  if (!scope) return '';
  const target = scope.kind === 'files' ? scope.files.map(quoted).join('、')
    : scope.kind === 'go-packages' ? scope.packages.map(quoted).join('、')
      : `全仓门禁，对应用户要求第 ${scope.constraintIndex + 1} 项`;
  return `；第 ${scope.repoIndex + 1} 仓；工作目录 ${quoted(scope.cwd)}；实际验证目标 ${target}`;
}
function formatEnvironmentEffect(value: string): string {
  if (value.startsWith('writeFile:')) return `计划写入文件：${quoted(value.slice('writeFile:'.length))}`;
  if (value.startsWith('installCommand:')) {
    try {
      const command: unknown = JSON.parse(value.slice('installCommand:'.length));
      if (isStringArray(command)) return `后续安装依赖的命令（本次不会执行）：${quoted(command.join(' '))}`;
    } catch { /* show unrecognized effects as literal text below */ }
  }
  return `其他环境变化（原文）：${quoted(value)}`;
}
function preflightReason(code: string): string {
  const meanings: Record<string, string> = {
    'tdd-baseline-unresolved': '无法确认当前代码基线',
    'tdd-source-unverified': '无法核验测试工具的配置来源',
    'tdd-runner-already-available': '仓库已有测试工具，无需再安装',
    'tdd-plan-invalid': '测试计划与仓库证据不一致',
    'tdd-runner-undetermined': '尚未找到安全可用的测试工具',
    'tdd-test-pattern-ambiguous': '测试范围不明确',
    'tdd-scan-incomplete': '仓库扫描未完成',
  };
  return meanings[code] ?? '环境检查未能完成';
}
function formatScan(scan: RunnerScan): string[] {
  const statusText: Record<string, string> = { observed: '已发现', absent: '未发现', unreadable: '无法读取', unexamined: '未检查' };
  return [
    ...approvalList(scan.outcomes, item => `${quoted(item.path)}：${statusText[item.status] ?? '状态未知'}`, '没有扫描路径记录'),
    ...approvalList(scan.errors, item => `${quoted(item.path)}：${item.operation === 'read' ? '读取' : '枚举'}失败（${quoted(item.code)}）`, '扫描未记录读取错误'),
  ];
}
function formatScriptFacts(facts: readonly CustomScriptFact[]): string[] {
  return facts.map(fact => `- 已发现测试脚本：${quoted(fact.source)}；命令 ${quoted(fact.command)}；涉及 ${fact.localTargets.map(quoted).join('、') || '未列出文件'}`);
}
function formatRecommendation(value: { runner: string; command: string[]; source: string; testPattern: string[]; evidence: string[] }): string {
  return `- 可采用的测试工具：${quoted(value.runner)}；依据 ${quoted(value.source)}；命令 ${quoted(value.command.join(' '))}；范围 ${value.testPattern.map(quoted).join('、')}`;
}
function formatPreflight(value: TddPlanPreflightResult | null): string[] {
  if (!value) return ['- 环境复检：未提供结果，不能据此认定已通过。'];
  if (value.ok) {
    const scope = value.scope?.kind === 'explicit-files' ? value.scope.files
      : value.scope?.kind === 'explicit-patterns' || value.scope?.kind === 'runner-default' ? value.scope.patterns : [];
    return [
      '- 环境复检：通过。',
      `- 基线提交：${displayBaseline(value.baseline)}`,
      `- 测试范围：${scope.map(quoted).join('、') || '未判定'}`,
      `- 相关配置：${value.source.path ? quoted(value.source.path) : '未指定'}${value.source.anchor ? `（${quoted(value.source.anchor)}）` : ''}`,
    ];
  }
  return [
    `- 环境复检：未通过；${preflightReason(value.code)}。`,
    `- 具体原因：${quoted(value.reason)}`,
    ...(value.baseline !== undefined ? [`- 检查时的基线：${displayBaseline(value.baseline)}`] : []),
    ...approvalList(value.evidence ?? [], quoted, '未提供补充证据'),
    ...(value.scan ? [`- 环境扫描：${value.scan.complete ? '已完成' : '未完成'}。`, ...formatScan(value.scan)] : []),
    ...(value.recommendation ? [formatRecommendation(value.recommendation)] : []),
    ...(value.customScriptFacts ? formatScriptFacts(value.customScriptFacts) : []),
  ];
}
function formatRunnerScan(value: PlanningApprovalImpact['runnerScanArtifact']): string[] {
  if (!value) return ['- 自动化测试工具检查：未附加已保存的扫描报告。'];
  const record = value.record;
  return [
    `- 自动化测试工具检查：${record.scan.complete ? '扫描完整' : '扫描不完整'}；核验编号 ${quoted(value.ref.sha256)}。`,
    `- 扫描上下文：仓库 ${quoted(record.context.repoDir)}；分支 ${record.context.targetBranch ? quoted(record.context.targetBranch) : '未指定'}；基线 ${displayBaseline(record.context.baseline)}。`,
    ...formatScan(record.scan),
    `- 扫描证据：${record.evidence.map(quoted).join('、') || '未列出'}`,
    `- 来源依据：${record.sourceRefs.map(quoted).join('、') || '未列出'}`,
    ...(record.recommendation ? [formatRecommendation(record.recommendation)] : []),
    ...formatScriptFacts(record.customScriptFacts),
  ];
}
function capabilityName(name: string): string {
  return name === 'tapd' ? 'TAPD' : name === 'semble' ? 'Semble' : name === 'codegraph' ? 'CodeGraph' : name;
}
function formatCapabilities(snapshot: CapabilitySnapshot): string[] {
  const mcp = [
    ['tapd', 'TAPD'], ['semble', 'Semble'], ['codegraph', 'CodeGraph'],
  ] as const;
  return [
    `- 需求规范工具（OpenSpec）：${stateText(snapshot.openspec.state)}；目录${snapshot.openspec.layout ? '已配置' : '未配置'}；${snapshot.openspec.validator === 'cli' ? '命令行' : '本地'}校验${snapshot.openspec.version ? `（版本 ${quoted(snapshot.openspec.version)}）` : ''}。`,
    `- 可用技能：${snapshot.skills.installed.map(quoted).join('、') || '无'}（${stateText(snapshot.skills.state)}）。`,
    `- 已登记助手角色：${snapshot.presets.registered.map(quoted).join('、') || '无'}（${stateText(snapshot.presets.state)}）。`,
    `- 外部系统连接：${mcp.map(([key, label]) => `${label}${snapshot.mcp[key] ? ' 可用' : ' 未配置'}`).join('；')}。`,
    `- 文档识别能力（OCR）：${snapshot.ocr.available ? '可用' : '未安装'}（${snapshot.ocr.mode === 'managed' ? '托管模式' : '降级模式'}；${stateText(snapshot.ocr.state)}）。`,
  ];
}
function formatCapabilityActions(actions: readonly CapabilityAction[]): string[] {
  return approvalList(actions, action => {
    if (action.kind === 'install') return `后续需要安装 ${quoted(action.packageName)} ${quoted(action.version)}（项目级；本次审批不会安装）`;
    if (action.kind === 'scaffold') return `后续需要准备 OpenSpec 目录 ${quoted(action.changeRoot)}（本次审批不会创建）`;
    if (action.kind === 'configure') return `后续需要连接外部系统：${action.servers.map(server => quoted(capabilityName(server))).join('、')}（本次审批不会配置）`;
    if (action.kind === 'continue-local') return '后续可继续使用本地 OpenSpec 校验';
    return '能力探测建议取消当前流程';
  }, '没有待处理的能力配置动作');
}
type PolicyFieldValue = { section: string; item: string; value: string; digest: string };

function displayBranches(repo: PolicyBody['repo']) {
  const branches = branchSemanticsOf(repo);
  if (!branches) throw new Error('Missing delivery branch; correct the approved repository and retry.');
  return { base: branches.baseBranch, merge: branches.mergeTarget };
}

function policyFieldValues(policy: PolicyBody, supplement = false): PolicyFieldValue[] {
  const values: PolicyFieldValue[] = [];
  const add = (section: string, item: string, value: string, raw: unknown = value) => values.push({ section, item, value, digest: canonicalDigest(raw) });
  add('仓库与分支', '仓库路径', policy.repo.repoDir);
  add('仓库与分支', '版本控制数据目录', policy.repo.commonGitDir ?? '未单独指定', policy.repo.commonGitDir);
  add('仓库与分支', '基线提交', policy.repo.baselineSha ?? '未记录', policy.repo.baselineSha);
  add('仓库与分支', '目标分支', policy.repo.targetBranch);
  // Preserve the initial receipt's field list; only supplement comparisons need before/after values.
  if (supplement) {
    const branches = displayBranches(policy.repo);
    add('仓库与分支', '基线分支', branches.base);
    add('仓库与分支', '合入目标', branches.merge ?? '不合入', branches.merge);
  }
  (policy.additionalRepos ?? []).forEach((repo, index) => {
    const label = `第 ${index + 2} 仓`;
    const branches = supplement ? displayBranches(repo) : { base: repo.baseBranch, merge: repo.mergeTarget };
    add('仓库与分支', `${label} 仓库路径`, repo.repoDir);
    add('仓库与分支', `${label} 基线分支`, branches.base ?? '未指定', branches.base);
    add('仓库与分支', `${label} 基线提交`, repo.baselineSha ?? '未记录', repo.baselineSha);
    add('仓库与分支', `${label} 交付分支`, repo.targetBranch);
    add('仓库与分支', `${label} 合入目标`, branches.merge ?? '不合入', branches.merge);
  });
  policy.targets.forEach(target => add('业务目标', target.id, `${target.text}（${target.mandatory ? '必须' : '可选'}）`, target));
  policy.runnerConstraints.forEach((value, index) => add('测试要求', `第 ${index + 1} 项`, formatClassifiedRunnerConstraint(value, policy.runnerConstraintKinds?.[index]), policy.runnerConstraintKinds ? { value, kind: policy.runnerConstraintKinds[index] } : value));
  policy.dependencyGrants.forEach((grant, index) => add('依赖授权', `${index + 1}. ${grant.name}`,
    `${grant.requestedRange}；${grant.scope === 'project-dev' ? '项目开发依赖' : '项目运行依赖'}；安装目录 ${grant.installDir}`, grant));
  policy.environmentEffects.forEach((value, index) => add('环境变化', `第 ${index + 1} 项`, formatEnvironmentEffect(value), value));
  policy.verificationRequirements.forEach((item, index) => add('验证方式', `${index + 1}. ${item.targetId} / ${item.layer}`,
    `${item.method === 'automated' ? '自动验证' : item.method === 'docs-only' ? '只核对文档' : '按已批准缺口处理'}${item.gapId === null ? '' : `；对应缺口 ${item.gapId}`}${formatVerificationScope(item.scope)}`, item));
  policy.exactFiles.forEach((path, index) => add('必须精确选择的验证文件', `${index + 1}. ${path}`, path));
  policy.gaps.forEach(gap => add('已知缺口', gap.id,
    `目标 ${gap.targetIds.join('、')}；${gap.reason}；替代方式 ${gap.alternatives.join('、') || '未列出'}；剩余风险 ${gap.remainingRisk}；环境 ${gap.environment.join('、') || '未列出'}`, gap));
  add('远程推送', '是否推送', policy.featurePushRequired ? '需要推送' : '不推送');
  if (policy.strictRedAudit !== undefined) add('测试要求', '先确认测试失败再修复', policy.strictRedAudit ? '需要' : '不需要');
  return values;
}

export function diffPlanningPolicies(base: PolicyBody | undefined, candidate: PolicyBody): PlanningPolicyDeltaEntry[] {
  const keyOf = (field: PolicyFieldValue) => `${field.section}\0${field.item}`;
  const before = new Map((base ? policyFieldValues(base, true) : []).map(field => [keyOf(field), field]));
  const after = new Map(policyFieldValues(candidate, !!base).map(field => [keyOf(field), field]));
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: PlanningPolicyDeltaEntry[] = [];
  for (const key of keys) {
    const oldValue = before.get(key);
    const newValue = after.get(key);
    if (!oldValue && newValue) changes.push({ kind: 'added', section: newValue.section, item: newValue.item, after: newValue.value });
    else if (oldValue && !newValue) changes.push({ kind: 'removed', section: oldValue.section, item: oldValue.item, before: oldValue.value });
    else if (oldValue && newValue && oldValue.digest !== newValue.digest) {
      if (quoted(oldValue.value) === quoted(newValue.value)) throw new Error('[policy-delta-ambiguous] Policy changes cannot be displayed distinctly; nothing was approved.');
      changes.push({ kind: 'changed', section: newValue.section, item: newValue.item, before: oldValue.value, after: newValue.value });
    }
  }
  return changes;
}

interface ChecklistFieldValue { section: string; item: string; value: string; digest: string }
const CHECKLIST_FIELD_LABELS: Record<string, string> = {
  q: '问题', a: '补充内容', question: '调查问题', conclusion: '调查结论', excerpt: '证据摘录', evidence: '依据', path: '文件路径', lines: '涉及行',
  resolved: '是否已解决', answer: '处理结果', description: '内容', source: '来源', mitigation: '缓解方式',
  type: '来源类型', url: '链接', note: '说明', status: '状态', summary: '摘要', pages: '采集页面',
  blockedReason: '阻塞原因', degraded: '是否降级', target: '占位目标', replace: '替换计划',
  dirtyFiles: '已有改动文件', localPath: '仓库路径', files: '文件清单', pathStatus: '文件状态',
  problem: '要解决的问题', solution: '方案', testing: '验证思路', out_of_scope: '明确不做',
  impl_decisions: '实现决定', requirementName: '需求名称', targetBranch: '目标分支',
  hardMcpDependencies: '必须连接的系统', greenfield: '是否为新建仓库', capabilities: '能力快照',
  tddPlan: '测试计划', repo: '仓库', manifest: '文件与来源清单', clarifications: '需求补充',
  doubts: '待确认问题', risks: '风险', sources: '需求来源', prdCollection: '产品文档采集',
  placeholders: '待替换占位项', name: '名称', requestedRange: '版本范围', scope: '依赖类型', installDir: '安装位置',
};
function describeChecklistValue(value: unknown): string {
  if (value === null || value === undefined) return '未填写';
  if (typeof value === 'string') return value || '空内容';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.length ? value.map(describeChecklistValue).join('；') : '没有列出';
  if (isPlainRecord(value)) return Object.keys(value).sort().map(key => `${CHECKLIST_FIELD_LABELS[key] ?? key}：${describeChecklistValue(value[key])}`).join('；') || '没有列出';
  return '内容格式无法识别';
}
function checklistFieldValues(checklist: PlanningChecklist): ChecklistFieldValue[] {
  const values: ChecklistFieldValue[] = [];
  const add = (section: string, item: string, value: unknown) => values.push({ section, item, value: describeChecklistValue(value), digest: canonicalDigest(value) });
  if (checklist.requirementName) add('需求补充', '需求名称', checklist.requirementName);
  add('需求补充', '要解决的问题', checklist.spec.problem);
  add('需求补充', '方案', checklist.spec.solution);
  add('需求补充', '验证思路', checklist.spec.testing);
  add('需求补充', '明确不做', checklist.spec.out_of_scope);
  checklist.spec.user_stories.forEach((story, index) => add('业务目标', `目标 ${index + 1}`, story));
  checklist.spec.impl_decisions.forEach((decision, index) => add('需求补充', `实现决定 ${index + 1}`, decision));
  checklist.clarifications.forEach((clarification, index) => add('需求补充', `澄清 ${index + 1}：${clarification.q}`, {
    a: clarification.a, ...(clarification.evidence ? { evidence: clarification.evidence } : {}),
    ...(clarification.requirementConfirmation ? { requirementConfirmation: clarification.requirementConfirmation } : {}),
  }));
  checklist.doubts.forEach((doubt, index) => add('待确认问题', `问题 ${index + 1}：${doubt.q}`, doubt));
  (checklist.risks ?? []).forEach((risk, index) => add('风险', `风险 ${index + 1}`, risk));
  checklist.sources.forEach((source, index) => add('需求来源', `来源 ${index + 1}`, source));
  checklist.prdCollection.forEach((prd, index) => add('产品文档采集', `文档 ${index + 1}：${prd.url}`, prd));
  checklist.placeholders?.forEach((placeholder, index) => add('待替换占位项', `占位项 ${index + 1}：${placeholder.target}`, placeholder));
  checklist.manifest.files.forEach((file, index) => add('文件清单', `文件 ${index + 1}`, file));
  (checklist.manifest.findings ?? []).forEach((finding, index) => add('调查发现', `发现 ${index + 1}：${finding.question}`, finding));
  (checklist.manifest.repo.dirtyFiles ?? []).forEach((path, index) => add('文件清单', `已有改动 ${index + 1}`, path));
  (checklist.hardMcpDependencies ?? []).forEach((dependency, index) => add('能力依赖', `必须连接 ${index + 1}`, dependency));
  if (checklist.tddPlan) add('测试计划', '验证与配置', checklist.tddPlan);
  add('仓库与分支', '仓库信息', { localPath: checklist.manifest.repo.localPath, remoteUrl: checklist.manifest.repo.remoteUrl ?? null, branch: checklist.manifest.repo.branch ?? null });
  if (checklist.capabilities) add('环境信息', '能力快照', checklist.capabilities);
  if (checklist.runnerScanRef) add('环境信息', '仓库扫描凭据', checklist.runnerScanRef);
  if (checklist.targetBranch) add('仓库与分支', '目标分支', checklist.targetBranch);
  if (checklist.greenfield !== undefined) add('仓库与分支', '新建仓库', checklist.greenfield);
  return values;
}
export function diffPlanningChecklistSupplements(base: PlanningChecklist | undefined, candidate: PlanningChecklist): PlanningChecklistSupplementEntry[] {
  const keyOf = (field: ChecklistFieldValue) => `${field.section}\0${field.item}`;
  const before = new Map((base ? checklistFieldValues(base) : []).map(field => [keyOf(field), field]));
  const after = new Map(checklistFieldValues(candidate).map(field => [keyOf(field), field]));
  const changes: PlanningChecklistSupplementEntry[] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const oldValue = before.get(key);
    const newValue = after.get(key);
    if (!oldValue && newValue) changes.push({ kind: 'added', section: newValue.section, item: newValue.item, after: newValue.value });
    else if (oldValue && !newValue) changes.push({ kind: 'removed', section: oldValue.section, item: oldValue.item, before: oldValue.value });
    else if (oldValue && newValue && oldValue.digest !== newValue.digest) {
      if (quoted(oldValue.value) === quoted(newValue.value)) throw new Error('[checklist-delta-ambiguous] Checklist changes cannot be displayed distinctly; nothing was approved.');
      changes.push({ kind: 'changed', section: newValue.section, item: newValue.item, before: oldValue.value, after: newValue.value });
    }
  }
  return changes;
}

function formatPlanningPolicyDeltaApprovalCard(
  entries: readonly PlanningPolicyDeltaEntry[],
  legacy?: { strategyUnchanged: boolean; policyDigest: string },
): string {
  const lines = entries.map(entry => {
    if (entry.kind === 'added') return `- 本次新增${entry.section}：${quoted(entry.item)} — ${quoted(entry.after ?? '')}`;
    if (entry.kind === 'removed') return `- 本次移除${entry.section}：${quoted(entry.item)}（此前内容：${quoted(entry.before ?? '')}）`;
    return `- 本次调整${entry.section}：${quoted(entry.item)}；此前为 ${quoted(entry.before ?? '')}；现在为 ${quoted(entry.after ?? '')}`;
  });
  return [
    legacy
      ? `已核验旧 v1 收据中的策略正文摘要。${legacy.strategyUnchanged ? '策略正文保持不变，本次不重新审批策略。' : '本次只审批下面列出的策略变化。'}`
      : '请只核对下面新增或调整的补充项。其余已确认内容保持原样，不需要重新审批。',
    ...(legacy ? [`旧策略摘要：${legacy.policyDigest}。旧 v1 收据没有当时的清单快照，因此本次需核对当前完整清单，建立今后可验证的增量基线。`] : []),
    '', legacy ? '当前完整需求清单（用于建立首次内容绑定）' : '本次补充与变化', ...(lines.length ? lines : ['- 没有新的策略变化。']),
    '', '本次确认只保存已列明的补充与当前需求清单，不会运行命令、安装依赖、推送远端或创建任务链。',
    '保存前仍会重新检查环境和门禁；实际执行需之后单独启动。',
    '如内容不准确，请取消后修订；超时后可在当前会话输入指定确认语继续。',
  ].join('\n');
}

function branchLines(repo: PolicyBody['repo'], prefix = ''): string[] {
  const { base, merge: mergeTarget } = displayBranches(repo);
  return [
    `- ${prefix}基线分支：${quoted(base)}`,
    `- ${prefix}交付分支：${quoted(repo.targetBranch)}`,
    `- ${prefix}合入目标：${mergeTarget === null ? '不合入' : quoted(mergeTarget)}`,
  ];
}

export function formatApprovedRepoBlock(policy: PolicyBody, checklist: PlanningChecklist | undefined): string[] {
  const bindings = approvedRepoBindings(policy);
  if (bindings.length <= 1) return [];
  const targets = checklist?.targetRepos ?? [];
  if (targets.length !== bindings.length || bindings.some((repo, index) => targets[index]?.path !== repo.repoDir)) {
    throw new Error('[planning-repo-display-incomplete] Approved repositories cannot be displayed completely; regenerate the checklist with one entry per approved repository and retry.');
  }
  const lines = ['', '逐仓仓库与三段分支'];
  bindings.forEach((repo, index) => {
    const target = targets[index]!;
    const label = `第 ${index + 1} 仓`;
    lines.push(`- ${label} 仓库路径：${quoted(repo.repoDir)}`);
    lines.push(...branchLines(repo, label + ' '));
    lines.push(`- ${label} 基线提交：${repo.baselineSha === null ? '未记录' : quoted(repo.baselineSha)}`);
    lines.push(`- ${label} 测试工具：${target.runner ? quoted(target.runner.runner) : '沿用策略测试工具'}`);
    lines.push(`- ${label} 已有改动文件：${target.dirtyFiles?.length ? target.dirtyFiles.map(quoted).join('、') : '未记录'}`);
  });
  return lines;
}

export function formatPlanningPolicyApprovalCard(
  policy: PolicyBody,
  request: PlanningPolicyApprovalRequest,
  candidateDigest: string,
  impact: PlanningApprovalImpact,
): string {
  const targets = approvalList(policy.targets, target => `目标：${quoted(target.id)}（${target.mandatory ? '必须' : '可选'}）— ${quoted(target.text)}`, '策略未声明业务目标');
  const constraints = approvalList(policy.runnerConstraints.map((value, index) => formatClassifiedRunnerConstraint(value, policy.runnerConstraintKinds?.[index])), value => value, '策略未声明额外运行限制');
  const grants = approvalList(policy.dependencyGrants, grant => `${quoted(grant.name)}（版本范围 ${quoted(grant.requestedRange)}；${grant.scope === 'project-dev' ? '项目开发依赖' : '项目运行依赖'}；安装目录 ${quoted(grant.installDir)}）`, '不授权新增依赖');
  const effects = approvalList(policy.environmentEffects, formatEnvironmentEffect, '策略未声明环境变化');
  const verifications = approvalList(policy.verificationRequirements,
    item => `${quoted(item.targetId)}：${item.method === 'automated' ? '自动验证' : item.method === 'docs-only' ? '只核对文档' : '按已批准缺口处理'}；层级 ${quoted(item.layer)}${item.gapId === null ? '' : `；对应缺口 ${quoted(item.gapId)}`}${formatVerificationScope(item.scope)}`,
    '策略未声明验证要求');
  const files = approvalList(policy.exactFiles, quoted, '未额外指定必须精确选择的验证文件；代码改动仍受需求范围和仓库规则约束');
  const gaps = approvalList(policy.gaps,
    gap => `${quoted(gap.id)}（目标 ${gap.targetIds.map(quoted).join('、')}）：${quoted(gap.reason)}；替代方式 ${gap.alternatives.map(quoted).join('、') || '未列出'}；剩余风险 ${quoted(gap.remainingRisk)}；环境 ${gap.environment.map(quoted).join('、') || '未列出'}`,
    '策略未列出已登记缺口；这不代表其他风险已排除');
  const sources = approvalList(request.sourceRefs, quoted, '未提供已核验来源引用');
  const declaredBranch = request.candidateChecklist ? resolveChecklistDeliveryBranch(request.candidateChecklist) : impact.targetBranch;
  const checklistItems = request.candidateChecklist
    ? checklistFieldValues(request.candidateChecklist)
      .filter(item => item.section !== '环境信息')
      .map(item => `- ${item.section} · ${quoted(item.item)}：${quoted(item.value)}`)
    : ['- 未附加需求清单；此确认仅覆盖策略。'];
  return [
    '请逐项核对以下人话说明。内容由服务端根据已验证策略、环境预检和能力检查生成。',
    '', '仓库与分支',
    `- 仓库：${quoted(policy.repo.repoDir)}`,
    `- 版本控制数据目录：${policy.repo.commonGitDir === null ? '未单独指定' : quoted(policy.repo.commonGitDir)}`,
    `- 基线提交：${policy.repo.baselineSha === null ? '未记录' : quoted(policy.repo.baselineSha)}`,
    `- 清单指定分支：${declaredBranch === null ? '未指定' : quoted(declaredBranch)}`,
    `- 策略目标分支：${quoted(policy.repo.targetBranch)}`,
    ...(!policy.additionalRepos?.length ? branchLines(policy.repo) : formatApprovedRepoBlock(policy, request.candidateChecklist)),
    ...(request.legacyChecklistRebind ? ['', '历史审批边界', '- 旧 v1 收据只记录策略，不记录当时批准的清单内容。下面展示的是当前读回的完整清单；本次确认会为当前清单建立新的内容绑定，不会把旧页面内容追认为已批准。'] : []),
    '', '需求清单内容', ...checklistItems,
    '', '本次要完成的目标', ...targets,
    '', '必须精确选择的验证文件', ...files,
    '', '验证安排', ...verifications, ...formatTddPlan(impact.tddPlan),
    '', '策略中的测试要求', ...constraints,
    '', '依赖授权', ...grants,
    '', '环境变化', ...effects,
    '', '环境复检', ...formatPreflight(impact.tddPreflight),
    '', '自动化测试工具检查', ...formatRunnerScan(impact.runnerScanArtifact),
    '', '当前能力情况', ...formatCapabilities(impact.capabilities),
    '', '之后可能需要的配置动作', ...formatCapabilityActions(impact.capabilityActions),
    '', '已知缺口与剩余风险', ...gaps,
    '', '依据来源', ...sources,
    '', `推送：${policy.featurePushRequired ? '需要推送' : '不推送'}。`,
    `先确认测试按预期失败再修复：${policy.strictRedAudit === undefined ? '未特别要求' : policy.strictRedAudit ? '需要' : '不需要'}。`,
    '范围外：策略未提供单独的范围外条目；授权仅限上面列出的目标、文件、验证、依赖和环境影响，未列事项不在授权范围内。',
    '', `策略指纹（完整 SHA-256，供核验）：${candidateDigest}`,
    '', '批准后会发生什么',
    '- 本次批准只保存这份执行策略与需求清单。',
    '- 清单仍需通过批准后的环境复检和门禁；检查不一致或门禁未通过时不会保存。',
    '- 不会运行命令或安装依赖，不会推送远端或创建执行任务链；实际执行需之后单独启动。',
    '- 拒绝或取消后，可按上面不准确的项目修订来源、策略或预检信息，再重新提交；本次不会保存审批凭据或清单。',
  ].join('\n');
}

/** Races stores that have no signal parameter; an abandoned write can leave only an inert receipt artifact. */
export function awaitUntilAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Operation cancelled'));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); reject(signal.reason ?? new Error('Operation cancelled')); };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

/** Creates a planning receipt only after the injected question service returns the exact affirmative answer.
 * The approval ref is an opaque serialization of the injected store's ArtifactRef; no filesystem layout is assumed. */
export async function requestPlanningPolicyApproval(request: PlanningPolicyApprovalRequest): Promise<PlanningPolicyApprovalResult> {
  const { userQuestions, artifactStore, execution } = request;
  if (!request.continuation && typeof userQuestions?.ask !== 'function') return { ok: false, reason: 'service-unavailable' };
  if (!artifactStore || typeof artifactStore.putJson !== 'function' || typeof artifactStore.readJson !== 'function') return { ok: false, reason: 'artifact-store-unavailable' };
  if (!execution?.agent) return { ok: false, reason: 'caller-unresolved' };
  if (execution.signal?.aborted) return { ok: false, reason: 'cancelled' };
  const checked = validatePolicy(request.policyCandidate);
  if (!checked.ok) return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: [...checked.paths], nextAction: checked.nextAction } };
  if (checked.value.repo.repoDir !== request.context.repoDir) {
    return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: ['repo.repoDir'], nextAction: 'Use the repository path confirmed for this planning session.' } };
  }
  if (typeof request.context.sessionId !== 'string' || !request.context.sessionId.trim() || typeof request.context.repoDir !== 'string' || !request.context.repoDir.trim()) {
    return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: ['context'], nextAction: 'Provide the live session and repository binding.' } };
  }
  if (!Array.isArray(request.sourceRefs) || request.sourceRefs.some((ref, index) => typeof ref !== 'string' || !ref.trim())) {
    return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: ['sourceRefs'], nextAction: 'Use only non-empty, verified source references.' } };
  }
  let policySnapshot: PolicyBody;
  let sourceRefs: string[];
  let context: { sessionId: string; repoDir: string };
  let runnerScanRef: ArtifactRef | undefined;
  let candidateDigest: string;
  let impactSnapshot: PlanningApprovalImpact;
  try {
    policySnapshot = structuredClone(checked.value);
    sourceRefs = [...request.sourceRefs];
    context = { sessionId: request.context.sessionId, repoDir: request.context.repoDir };
    runnerScanRef = request.runnerScanRef ? structuredClone(request.runnerScanRef) : undefined;
    candidateDigest = canonicalDigest(policySnapshot);
  } catch {
    return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: ['$'], nextAction: 'Policy could not be safely snapshotted and digested; provide plain JSON policy fields.' } };
  }
  let checklistSnapshot: PlanningChecklist | undefined;
  let checklistDigest: string | undefined;
  let checklistDeltaEntries: PlanningChecklistSupplementEntry[] = [];
  try {
    if (policySnapshot.additionalRepos?.length && !request.candidateChecklist) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: { paths: ['candidateChecklist.targetRepos'], nextAction: 'Supply the approved repositories in order and retry.' } };
    }
    if (request.candidateChecklist !== undefined) {
      checklistSnapshot = structuredClone(request.candidateChecklist);
      if (validatePlanningChecklist(checklistSnapshot).length > 0
        || checklistSnapshot.manifest.repo.localPath !== context.repoDir
        || ((checklistSnapshot.targetRepos || checklistSnapshot.targetRepoPaths || policySnapshot.additionalRepos?.length)
          && validatePolicyCandidateForChecklist(policySnapshot, checklistSnapshot, context.repoDir).length > 0)) {
        return { ok: false, reason: 'invalid-candidate', diagnostic: {
          paths: ['candidateChecklist'], nextAction: 'Use the exact current-repository checklist snapshot that was validated before presenting this approval.',
        } };
      }
      checklistDigest = canonicalDigest(checklistSnapshot);
      if (!request.baseline) checklistDeltaEntries = diffPlanningChecklistSupplements(undefined, checklistSnapshot);
    }
    if (request.checklistDelta !== undefined && !request.baseline && !request.legacyBaseline) return { ok: false, reason: 'invalid-candidate', diagnostic: {
      paths: ['checklistDelta'], nextAction: 'Checklist changes can only be compared with a server-verified saved baseline.',
    } };
    if (request.baseline && request.legacyBaseline) return { ok: false, reason: 'invalid-candidate', diagnostic: {
      paths: ['baseline'], nextAction: 'Use exactly one server-verified policy baseline.',
    } };
  } catch {
    return { ok: false, reason: 'invalid-candidate', diagnostic: {
      paths: ['candidateChecklist'], nextAction: 'Checklist could not be safely snapshotted; use plain checklist fields from the current repository.',
    } };
  }
  let deltaEntries: PlanningPolicyDeltaEntry[] | undefined;
  let baseDigest: string | undefined;
  if (request.baseline !== undefined) {
    const baseline = request.baseline;
    const baseContract = baseline?.executionContract;
    const basePolicy = baseContract?.policy;
    const baseChecklist = baseline?.checklist;
    const baseChecklistContract = baseChecklist?.executionContract;
    const expectedBaseSources = baseline && baseChecklist && basePolicy ? [...new Set([
      ...collectPlanningSourceRefs(baseChecklist), ...(baseline.runnerScanSourceRefs ?? []),
      ...(baseline.runnerScanRef ? [`runnerScan:${baseline.runnerScanRef.sha256}`] : []), baseline.receiptId,
    ])].sort() : [];
    const actualBaseSources = basePolicy && Array.isArray(basePolicy.sourceRefs) ? [...new Set(basePolicy.sourceRefs)].sort() : [];
    if (baseline?.verified !== true || typeof baseline.checklistRef !== 'string' || !baseline.checklistRef.trim()
      || !baseChecklist || !checklistSnapshot || validatePlanningChecklist(baseChecklist).length > 0
      || !baseChecklistContract || canonicalDigest(baseChecklistContract) !== canonicalDigest(baseline.executionContract)
      || baseContract?.version !== 2 || !basePolicy || !exactPlainObject(basePolicy.ref, ['id', 'revision', 'digest'])
      || typeof basePolicy.ref.id !== 'string' || basePolicy.ref.revision !== 1
      || typeof basePolicy.ref.digest !== 'string' || !validatePolicy(basePolicy.body).ok
      || canonicalDigest(basePolicy.body) !== basePolicy.ref.digest || basePolicy.previous !== null
      || !Array.isArray(basePolicy.sourceRefs) || expectedBaseSources.some(source => !actualBaseSources.includes(source))
      || baseChecklist.manifest.repo.localPath !== basePolicy.body.repo.repoDir
      || !baseContract || !parseApprovalRef(baseContract.approvalRef)) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['baseline'], nextAction: '重新读取并验证同一会话清单中的既有策略收据；无法验证时不要沿用旧授权。',
      } };
    }
    baseDigest = basePolicy.ref.digest;
    deltaEntries = diffPlanningPolicies(basePolicy.body, policySnapshot);
    checklistDeltaEntries = diffPlanningChecklistSupplements(baseChecklist, checklistSnapshot!);
    if ((request.delta !== undefined && canonicalDigest(request.delta) !== canonicalDigest(deltaEntries))
      || (request.checklistDelta !== undefined && canonicalDigest(request.checklistDelta) !== canonicalDigest(checklistDeltaEntries))) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['baseline', 'delta'], nextAction: '策略和清单差异必须由服务器根据已读回的旧清单重新计算。',
      } };
    }
    if (deltaEntries.length === 0 && checklistDeltaEntries.length === 0) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['baseline', 'delta'], nextAction: '策略和清单均未变化时复用已验证收据；有变化时仅确认本次变化。',
      } };
    }
  } else if (request.legacyBaseline !== undefined) {
    const baseline = request.legacyBaseline;
    const baseContract = baseline.executionContract;
    const basePolicy = baseContract?.policy;
    const receiptRef = baseContract?.approvalRef;
    const expectedSources = basePolicy?.sourceRefs?.filter(source => source !== baseline.receiptId).sort() ?? [];
    const providedSources = [...new Set(baseline.sourceRefs)].sort();
    if (baseline.verified !== true || !checklistSnapshot || baseContract?.version !== 2
      || !exactPlainObject(baseContract.policy, ['ref', 'body', 'previous', 'sourceRefs'])
      || !basePolicy || !exactPlainObject(basePolicy.ref, ['id', 'revision', 'digest'])
      || typeof basePolicy.ref.id !== 'string' || basePolicy.ref.revision !== 1
      || !validatePolicy(basePolicy.body).ok || basePolicy.body.repo.repoDir !== context.repoDir
      || canonicalDigest(basePolicy.body) !== basePolicy.ref.digest || basePolicy.previous !== null
      || !Array.isArray(basePolicy.sourceRefs) || !policySnapshot.repo.repoDir
      || typeof baseline.receiptId !== 'string' || !baseline.receiptId.trim()
      || !policySnapshot.repo.repoDir || !parseApprovalRef(receiptRef)
      || !baseline.sourceRefs.every(source => typeof source === 'string' && source.trim())
      || canonicalDigest(expectedSources) !== canonicalDigest(providedSources)) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['legacyBaseline'], nextAction: '旧 v1 只能复用经读回验证的策略正文；重新核验原 v1 收据和来源后再确认当前清单。',
      } };
    }
    const expectedScan = baseline.runnerScan ? {
      ref: baseline.runnerScan.ref,
      context: { repoDir: context.repoDir, targetBranch: baseline.runnerScan.targetBranch, baselineSha: baseline.runnerScan.baselineSha },
    } : undefined;
    const verifiedLegacy = await verifyPlanningPolicyApproval(artifactStore, baseContract, context, new Set(providedSources), expectedScan);
    if (!verifiedLegacy.ok || verifiedLegacy.approvalVersion !== 1 || verifiedLegacy.receipt.id !== baseline.receiptId
      || canonicalDigest(verifiedLegacy.policy) !== canonicalDigest(basePolicy)) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['legacyBaseline'], nextAction: '旧 v1 策略收据或其来源/RunnerScan 无法再次核验；不要沿用旧授权。',
      } };
    }
    if (baseline.runnerScan && (!verifiedLegacy.runnerScanArtifact
      || canonicalDigest([...verifiedLegacy.runnerScanArtifact.record.sourceRefs].sort()) !== canonicalDigest([...baseline.runnerScan.sourceRefs].sort()))) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['legacyBaseline.runnerScan'], nextAction: '旧 RunnerScan 来源与已存观察不一致；重新检查来源后再审批。',
      } };
    }
    baseDigest = basePolicy.ref.digest;
    deltaEntries = diffPlanningPolicies(basePolicy.body, policySnapshot);
    checklistDeltaEntries = diffPlanningChecklistSupplements(undefined, checklistSnapshot);
    if ((request.delta !== undefined && canonicalDigest(request.delta) !== canonicalDigest(deltaEntries))
      || (request.checklistDelta !== undefined && canonicalDigest(request.checklistDelta) !== canonicalDigest(checklistDeltaEntries))) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['legacyBaseline', 'delta'], nextAction: '策略差异和当前完整清单必须由服务器重新计算。',
      } };
    }
    if (deltaEntries.length === 0 && checklistDeltaEntries.length === 0) {
      return { ok: false, reason: 'invalid-candidate', diagnostic: {
        paths: ['legacyBaseline', 'delta'], nextAction: '当前策略和清单均无变化时复用既有策略，不要重复审批。',
      } };
    }
  }
  try {
    const parsedImpact = parsePlanningImpact(request.impact);
    if (!parsedImpact) return { ok: false, reason: 'invalid-impact', diagnostic: {
      paths: ['impact'], nextAction: '重新运行 TDD 计划、仓库环境、RunnerScan 和能力检查；确认分支与配置结果完整后再提交审批。',
    } };
    canonicalDigest(parsedImpact);
    impactSnapshot = parsedImpact;
  } catch {
    return { ok: false, reason: 'invalid-impact', diagnostic: {
      paths: ['impact'], nextAction: '服务器检查结果无法安全读取；重新运行环境检查后再提交审批。',
    } };
  }
  const requestId = randomUUID();
  const hasBaseline = request.baseline !== undefined || request.legacyBaseline !== undefined;
  const checklistEvidenceDigest = checklistSnapshot ? canonicalDigest({
    baseDigest: request.baseline ? canonicalDigest(request.baseline.checklist) : null,
    candidateDigest: checklistDigest, entries: checklistDeltaEntries,
  }) : undefined;
  const confirmationPhrase = hasBaseline ? '确认本次策略补充' : '确认本次策略';
  const legacyStrategyUnchanged = !!request.legacyBaseline && deltaEntries?.length === 0;
  const approvalDetail = hasBaseline && deltaEntries
    ? formatPlanningPolicyDeltaApprovalCard([...deltaEntries, ...checklistDeltaEntries], request.legacyBaseline ? {
      strategyUnchanged: legacyStrategyUnchanged,
      policyDigest: request.legacyBaseline.executionContract.policy.ref.digest,
    } : undefined)
    : formatPlanningPolicyApprovalCard(policySnapshot, { ...request, context, sourceRefs, runnerScanRef }, candidateDigest, impactSnapshot);
  const displayText = [approvalDetail, '',
    '审批卡片等待确认已超时；本次尚未批准，也未写入审批收据或需求清单。',
    `如确认以上内容无误，请在当前会话单独发送：${confirmationPhrase}。`,
    '系统会核对该确认是否来自同一会话、是否对应这份策略与已验证基线，并重新检查环境；普通的模型复述或其他会话消息不会被视为批准。',
  ].join('\n');
  let confirmedByMessage: RuntimeUserMessageProof | undefined;
  if (request.continuation) {
    const { proof, pendingCallSeq, confirmationPhrase: expectedPhrase, candidateDigest: expectedDigest } = request.continuation;
    if (expectedPhrase !== confirmationPhrase || expectedDigest !== candidateDigest
      || request.continuation.checklistDigest !== checklistDigest
      || request.continuation.checklistDeltaDigest !== checklistEvidenceDigest
      || !Number.isSafeInteger(pendingCallSeq) || proof.sessionId !== context.sessionId
      || proof.callId !== execution.callId || proof.toolName !== 'planning_checklist_save'
      || !proof.rpcId.trim() || !proof.messageId.trim() || proof.userSeq <= pendingCallSeq
      || proof.callSeq <= proof.userSeq || proof.text.trim() !== confirmationPhrase) {
      return { ok: false, reason: 'invalid-continuation' };
    }
    confirmedByMessage = structuredClone(proof);
  }
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(execution.signal?.reason);
  execution.signal?.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let answered = Boolean(confirmedByMessage);
  const pendingResult = (): PlanningPolicyApprovalResult => ({ ok: false, reason: 'pending', continuation: {
    candidateDigest, confirmationPhrase, displayText,
    ...(checklistDigest ? { checklistDigest } : {}),
    ...(checklistEvidenceDigest ? { checklistDeltaDigest: checklistEvidenceDigest } : {}),
  } });
  const cancelledResult = (): PlanningPolicyApprovalResult => timedOut ? pendingResult() : { ok: false, reason: 'cancelled' };
  try {
    if (execution.signal?.aborted) cancel();
    if (controller.signal.aborted) return cancelledResult();
    let answerSource: 'userQuestions' | 'userMessage' = confirmedByMessage ? 'userMessage' : 'userQuestions';
    if (!confirmedByMessage) {
      timer = setTimeout(() => { timedOut = true; controller.abort(new Error('Planning policy approval timed out')); }, 300_000);
      const affirmative = hasBaseline ? '批准本次策略变化' : '批准该执行策略';
      const response = await awaitUntilAbort(userQuestions!.ask({ agent: execution.agent, signal: controller.signal, questions: [{
        id: 'planning-policy-approval', header: hasBaseline ? '策略变化确认' : '执行策略确认',
        question: hasBaseline
          ? request.legacyBaseline
            ? '旧 v1 收据已核验策略正文，但没有当时的需求清单快照。请只核对下面当前完整需求清单及实际策略变化。确认后建立当前清单的内容绑定；若策略正文未变化，不会重新审批策略。不会执行任务；环境复检与门禁仍然有效。是否确认本次清单绑定/策略变化？'
            : '请只核对本次新增或调整的策略项目；其他已批准项目不需要重新审批。批准后只保存本次变化和清单，实际执行仍需单独启动。是否批准本次变化？'
          : '请逐项核对下面列出的仓库与分支、业务目标、验证文件、验证方式、依赖、环境变化和风险。仅批准保存该策略和清单；不会立即运行命令、安装依赖、推送或创建任务链。清单仍需通过批准后的环境复检和门禁，实际执行需之后单独启动。任何一项不准确，请取消并修订后重提。是否批准？',
        detail: approvalDetail,
        options: [{ label: affirmative }, { label: '取消并保持阻塞' }],
      }] }), controller.signal);
      answered = true;
      if (controller.signal.aborted) return cancelledResult();
      const answers = response?.answers;
      if (!Array.isArray(answers) || answers.length !== 1) return { ok: false, reason: 'invalid-answer' };
      const answer = answers[0];
      if (!answer || answer.id !== 'planning-policy-approval' || !Array.isArray(answer.selected)
        || answer.selected.length !== 1) return { ok: false, reason: 'invalid-answer' };
      if (typeof answer.custom === 'string' && answer.custom.trim()) return { ok: false, reason: 'custom', userFeedback: answer.custom };
      if (answer.selected[0] === '取消并保持阻塞') return { ok: false, reason: 'declined' };
      if (answer.selected[0] !== affirmative) return { ok: false, reason: 'invalid-answer' };
    }

    const receipt: PlanningPolicyReceipt = {
      id: randomUUID(), requestId, candidateDigest,
      context: { kind: 'planning', sessionId: context.sessionId, repoDir: context.repoDir },
      decision: 'approved', source: answerSource, answeredAt: Date.now(),
    };
    const baselineEvidence = request.baseline ? {
      checklistRef: request.baseline.checklistRef,
      checklistDigest: canonicalDigest(request.baseline.checklist),
      checklist: structuredClone(request.baseline.checklist),
      executionContract: structuredClone(request.baseline.executionContract),
      receiptId: request.baseline.receiptId,
      runnerScanRef: request.baseline.runnerScanRef ? structuredClone(request.baseline.runnerScanRef) : null,
      runnerScanSourceRefs: [...(request.baseline.runnerScanSourceRefs ?? [])].sort(),
    } : request.legacyBaseline ? {
      kind: 'legacy-v1-policy-only' as const,
      executionContract: structuredClone(request.legacyBaseline.executionContract),
      receiptId: request.legacyBaseline.receiptId,
      sourceRefs: [...new Set(request.legacyBaseline.sourceRefs)].sort(),
      runnerScan: request.legacyBaseline.runnerScan ? structuredClone(request.legacyBaseline.runnerScan) : null,
    } : null;
    const recordedDelta = hasBaseline ? deltaEntries : checklistSnapshot ? diffPlanningPolicies(undefined, policySnapshot) : undefined;
    const deltaEvidence = recordedDelta ? {
      baseDigest: baseDigest ?? null, candidateDigest,
      entries: structuredClone(recordedDelta), digest: canonicalDigest(recordedDelta),
    } : null;
    const checklistEvidence = checklistSnapshot ? {
      baseDigest: request.baseline ? canonicalDigest(request.baseline.checklist) : null,
      candidateDigest: checklistDigest!,
      snapshot: structuredClone(checklistSnapshot),
      entries: structuredClone(checklistDeltaEntries),
      digest: checklistEvidenceDigest!,
    } : null;
    const confirmation = confirmedByMessage ? {
      kind: 'userMessage' as const, sessionId: confirmedByMessage.sessionId, rpcId: confirmedByMessage.rpcId,
      messageId: confirmedByMessage.messageId, callId: confirmedByMessage.callId, toolName: confirmedByMessage.toolName,
      userSeq: confirmedByMessage.userSeq, callSeq: confirmedByMessage.callSeq,
      pendingCallSeq: request.continuation!.pendingCallSeq, phrase: confirmationPhrase,
      textDigest: canonicalDigest(confirmedByMessage.text.trim()),
    } : { kind: 'userQuestions' as const };
    const approvalArtifact = request.baseline || request.legacyBaseline || checklistSnapshot ? {
      version: 2 as const, kind: 'planning-policy-delta-approval' as const, receipt,
      runnerScanRef: runnerScanRef ?? null, runnerScanDigest: runnerScanRef?.sha256 ?? null,
      base: baselineEvidence, delta: deltaEvidence, checklist: checklistEvidence, confirmation,
    } : {
      version: 1 as const, kind: 'planning-policy-approval' as const,
      receipt: receipt as ApprovalReceipt, runnerScanRef: runnerScanRef ?? null,
      runnerScanDigest: runnerScanRef?.sha256 ?? null,
    };
    const written = await awaitUntilAbort(artifactStore.putJson(approvalArtifact), controller.signal);
    if (controller.signal.aborted) return cancelledResult();
    const ref = approvalArtifactRef(written);
    if (!ref || ref.complete !== true || ref.mediaType !== 'application/json') return { ok: false, reason: 'store-failed' };
    const readBack = await awaitUntilAbort(artifactStore.readJson(ref), controller.signal);
    if (controller.signal.aborted) return cancelledResult();
    if (ref.sha256 !== canonicalDigest(approvalArtifact) || canonicalDigest(readBack) !== canonicalDigest(approvalArtifact)) return { ok: false, reason: 'store-failed' };
    const policy: Versioned<PolicyBody> = {
      ref: { id: randomUUID(), revision: 1, digest: candidateDigest },
      body: structuredClone(policySnapshot), previous: null,
      sourceRefs: [...new Set([...sourceRefs, receipt.id])],
    };
    if (controller.signal.aborted) return cancelledResult();
    return { ok: true, policy, receipt, approvalRef: JSON.stringify(ref) };
  } catch {
    if (controller.signal.aborted) return cancelledResult();
    return { ok: false, reason: answered ? 'store-failed' : 'service-unavailable' };
  } finally {
    if (timer) clearTimeout(timer);
    execution.signal?.removeEventListener('abort', cancel);
  }
}

function isPlanningPolicyReceipt(value: unknown): value is PlanningPolicyReceipt {
  return exactPlainObject(value, ['id', 'requestId', 'candidateDigest', 'context', 'decision', 'source', 'answeredAt'])
    && typeof value.id === 'string' && !!value.id.trim() && typeof value.requestId === 'string' && !!value.requestId.trim()
    && typeof value.candidateDigest === 'string' && value.decision === 'approved'
    && (value.source === 'userQuestions' || value.source === 'userMessage')
    && typeof value.answeredAt === 'number' && Number.isFinite(value.answeredAt) && value.answeredAt >= 0
    && exactPlainObject(value.context, ['kind', 'sessionId', 'repoDir']) && value.context.kind === 'planning'
    && typeof value.context.sessionId === 'string' && typeof value.context.repoDir === 'string';
}

function approvalChecklistDigest(checklist: PlanningChecklist): string {
  const snapshot = canonicalChecklistSnapshot(checklist);
  delete snapshot.executionContract;
  return canonicalDigest(snapshot);
}

function safeBaselineChecklistRef(ref: unknown, repoDir: string): ref is string {
  if (typeof ref !== 'string' || !ref.trim() || ref.includes('\\') || ref.split('/').some(part => part === '.' || part === '..')) return false;
  if (ref.startsWith('wiki/queries/checklists/')) return true;
  const parts = ref.split('/');
  const repoIndex = parts.indexOf(buildRepoSlug(repoDir));
  return repoIndex >= 0 && parts[repoIndex + 1] === 'checklists' && repoIndex + 2 < parts.length;
}

async function verifyLegacyPolicyOnlyBaseline(
  artifactStore: ContractArtifactStore,
  raw: unknown,
  context: { sessionId: string; repoDir: string },
  depth: number,
): Promise<{ ok: true; policy: Versioned<PolicyBody>; receipt: ApprovalReceipt; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord }; sourceRefs: string[] } | { ok: false; reason: 'store-unavailable' | 'invalid-contract' | 'receipt-unavailable' }> {
  if (!exactPlainObject(raw, ['kind', 'executionContract', 'receiptId', 'sourceRefs', 'runnerScan'])
    || raw.kind !== 'legacy-v1-policy-only' || typeof raw.receiptId !== 'string' || !raw.receiptId.trim()
    || !Array.isArray(raw.sourceRefs) || raw.sourceRefs.some(source => typeof source !== 'string' || !source.trim())) {
    return { ok: false, reason: 'invalid-contract' };
  }
  const contract = raw.executionContract;
  if (!exactPlainObject(contract, ['version', 'policy', 'approvalRef']) || contract.version !== 2
    || !exactPlainObject(contract.policy, ['ref', 'body', 'previous', 'sourceRefs'])) return { ok: false, reason: 'invalid-contract' };
  const basePolicy = contract.policy as unknown as Versioned<PolicyBody>;
  if (!exactPlainObject(basePolicy.ref, ['id', 'revision', 'digest']) || typeof basePolicy.ref.id !== 'string'
    || basePolicy.ref.revision !== 1 || typeof basePolicy.ref.digest !== 'string'
    || !validatePolicy(basePolicy.body).ok || basePolicy.body.repo.repoDir !== context.repoDir
    || canonicalDigest(basePolicy.body) !== basePolicy.ref.digest || basePolicy.previous !== null
    || !Array.isArray(basePolicy.sourceRefs) || !basePolicy.sourceRefs.includes(raw.receiptId)) {
    return { ok: false, reason: 'invalid-contract' };
  }
  const sourceRefs = [...new Set(raw.sourceRefs as string[])].sort();
  const policySources = [...new Set(basePolicy.sourceRefs.filter(source => source !== raw.receiptId))].sort();
  if (canonicalDigest(sourceRefs) !== canonicalDigest(policySources)) return { ok: false, reason: 'invalid-contract' };
  let expectedRunnerScan: { ref: ArtifactRef; context: { repoDir: string; targetBranch?: string | null; baselineSha?: string | null } } | undefined;
  let expectedScanSources: string[] = [];
  if (raw.runnerScan !== null) {
    const scan = raw.runnerScan;
    if (!exactPlainObject(scan, ['ref', 'targetBranch', 'baselineSha', 'sourceRefs'])
      || (scan.targetBranch !== null && typeof scan.targetBranch !== 'string')
      || (scan.baselineSha !== null && typeof scan.baselineSha !== 'string')
      || !Array.isArray(scan.sourceRefs) || scan.sourceRefs.some(source => typeof source !== 'string' || !source.trim())) {
      return { ok: false, reason: 'invalid-contract' };
    }
    const ref = approvalArtifactRef(scan.ref);
    if (!ref) return { ok: false, reason: 'invalid-contract' };
    expectedScanSources = [...new Set(scan.sourceRefs as string[])].sort();
    expectedRunnerScan = { ref, context: { repoDir: context.repoDir, targetBranch: scan.targetBranch as string | null, baselineSha: scan.baselineSha as string | null } };
  }
  const verified = await verifyPlanningPolicyApproval(artifactStore, contract, context, new Set(sourceRefs), expectedRunnerScan, depth + 1);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  if (verified.approvalVersion !== 1 || verified.receipt.id !== raw.receiptId || verified.receipt.source !== 'userQuestions'
    || canonicalDigest(verified.policy) !== canonicalDigest(basePolicy)
    || canonicalDigest([...(verified.runnerScanArtifact?.record.sourceRefs ?? [])].sort()) !== canonicalDigest(expectedScanSources)) {
    return { ok: false, reason: 'invalid-contract' };
  }
  return { ok: true, policy: verified.policy, receipt: verified.receipt,
    ...(verified.runnerScanArtifact ? { runnerScanArtifact: verified.runnerScanArtifact } : {}), sourceRefs };
}

async function verifyPlanningPolicyDeltaArtifact(
  artifactStore: ContractArtifactStore,
  artifact: Record<string, unknown>,
  policy: Versioned<PolicyBody>,
  context: { sessionId: string; repoDir: string },
  allowedSourceRefs: ReadonlySet<string>,
  expectedRunnerScan: { ref: ArtifactRef; context: { repoDir: string; targetBranch?: string | null; baselineSha?: string | null } } | undefined,
  depth: number,
  expectedChecklist: PlanningChecklist | undefined,
): Promise<{ ok: true; policy: Versioned<PolicyBody>; receipt: ApprovalReceipt; approvalVersion: 2; deltaDigest: string; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord } } | { ok: true; policy: Versioned<PolicyBody>; receipt: Extract<PlanningPolicyReceipt, { source: 'userMessage' }>; approvalVersion: 2; deltaDigest: string; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord } } | { ok: false; reason: 'store-unavailable' | 'invalid-contract' | 'receipt-unavailable' }> {
  if (!exactPlainObject(artifact, ['version', 'kind', 'receipt', 'runnerScanRef', 'runnerScanDigest', 'base', 'delta', 'checklist', 'confirmation'])
    || artifact.version !== 2 || artifact.kind !== 'planning-policy-delta-approval'
    || !isPlanningPolicyReceipt(artifact.receipt)) return { ok: false, reason: 'invalid-contract' };
  const receipt = artifact.receipt;
  if (receipt.candidateDigest !== policy.ref.digest || receipt.context.kind !== 'planning'
    || receipt.context.sessionId !== context.sessionId || receipt.context.repoDir !== context.repoDir
    || !policy.sourceRefs.includes(receipt.id)) {
    return { ok: false, reason: 'invalid-contract' };
  }
  let baseDigest: string | undefined;
  let deltaDigest: string | undefined;
  let baselineChecklistForDelta: PlanningChecklist | undefined;
  let verifiedInheritedSources: string[] = [];
  if (artifact.base === null) {
    const initialDelta = diffPlanningPolicies(undefined, policy.body);
    const storedDelta = artifact.delta;
    if (!exactPlainObject(storedDelta, ['baseDigest', 'candidateDigest', 'entries', 'digest'])
      || storedDelta.baseDigest !== null || storedDelta.candidateDigest !== policy.ref.digest
      || !Array.isArray(storedDelta.entries) || canonicalDigest(storedDelta.entries) !== canonicalDigest(initialDelta)
      || storedDelta.digest !== canonicalDigest(initialDelta)) return { ok: false, reason: 'invalid-contract' };
    deltaDigest = storedDelta.digest as string;
  } else {
    const base = artifact.base;
    if (isPlainRecord(base) && base.kind === 'legacy-v1-policy-only') {
      const verifiedLegacy = await verifyLegacyPolicyOnlyBaseline(artifactStore, base, context, depth);
      if (!verifiedLegacy.ok) return { ok: false, reason: verifiedLegacy.reason };
      verifiedInheritedSources = [...verifiedLegacy.policy.sourceRefs];
      baseDigest = verifiedLegacy.policy.ref.digest;
      const computedDelta = diffPlanningPolicies(verifiedLegacy.policy.body, policy.body);
      const storedDelta = artifact.delta;
      if (!exactPlainObject(storedDelta, ['baseDigest', 'candidateDigest', 'entries', 'digest'])
        || storedDelta.baseDigest !== baseDigest || storedDelta.candidateDigest !== policy.ref.digest
        || !Array.isArray(storedDelta.entries) || storedDelta.digest !== canonicalDigest(computedDelta)
        || canonicalDigest(storedDelta.entries) !== canonicalDigest(computedDelta)) return { ok: false, reason: 'invalid-contract' };
      deltaDigest = storedDelta.digest as string;
    } else {
    if (!exactPlainObject(base, ['checklistRef', 'checklistDigest', 'checklist', 'executionContract', 'receiptId', 'runnerScanRef', 'runnerScanSourceRefs'])
      || !safeBaselineChecklistRef(base.checklistRef, context.repoDir)
      || typeof base.checklistDigest !== 'string' || !/^[a-f0-9]{64}$/.test(base.checklistDigest)
      || typeof base.receiptId !== 'string' || !base.receiptId.trim()
      || !Array.isArray(base.runnerScanSourceRefs) || base.runnerScanSourceRefs.some(source => typeof source !== 'string' || !source.trim())) {
      return { ok: false, reason: 'invalid-contract' };
    }
    const baselineChecklist = base.checklist as unknown as PlanningChecklist;
    baselineChecklistForDelta = baselineChecklist;
    const baseContract = base.executionContract as PlanningPolicyBaseline['executionContract'];
    if (validatePlanningChecklist(baselineChecklist).length > 0
      || canonicalDigest(baselineChecklist) !== base.checklistDigest
      || baselineChecklist.manifest.repo.localPath !== context.repoDir
      || !exactPlainObject(baseContract, ['version', 'policy', 'approvalRef']) || baseContract.version !== 2
      || !exactPlainObject(baseContract.policy, ['ref', 'body', 'previous', 'sourceRefs'])
      || !baselineChecklist.executionContract || canonicalDigest(baselineChecklist.executionContract) !== canonicalDigest(baseContract)
      || baseContract.policy.ref.digest !== canonicalDigest(baseContract.policy.body)
      || !validatePolicy(baseContract.policy.body).ok || baseContract.policy.body.repo.repoDir !== context.repoDir
      || baseContract.policy.previous !== null || baseContract.policy.ref.revision !== 1) {
      return { ok: false, reason: 'invalid-contract' };
    }
    const baseScanRef = base.runnerScanRef === null ? undefined : approvalArtifactRef(base.runnerScanRef);
    if (base.runnerScanRef !== null && !baseScanRef) return { ok: false, reason: 'invalid-contract' };
    let baseScan: { ref: ArtifactRef; record: RunnerScanArtifactRecord } | undefined;
    if (baseScanRef) {
      const storedScan = await readRunnerScanArtifact(artifactStore, baseScanRef, {
        repoDir: context.repoDir,
        targetBranch: baselineChecklist.targetBranch?.trim() || baseContract.policy.body.repo.targetBranch,
        baselineSha: baseContract.policy.body.repo.baselineSha,
      });
      if (!storedScan.ok) return { ok: false, reason: storedScan.reason === 'store-unavailable' ? 'store-unavailable' : 'receipt-unavailable' };
      baseScan = { ref: storedScan.ref, record: storedScan.record };
    }
    const recordedScanSources = [...(base.runnerScanSourceRefs as string[])].sort();
    if (canonicalDigest(recordedScanSources) !== canonicalDigest(baseScan ? [...baseScan.record.sourceRefs].sort() : [])) {
      return { ok: false, reason: 'invalid-contract' };
    }
    const baseSources = collectPlanningSourceRefs(baselineChecklist);
    if (baseScan) baseSources.push(`runnerScan:${baseScan.ref.sha256}`, ...baseScan.record.sourceRefs);
    const verifiedBase = await verifyPlanningPolicyApproval(artifactStore, baseContract, context, new Set(baseSources), baseScan ? {
      ref: baseScan.ref,
      context: { repoDir: context.repoDir, targetBranch: baselineChecklist.targetBranch?.trim() || baseContract.policy.body.repo.targetBranch, baselineSha: baseContract.policy.body.repo.baselineSha },
    } : undefined, depth + 1, baselineChecklist);
    if (!verifiedBase.ok || verifiedBase.receipt.id !== base.receiptId
      || canonicalDigest(verifiedBase.policy) !== canonicalDigest(baseContract.policy)) {
      return { ok: false, reason: verifiedBase.ok ? 'invalid-contract' : verifiedBase.reason };
    }
    verifiedInheritedSources = [...verifiedBase.policy.sourceRefs];
    baseDigest = baseContract.policy.ref.digest;
    const computedDelta = diffPlanningPolicies(baseContract.policy.body, policy.body);
    const storedDelta = artifact.delta;
    if (!exactPlainObject(storedDelta, ['baseDigest', 'candidateDigest', 'entries', 'digest'])
      || storedDelta.baseDigest !== baseDigest || storedDelta.candidateDigest !== policy.ref.digest
      || !Array.isArray(storedDelta.entries) || storedDelta.digest !== canonicalDigest(computedDelta)
      || canonicalDigest(storedDelta.entries) !== canonicalDigest(computedDelta)) return { ok: false, reason: 'invalid-contract' };
    deltaDigest = storedDelta.digest as string;
    }
  }
  const checklistEvidence = artifact.checklist;
  if (!exactPlainObject(checklistEvidence, ['baseDigest', 'candidateDigest', 'snapshot', 'entries', 'digest'])
    || typeof checklistEvidence.candidateDigest !== 'string' || !/^[a-f0-9]{64}$/.test(checklistEvidence.candidateDigest)
    || typeof checklistEvidence.digest !== 'string' || !/^[a-f0-9]{64}$/.test(checklistEvidence.digest)
    || !Array.isArray(checklistEvidence.entries)) return { ok: false, reason: 'invalid-contract' };
  const candidateChecklist = checklistEvidence.snapshot as unknown as PlanningChecklist;
  const expectedChecklistBaseDigest = baselineChecklistForDelta ? canonicalDigest(baselineChecklistForDelta) : null;
  const computedChecklistDelta = diffPlanningChecklistSupplements(baselineChecklistForDelta, candidateChecklist);
  const expectedChecklistEvidenceDigest = canonicalDigest({
    baseDigest: expectedChecklistBaseDigest,
    candidateDigest: canonicalDigest(candidateChecklist),
    entries: computedChecklistDelta,
  });
  if (!expectedChecklist || validatePlanningChecklist(expectedChecklist).length > 0
    || approvalChecklistDigest(expectedChecklist) !== approvalChecklistDigest(candidateChecklist)
    || validatePlanningChecklist(candidateChecklist).length > 0
    || candidateChecklist.manifest.repo.localPath !== context.repoDir
    || ((candidateChecklist.targetRepos || candidateChecklist.targetRepoPaths || policy.body.additionalRepos?.length)
      && validatePolicyCandidateForChecklist(policy.body, candidateChecklist, context.repoDir).length > 0)
    || checklistEvidence.baseDigest !== expectedChecklistBaseDigest
    || checklistEvidence.candidateDigest !== canonicalDigest(candidateChecklist)
    || canonicalDigest(checklistEvidence.entries) !== canonicalDigest(computedChecklistDelta)
    || checklistEvidence.digest !== expectedChecklistEvidenceDigest
    || !deltaDigest) return { ok: false, reason: 'invalid-contract' };
  if (baseDigest !== undefined && (deltaDigest === canonicalDigest([]) && computedChecklistDelta.length === 0)) {
    return { ok: false, reason: 'invalid-contract' };
  }
  deltaDigest = canonicalDigest({ policyDeltaDigest: deltaDigest, checklistDeltaDigest: checklistEvidence.digest });
  const confirmation = artifact.confirmation;
  if (!isPlainRecord(confirmation)) return { ok: false, reason: 'invalid-contract' };
  if (confirmation.kind === 'userQuestions') {
    if (!exactPlainObject(confirmation, ['kind']) || receipt.source !== 'userQuestions') return { ok: false, reason: 'invalid-contract' };
  } else if (confirmation.kind === 'userMessage') {
    const expectedPhrase = baseDigest === undefined ? '确认本次策略' : '确认本次策略补充';
    if (!exactPlainObject(confirmation, ['kind', 'sessionId', 'rpcId', 'messageId', 'callId', 'toolName', 'userSeq', 'callSeq', 'pendingCallSeq', 'phrase', 'textDigest'])
      || receipt.source !== 'userMessage' || confirmation.sessionId !== context.sessionId
      || typeof confirmation.rpcId !== 'string' || !confirmation.rpcId.trim()
      || typeof confirmation.messageId !== 'string' || !confirmation.messageId.trim()
      || typeof confirmation.callId !== 'string' || !confirmation.callId.trim()
      || confirmation.toolName !== 'planning_checklist_save'
      || !Number.isSafeInteger(confirmation.userSeq) || !Number.isSafeInteger(confirmation.callSeq) || !Number.isSafeInteger(confirmation.pendingCallSeq)
      || (confirmation.userSeq as number) <= (confirmation.pendingCallSeq as number)
      || (confirmation.callSeq as number) <= (confirmation.userSeq as number)
      || confirmation.phrase !== expectedPhrase || confirmation.textDigest !== canonicalDigest(expectedPhrase)) {
      return { ok: false, reason: 'invalid-contract' };
    }
  } else return { ok: false, reason: 'invalid-contract' };

  let runnerScanArtifact: { ref: ArtifactRef; record: RunnerScanArtifactRecord } | undefined;
  const effectiveSourceRefs = new Set([...allowedSourceRefs, ...verifiedInheritedSources]);
  if (expectedRunnerScan) {
    if (!approvalArtifactRef(artifact.runnerScanRef)
      || canonicalDigest(artifact.runnerScanRef) !== canonicalDigest(expectedRunnerScan.ref)
      || artifact.runnerScanDigest !== expectedRunnerScan.ref.sha256) return { ok: false, reason: 'invalid-contract' };
    const storedScan = await readRunnerScanArtifact(artifactStore, expectedRunnerScan.ref, expectedRunnerScan.context);
    if (!storedScan.ok) return { ok: false, reason: storedScan.reason === 'store-unavailable' ? 'store-unavailable' : 'receipt-unavailable' };
    runnerScanArtifact = { ref: storedScan.ref, record: storedScan.record };
    effectiveSourceRefs.add(`runnerScan:${storedScan.ref.sha256}`);
    for (const source of storedScan.record.sourceRefs) effectiveSourceRefs.add(source);
    if (!policy.sourceRefs.includes(`runnerScan:${storedScan.ref.sha256}`)
      || storedScan.record.sourceRefs.some(source => !policy.sourceRefs.includes(source))) return { ok: false, reason: 'invalid-contract' };
  } else if (artifact.runnerScanRef !== null || artifact.runnerScanDigest !== null) return { ok: false, reason: 'invalid-contract' };
  if (policy.sourceRefs.some(source => source !== receipt.id && !effectiveSourceRefs.has(source))) return { ok: false, reason: 'invalid-contract' };
  if (!deltaDigest) return { ok: false, reason: 'invalid-contract' };
  const verified = { ok: true as const, policy: structuredClone(policy), approvalVersion: 2 as const, deltaDigest,
    ...(runnerScanArtifact ? { runnerScanArtifact } : {}) };
  if (receipt.source === 'userMessage') return { ...verified, receipt: structuredClone(receipt) };
  return { ...verified, receipt: structuredClone(receipt) as ApprovalReceipt };
}

/** Reads the receipt through the injected abstraction and binds it to the exact policy, session, repository and source set. */
export async function verifyPlanningPolicyApproval(
  artifactStore: ContractArtifactStore | undefined,
  contract: unknown,
  context: { sessionId: string; repoDir: string },
  allowedSourceRefs: ReadonlySet<string>,
  expectedRunnerScan?: { ref: ArtifactRef; context: { repoDir: string; targetBranch?: string | null; baselineSha?: string | null } },
  depth = 0,
  expectedChecklist?: PlanningChecklist,
): Promise<{ ok: true; policy: Versioned<PolicyBody>; receipt: ApprovalReceipt; approvalVersion: 1 | 2; deltaDigest?: string; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord } } | { ok: true; policy: Versioned<PolicyBody>; receipt: Extract<PlanningPolicyReceipt, { source: 'userMessage' }>; approvalVersion: 2; deltaDigest: string; runnerScanArtifact?: { ref: ArtifactRef; record: RunnerScanArtifactRecord } } | { ok: false; reason: 'store-unavailable' | 'invalid-contract' | 'receipt-unavailable' }> {
  // Bound hostile/corrupt receipt chains without making ordinary repeated supplements stop after a dozen updates.
  if (depth > MAX_POLICY_DELTA_CHAIN_DEPTH) return { ok: false, reason: 'invalid-contract' };
  if (!artifactStore || typeof artifactStore.readJson !== 'function') return { ok: false, reason: 'store-unavailable' };
  if (!exactPlainObject(contract, ['version', 'policy', 'approvalRef']) || contract.version !== 2
    || !exactPlainObject(contract.policy, ['ref', 'body', 'previous', 'sourceRefs'])) return { ok: false, reason: 'invalid-contract' };
  const policy = contract.policy as unknown as Versioned<PolicyBody>;
  const ref = parseApprovalRef(contract.approvalRef);
  if (!ref || ref.complete !== true || ref.mediaType !== 'application/json'
    || !exactPlainObject(policy.ref, ['id', 'revision', 'digest']) || typeof policy.ref.id !== 'string'
    || !Number.isInteger(policy.ref.revision) || policy.ref.revision !== 1 || typeof policy.ref.digest !== 'string'
    || !validatePolicy(policy.body).ok || policy.body.repo.repoDir !== context.repoDir
    || policy.previous !== null || canonicalDigest(policy.body) !== policy.ref.digest
    || !Array.isArray(policy.sourceRefs) || policy.sourceRefs.some(source => typeof source !== 'string' || !source.trim())) {
    return { ok: false, reason: 'invalid-contract' };
  }
  let approvalArtifact: unknown;
  try { approvalArtifact = await artifactStore.readJson(ref); } catch { return { ok: false, reason: 'receipt-unavailable' }; }
  if (canonicalDigest(approvalArtifact) !== ref.sha256 || !isPlainRecord(approvalArtifact)) return { ok: false, reason: 'invalid-contract' };
  if (approvalArtifact.version === 2 && approvalArtifact.kind === 'planning-policy-delta-approval') {
    return verifyPlanningPolicyDeltaArtifact(artifactStore, approvalArtifact, policy, context, allowedSourceRefs, expectedRunnerScan, depth, expectedChecklist);
  }
  if (!exactPlainObject(approvalArtifact, ['version', 'kind', 'receipt', 'runnerScanRef', 'runnerScanDigest'])
    || approvalArtifact.version !== 1 || approvalArtifact.kind !== 'planning-policy-approval') return { ok: false, reason: 'invalid-contract' };
  let runnerScanArtifact: { ref: ArtifactRef; record: RunnerScanArtifactRecord } | undefined;
  const effectiveSourceRefs = new Set(allowedSourceRefs);
  if (expectedRunnerScan) {
    if (!approvalArtifactRef(approvalArtifact.runnerScanRef)
      || canonicalDigest(approvalArtifact.runnerScanRef) !== canonicalDigest(expectedRunnerScan.ref)
      || approvalArtifact.runnerScanDigest !== expectedRunnerScan.ref.sha256) return { ok: false, reason: 'invalid-contract' };
    const storedScan = await readRunnerScanArtifact(artifactStore, expectedRunnerScan.ref, expectedRunnerScan.context);
    if (!storedScan.ok) return { ok: false, reason: storedScan.reason === 'store-unavailable' ? 'store-unavailable' : 'receipt-unavailable' };
    runnerScanArtifact = { ref: storedScan.ref, record: storedScan.record };
    effectiveSourceRefs.add(`runnerScan:${storedScan.ref.sha256}`);
    for (const source of storedScan.record.sourceRefs) effectiveSourceRefs.add(source);
    if (!policy.sourceRefs.includes(`runnerScan:${storedScan.ref.sha256}`)
      || storedScan.record.sourceRefs.some(source => !policy.sourceRefs.includes(source))) return { ok: false, reason: 'invalid-contract' };
  } else if (approvalArtifact.runnerScanRef !== null || approvalArtifact.runnerScanDigest !== null) {
    return { ok: false, reason: 'invalid-contract' };
  }
  const receipt: unknown = approvalArtifact.receipt;
  if (!exactPlainObject(receipt, ['id', 'requestId', 'candidateDigest', 'context', 'decision', 'source', 'answeredAt'])
    || typeof receipt.id !== 'string' || !receipt.id.trim() || typeof receipt.requestId !== 'string' || !receipt.requestId.trim()
    || receipt.candidateDigest !== policy.ref.digest || receipt.decision !== 'approved' || receipt.source !== 'userQuestions'
    || typeof receipt.answeredAt !== 'number' || !Number.isFinite(receipt.answeredAt) || receipt.answeredAt < 0
    || !exactPlainObject(receipt.context, ['kind', 'sessionId', 'repoDir']) || receipt.context.kind !== 'planning'
    || receipt.context.sessionId !== context.sessionId || receipt.context.repoDir !== context.repoDir
    || !policy.sourceRefs.includes(receipt.id as string)
    || policy.sourceRefs.some(source => source !== receipt.id && !effectiveSourceRefs.has(source))) {
    return { ok: false, reason: 'invalid-contract' };
  }
  return { ok: true, policy: structuredClone(policy), receipt: structuredClone(receipt) as ApprovalReceipt, approvalVersion: 1, ...(runnerScanArtifact ? { runnerScanArtifact } : {}) };
}
/** One response, scoped to this immutable candidate; no approval token is retained. */
export async function requestTddPlanConfirmation(userQuestions: UserQuestionsLike | undefined, request: TddPlanConfirmationRequest, execution?: { agent?: unknown; signal?: AbortSignal }): Promise<TddPlanConfirmationResult> {
  if (!userQuestions) return { ok: false, reason: 'service-unavailable' };
  if (execution?.signal?.aborted) return { ok: false, reason: 'cancelled' };
  const checked = validateTddPlan(request.plan);
  if (!checked.ok) return { ok: false, reason: 'invalid-answer' };
  const plan = checked.value;
  const context = structuredClone(request.context);
  const planSha256 = tddPlanSha256(plan);
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(execution?.signal?.reason);
  execution?.signal?.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => { timedOut = true; controller.abort(new Error('TDD confirmation timed out')); }, 120_000);
    // Await the cooperative answerer through abort so its pending UI request is released before returning.
    const response = await userQuestions.ask({ agent: execution?.agent, signal: controller.signal, questions: [{ id: 'tdd-plan-approval', header: 'TDD 计划确认',
        question: '是否批准下面这一份精确的 TDD 计划？取消或超时后保持阻塞；请解决问题后重新发起确认。',
        detail: JSON.stringify({ plan, planSha256, context }, null, 2),
        options: [{ label: '批准本次修订' }, { label: '取消并保持阻塞' }],
      }] });
    if (controller.signal.aborted) return { ok: false, reason: timedOut ? 'timeout' : 'cancelled' };
    const answers = response?.answers;
    if (!Array.isArray(answers) || answers.length !== 1) return { ok: false, reason: 'invalid-answer' };
    const answer = answers[0];
    if (!answer || answer.id !== 'tdd-plan-approval' || !Array.isArray(answer.selected) || answer.selected.length !== 1) return { ok: false, reason: 'invalid-answer' };
    if (typeof answer.custom === 'string' && answer.custom.trim()) return { ok: false, reason: 'custom', userFeedback: answer.custom };
    if (answer.selected[0] === '取消并保持阻塞') return { ok: false, reason: 'declined' };
    if (answer.selected[0] !== '批准本次修订') return { ok: false, reason: 'invalid-answer' };
    return { ok: true, planSha256, context };
  } catch { return { ok: false, reason: controller.signal.aborted ? (timedOut ? 'timeout' : 'cancelled') : 'service-unavailable' }; }
  finally {
    if (timer) clearTimeout(timer);
    execution?.signal?.removeEventListener('abort', cancel);
  }
}
