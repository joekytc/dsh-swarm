import { requestTddPlanConfirmation, type UserQuestionsLike } from '../services/tdd-plan-confirmation.js';
import { tddPlanSha256, validateTddPlan } from '../domain/tdd-plan.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { type JsonValue } from '@deepseek-ai/dsh-util-values';
import { KanbanService } from '../domain/kanban-service.js';
import { can } from '../domain/permissions.js';
import type { BoardState, SpecCardSections } from '../domain/types.js';
import type { GetToolCaller, ToolCaller, ToolExecContext } from './tool-caller.js';
import { preflightTddPlan, type TddPlanPreflightResult } from '../services/tdd-plan-preflight.js';
import { resolveApprovedRepoBindings } from '../domain/contract-policy.js';

function guard(action: Parameters<typeof can>[0], caller: ToolCaller) {
  if (!can(action, caller.actor, null)) throw new Error('permission denied: ' + action);
}

/** 逐字段校验 spec card sections：数组进 string 段（如 testing）会在下游 .trim() 崩溃；
 *  非对象（双重编码字符串）先报真因，不产生六字段误导性 undefined 墙。 */
function validateSections(sections: unknown): string[] {
  const errors: string[] = [];
  if (sections !== undefined && (typeof sections !== 'object' || Array.isArray(sections))) {
    return [`sections must be a JSON object (got ${Array.isArray(sections) ? 'array' : typeof sections}) — pass the object itself, never a JSON-encoded string`];
  }
  const s = (sections ?? {}) as Record<string, unknown>;
  const strFields: Array<[string, 'problem' | 'solution' | 'testing' | 'out_of_scope']> = [
    ['problem', 'problem'], ['solution', 'solution'], ['testing', 'testing'], ['out_of_scope', 'out_of_scope'],
  ];
  for (const [, key] of strFields) {
    if (typeof s[key] !== 'string') errors.push(`sections.${key} must be a string (got: ${JSON.stringify(s[key])})`);
  }
  const arrFields: Array<[string, 'user_stories' | 'impl_decisions']> = [['user_stories', 'user_stories'], ['impl_decisions', 'impl_decisions']];
  for (const [, key] of arrFields) {
    if (!Array.isArray(s[key])) errors.push(`sections.${key} must be an array`);
    else if (s[key]!.some((v) => typeof v !== 'string')) errors.push(`sections.${key} must be string[]`);
  }
  return errors;
}

/**
 * TDD preflight scans the approved primary repository (the active policy's
 * RepoBinding); a chain without an active policy falls back to the spec card
 * workspace.
 */
function primaryRepoDir(state: BoardState, chainId: string, fallback: string): string {
  const active = state.contracts?.active.get(chainId);
  const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
  return policy?.body.repo.repoDir ?? fallback;
}

function resolveBaselineBranch(state: BoardState, chainId: string, card: { baselineRef?: string | null; targetBranch: string | null }): string | null {
  const active = state.contracts?.active.get(chainId);
  const policy = active ? state.contracts?.policies.get(`${active.policyRef.id}:${active.policyRef.revision}`) : undefined;
  return policy?.body.repo.baseBranch ?? card.baselineRef ?? card.targetBranch ?? null;
}

type SpecCardPreflightTarget = { repoDir: string; baseBranch: string | null; baseline?: { ref: string; sha: string } };

function approvedPreflightTargets(state: BoardState, chainId: string, card: { baselineRef?: string | null; baselineSha?: string | null; targetBranch: string | null }, fallback: string): SpecCardPreflightTarget[] {
  const bindings = resolveApprovedRepoBindings(state, chainId);
  if (bindings.length <= 1) return [{ repoDir: primaryRepoDir(state, chainId, fallback), baseBranch: resolveBaselineBranch(state, chainId, card), baseline: card.baselineSha && card.baselineRef ? { ref: card.baselineRef, sha: card.baselineSha } : undefined }];
  return bindings.map((binding, index) => ({
    repoDir: binding.repoDir,
    baseBranch: binding.baseBranch?.trim() ?? binding.targetBranch.trim(),
    baseline: index === 0 && card.baselineSha && card.baselineRef
      ? { ref: card.baselineRef, sha: card.baselineSha }
      : binding.baselineSha ? { ref: binding.baseBranch?.trim() ?? binding.targetBranch.trim(), sha: binding.baselineSha } : undefined,
  }));
}

async function runSpecCardPreflights(
  state: BoardState, chainId: string, card: { baselineRef?: string | null; baselineSha?: string | null; targetBranch: string | null }, fallback: string,
  tddPlan: unknown, run: typeof preflightTddPlan,
): Promise<Array<{ repoDir: string; result: TddPlanPreflightResult }>> {
  const results: Array<{ repoDir: string; result: TddPlanPreflightResult }> = [];
  for (const target of approvedPreflightTargets(state, chainId, card, fallback)) {
    const result = await run(target.repoDir, target.baseBranch, tddPlan, target.baseline);
    if (!result.ok) {
      const unavailableAllowed = (tddPlan as { mode?: string } | null)?.mode === 'unavailable' && result.code === 'tdd-runner-undetermined' && result.scan?.complete === true;
      if (!unavailableAllowed) {
        if (result.code === 'tdd-scan-incomplete') throw new Error(`[tdd-scan-incomplete] ${target.repoDir}: ${result.reason}. Scan: ${JSON.stringify(result.scan)}. Resolve read/enumeration failures and retry; this result cannot be confirmed.`);
        throw new Error(`[tdd-plan-preflight] ${target.repoDir}: ${result.code ?? 'failed'} — ${result.reason}. Provide a runnable plan for every approved repository and retry; this card was not amended.`);
      }
    }
    results.push({ repoDir: target.repoDir, result });
  }
  return results;
}

/** 规格卡工具工厂：主会话（human）专属——编辑/批准仅 human；查看任意角色可读。 */
export function buildSpecCardTools(
  service: KanbanService,
  getCaller: GetToolCaller,
  runTddPreflight: typeof preflightTddPlan = preflightTddPlan,
  userQuestions?: UserQuestionsLike,
) {
  return [
    defineTool({
      name: 'spec_card_view',
      description: 'View a spec card. For an approved card in the current chain, planningChecklist includes the confirmed requirements, sources, decisions and test facts.',
      parameters: { cardId: { type: 'string', required: true, description: 'Spec card id (sc_xxx)' } },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { cardId: string }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        const state = await service.snapshot();
        const card = state.specCards.get(args.cardId);
        if (!card) throw new Error('unknown spec card: ' + args.cardId);
        const currentTask = caller.boundTaskId ? state.tasks.get(caller.boundTaskId) : undefined;
        const planningChecklist = caller.actor === 'human' || currentTask?.chainId === card.chainId
          ? await service.readApprovedPlanningChecklist(card) : undefined;
        return (planningChecklist ? { ...card, planningChecklist } : card) as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'spec_card_edit',
      description: 'Edit a draft spec card sections (human only).',
      parameters: {
        cardId: { type: 'string', required: true },
        // 官方 object schema（2026-09-21）：{type:'json'} 不约束，双重编码字符串穿透 validateSections
        // 产出六字段误导性 undefined 墙；open object 运行时拦字符串。
        sections: { type: 'object', required: true, additionalProperties: true, description: 'Six-section spec card body (object with problem/solution/testing/out_of_scope strings + user_stories/impl_decisions string arrays). Pass the object itself — never a JSON-encoded string.' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { cardId: string; sections: JsonValue }, exec?: ToolExecContext) {
        const errs = validateSections(args.sections);
        if (errs.length > 0) throw new Error('invalid spec card sections: ' + errs.join('; '));
        const caller = getCaller(exec);
        guard('spec-edit', caller);
        const card = await service.editSpecCard(args.cardId, args.sections as unknown as SpecCardSections, caller.actor);
        return card as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'spec_card_approve',
      description: 'Approve a spec card and move its chain to executing (human only).',
      parameters: { cardId: { type: 'string', required: true } },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { cardId: string }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('spec-approve', caller);
        const card = await service.approveSpecCard(args.cardId, caller.actor);
        return card as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'spec_card_tdd_preflight',
      description: 'Read-only check of a proposed TDD plan against the approved card baseline. Main session only. Run this first, show the evidence/scope/dependency impact to the user, and wait for explicit confirmation before amending the plan.',
      parameters: {
        cardId: { type: 'string', required: true },
        tddPlan: { type: 'object', required: true, additionalProperties: true, description: 'Proposed TddPlan v1 to inspect; this tool does not save it.' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { cardId: string; tddPlan: unknown }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('spec-edit', caller);
        const state = await service.snapshot();
        const card = state.specCards.get(args.cardId);
        if (!card) throw new Error('unknown spec card: ' + args.cardId);
        const chain = state.chains.get(card.chainId);
        if (!chain?.workspaceDir) throw new Error('TDD preflight requires the spec card target workspace');
        const perRepo = await runSpecCardPreflights(state, card.chainId, card, chain.workspaceDir, args.tddPlan, runTddPreflight);
        const result = perRepo[0]!.result;
        return { ...result, cardId: card.id, currentRevision: card.tddPlanRevision ?? 0,
          perRepo: perRepo.map(entry => ({ repoDir: entry.repoDir, ok: entry.result.ok,
            code: entry.result.ok ? null : entry.result.code ?? null,
            reason: entry.result.ok ? null : entry.result.reason ?? null })) } as unknown as JsonValue;
      },
    }),
    defineTool({
      name: 'spec_card_amend_tdd_plan',
      description: 'Preflight a candidate TDD plan and request a real scoped userQuestions approval showing its exact plan, fingerprint and card revision. Apply an audited revision only after approval and unchanged rechecks. May resume the matching blocked D task.',
      parameters: {
        cardId: { type: 'string', required: true },
        expectedRevision: { type: 'number', required: true },
        tddPlan: { type: 'object', required: true, additionalProperties: true },
        reason: { type: 'string', required: true, description: 'Short reason for the revision.' },
        resumeTaskId: { type: 'string', description: 'Optional blocked D(execute) task for this card; can resume only a TDD plan-review or exhausted TDD gate block.' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args: { cardId: string; expectedRevision: number; tddPlan: unknown; reason: string; resumeTaskId?: string }, exec?: ToolExecContext) {
        const caller = getCaller(exec);
        guard('spec-edit', caller);
        const state = await service.snapshot();
        const card = state.specCards.get(args.cardId);
        if (!card) throw new Error('unknown spec card: ' + args.cardId);
        const chain = state.chains.get(card.chainId);
        if (!chain?.workspaceDir) throw new Error('TDD plan amendment requires the spec card target workspace');
        const baseline = card.baselineSha && card.baselineRef
          ? { ref: card.baselineRef, sha: card.baselineSha }
          : undefined;
        if (card.status !== 'approved' || (card.tddPlanRevision ?? 0) !== args.expectedRevision || chain.specCardId !== card.id || chain.status !== 'executing') throw new Error('stale or unapproved TDD card context');
        const checked = validateTddPlan(args.tddPlan);
        if (!checked.ok) throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
        const perRepoPreflight = await runSpecCardPreflights(state, card.chainId, card, chain.workspaceDir, args.tddPlan, runTddPreflight);
        const preflight: TddPlanPreflightResult = perRepoPreflight[0]!.result;
        if (checked.value.mode === 'unavailable' && preflight.ok) throw new Error('unavailable requires a complete unresolved scan before UI approval');
        if (!args.reason.trim()) throw new Error('TDD plan amendment reason required');
        const approval = await requestTddPlanConfirmation(userQuestions, { plan: checked.value, context: {
          kind: 'spec-card', chainId: chain.id, specCardId: card.id, revision: args.expectedRevision,
          // The UI detail includes complete repository evidence for unavailable candidates.
          ...(!preflight.ok ? { repoDir: chain.workspaceDir, evidence: preflight.evidence, scan: preflight.scan } : {}),
        } }, exec);
        if (!approval.ok) throw new Error(`[${approval.reason}] TDD approval failed; retry the UI confirmation.`);
        const assertApprovedContext = async () => {
          const fresh = await service.snapshot();
          const revalidated = validateTddPlan(args.tddPlan);
          if (!revalidated.ok || JSON.stringify(fresh.specCards.get(card.id)) !== JSON.stringify(card) || JSON.stringify(fresh.chains.get(chain.id)) !== JSON.stringify(chain) || approval.planSha256 !== tddPlanSha256(revalidated.value)) {
            throw new Error('TDD card context or plan changed after approval; rerun confirmation');
          }
          exec?.signal?.throwIfAborted();
        };
        await assertApprovedContext();
        const perRepoRecheck = await runSpecCardPreflights(state, card.chainId, card, chain.workspaceDir, args.tddPlan, runTddPreflight);
        if (perRepoRecheck.length !== perRepoPreflight.length || perRepoRecheck.some((entry, index) => entry.repoDir !== perRepoPreflight[index]!.repoDir || JSON.stringify(entry.result) !== JSON.stringify(perRepoPreflight[index]!.result))) throw new Error('TDD preflight changed after approval; rerun confirmation');
        await assertApprovedContext();
        const amended = await service.amendSpecCardTddPlan(
          card.id, args.expectedRevision, args.tddPlan, args.reason.trim(), caller.actor,
          { resumeTaskId: args.resumeTaskId, expectedContext: { card, chain }, approval: { source: 'userQuestions', chainId: chain.id, specCardId: card.id, revision: args.expectedRevision, planSha256: approval.planSha256 } },
        );
        const resumedTask = args.resumeTaskId ? (await service.snapshot()).tasks.get(args.resumeTaskId) ?? null : null;
        return { card: amended, resumedTask } as unknown as JsonValue;
      },
    }),
  ];
}
