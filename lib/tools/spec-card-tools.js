import { requestTddPlanConfirmation } from '../services/tdd-plan-confirmation.js';
import { tddPlanSha256, validateTddPlan } from '../domain/tdd-plan.js';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {} from '@deepseek-ai/dsh-util-values';
import { KanbanService } from '../domain/kanban-service.js';
import { can } from '../domain/permissions.js';
import { preflightTddPlan } from '../services/tdd-plan-preflight.js';
function guard(action, caller) {
    if (!can(action, caller.actor, null))
        throw new Error('permission denied: ' + action);
}
/** 逐字段校验 spec card sections：数组进 string 段（如 testing）会在下游 .trim() 崩溃；
 *  非对象（双重编码字符串）先报真因，不产生六字段误导性 undefined 墙。 */
function validateSections(sections) {
    const errors = [];
    if (sections !== undefined && (typeof sections !== 'object' || Array.isArray(sections))) {
        return [`sections must be a JSON object (got ${Array.isArray(sections) ? 'array' : typeof sections}) — pass the object itself, never a JSON-encoded string`];
    }
    const s = (sections ?? {});
    const strFields = [
        ['problem', 'problem'], ['solution', 'solution'], ['testing', 'testing'], ['out_of_scope', 'out_of_scope'],
    ];
    for (const [, key] of strFields) {
        if (typeof s[key] !== 'string')
            errors.push(`sections.${key} must be a string (got: ${JSON.stringify(s[key])})`);
    }
    const arrFields = [['user_stories', 'user_stories'], ['impl_decisions', 'impl_decisions']];
    for (const [, key] of arrFields) {
        if (!Array.isArray(s[key]))
            errors.push(`sections.${key} must be an array`);
        else if (s[key].some((v) => typeof v !== 'string'))
            errors.push(`sections.${key} must be string[]`);
    }
    return errors;
}
/** 规格卡工具工厂：主会话（human）专属——编辑/批准仅 human；查看任意角色可读。 */
export function buildSpecCardTools(service, getCaller, runTddPreflight = preflightTddPlan, userQuestions) {
    return [
        defineTool({
            name: 'spec_card_view',
            description: 'View a spec card. For an approved card in the current chain, planningChecklist includes the confirmed requirements, sources, decisions and test facts.',
            parameters: { cardId: { type: 'string', required: true, description: 'Spec card id (sc_xxx)' } },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                const state = await service.snapshot();
                const card = state.specCards.get(args.cardId);
                if (!card)
                    throw new Error('unknown spec card: ' + args.cardId);
                const currentTask = caller.boundTaskId ? state.tasks.get(caller.boundTaskId) : undefined;
                const planningChecklist = caller.actor === 'human' || currentTask?.chainId === card.chainId
                    ? await service.readApprovedPlanningChecklist(card) : undefined;
                return (planningChecklist ? { ...card, planningChecklist } : card);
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
            async execute(args, exec) {
                const errs = validateSections(args.sections);
                if (errs.length > 0)
                    throw new Error('invalid spec card sections: ' + errs.join('; '));
                const caller = getCaller(exec);
                guard('spec-edit', caller);
                const card = await service.editSpecCard(args.cardId, args.sections, caller.actor);
                return card;
            },
        }),
        defineTool({
            name: 'spec_card_approve',
            description: 'Approve a spec card and move its chain to executing (human only).',
            parameters: { cardId: { type: 'string', required: true } },
            output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('spec-approve', caller);
                const card = await service.approveSpecCard(args.cardId, caller.actor);
                return card;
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
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('spec-edit', caller);
                const state = await service.snapshot();
                const card = state.specCards.get(args.cardId);
                if (!card)
                    throw new Error('unknown spec card: ' + args.cardId);
                const chain = state.chains.get(card.chainId);
                if (!chain?.workspaceDir)
                    throw new Error('TDD preflight requires the spec card target workspace');
                const baseline = card.baselineSha && card.baselineRef
                    ? { ref: card.baselineRef, sha: card.baselineSha }
                    : undefined;
                const result = await runTddPreflight(chain.workspaceDir, card.targetBranch ?? null, args.tddPlan, baseline);
                return { ...result, cardId: card.id, currentRevision: card.tddPlanRevision ?? 0 };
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
            async execute(args, exec) {
                const caller = getCaller(exec);
                guard('spec-edit', caller);
                const state = await service.snapshot();
                const card = state.specCards.get(args.cardId);
                if (!card)
                    throw new Error('unknown spec card: ' + args.cardId);
                const chain = state.chains.get(card.chainId);
                if (!chain?.workspaceDir)
                    throw new Error('TDD plan amendment requires the spec card target workspace');
                const baseline = card.baselineSha && card.baselineRef
                    ? { ref: card.baselineRef, sha: card.baselineSha }
                    : undefined;
                if (card.status !== 'approved' || (card.tddPlanRevision ?? 0) !== args.expectedRevision || chain.specCardId !== card.id || chain.status !== 'executing')
                    throw new Error('stale or unapproved TDD card context');
                const checked = validateTddPlan(args.tddPlan);
                if (!checked.ok)
                    throw new Error('invalid tdd plan: ' + checked.errors.join('; '));
                const preflight = await runTddPreflight(chain.workspaceDir, card.targetBranch ?? null, args.tddPlan, baseline);
                if (checked.value.mode === 'unavailable' && preflight.ok)
                    throw new Error('unavailable requires a complete unresolved scan before UI approval');
                if (!preflight.ok && preflight.code === 'tdd-scan-incomplete')
                    throw new Error(`[tdd-scan-incomplete] ${preflight.reason}. Scan: ${JSON.stringify(preflight.scan)}. Resolve read/enumeration failures and retry; this result cannot be confirmed.`);
                if (!preflight.ok && !(checked.value.mode === 'unavailable' && preflight.code === 'tdd-runner-undetermined' && preflight.scan?.complete === true))
                    throw new Error(`TDD plan amendment rejected by preflight [${preflight.code}]: ${preflight.reason}`);
                if (!args.reason.trim())
                    throw new Error('TDD plan amendment reason required');
                const approval = await requestTddPlanConfirmation(userQuestions, { plan: checked.value, context: {
                        kind: 'spec-card', chainId: chain.id, specCardId: card.id, revision: args.expectedRevision,
                        // The UI detail includes complete repository evidence for unavailable candidates.
                        ...(!preflight.ok ? { repoDir: chain.workspaceDir, evidence: preflight.evidence, scan: preflight.scan } : {}),
                    } }, exec);
                if (!approval.ok)
                    throw new Error(`[${approval.reason}] TDD approval failed; retry the UI confirmation.`);
                const assertApprovedContext = async () => {
                    const fresh = await service.snapshot();
                    const revalidated = validateTddPlan(args.tddPlan);
                    if (!revalidated.ok || JSON.stringify(fresh.specCards.get(card.id)) !== JSON.stringify(card) || JSON.stringify(fresh.chains.get(chain.id)) !== JSON.stringify(chain) || approval.planSha256 !== tddPlanSha256(revalidated.value)) {
                        throw new Error('TDD card context or plan changed after approval; rerun confirmation');
                    }
                    exec?.signal?.throwIfAborted();
                };
                await assertApprovedContext();
                const recheck = await runTddPreflight(chain.workspaceDir, card.targetBranch ?? null, args.tddPlan, baseline);
                if (JSON.stringify(recheck) !== JSON.stringify(preflight))
                    throw new Error('TDD preflight changed after approval; rerun confirmation');
                await assertApprovedContext();
                const amended = await service.amendSpecCardTddPlan(card.id, args.expectedRevision, args.tddPlan, args.reason.trim(), caller.actor, { resumeTaskId: args.resumeTaskId, expectedContext: { card, chain }, approval: { source: 'userQuestions', chainId: chain.id, specCardId: card.id, revision: args.expectedRevision, planSha256: approval.planSha256 } });
                const resumedTask = args.resumeTaskId ? (await service.snapshot()).tasks.get(args.resumeTaskId) ?? null : null;
                return { card: amended, resumedTask };
            },
        }),
    ];
}
