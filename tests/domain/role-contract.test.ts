import { describe, it, expect } from 'vitest';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { validatePublicationDeliveryAgainstDescriptor } from '../../src/domain/role-contract.js';

type RoleContractModule = {
  DELIVERY_RULE_IDS?: readonly string[];
  describeRoleDelivery?: (role: string, context: unknown) => {
    itemCoverage: readonly unknown[];
    ruleIds: readonly string[];
    schema: Record<string, unknown>;
    examples: readonly unknown[];
  };
  validateV2RoleDelivery?: (role: string, payload: unknown, context: unknown) => string[];
};

const roleContractModules = (import.meta as ImportMeta & {
  glob: (pattern: string) => Record<string, () => Promise<unknown>>;
}).glob('../../src/domain/role-contract.ts');

async function loadRoleContract(): Promise<RoleContractModule | undefined> {
  const load = roleContractModules['../../src/domain/role-contract.ts'];
  if (!load) return undefined;
  return await load() as RoleContractModule;
}

function expectObjectSchemasClosed(schema: Record<string, unknown>): void {
  if (schema.type === 'object') expect(schema.additionalProperties).toBe(false);
  for (const value of Object.values(schema.properties as Record<string, Record<string, unknown>> | undefined ?? {})) {
    expectObjectSchemasClosed(value);
  }
  for (const key of ['items', 'oneOf', 'anyOf', 'allOf']) {
    const value = schema[key];
    if (Array.isArray(value)) {
      for (const branch of value) expectObjectSchemasClosed(branch as Record<string, unknown>);
    } else if (value && typeof value === 'object') {
      expectObjectSchemasClosed(value as Record<string, unknown>);
    }
  }
}

describe('role delivery descriptor', () => {
  it.each(['w2', 'w3'] as const)('checks %s delivery against its recorded publication receipt', phase => {
    const sourceRefs = [{ id: 'plan', revision: 1, digest: 'a'.repeat(64) }];
    const resultRef = { path: 'projects/receipt.md', sha256: 'b'.repeat(64), mediaType: 'text/markdown', complete: true };
    const record = {
      taskId: 'w-task', phase, sourceRefs, pagePath: 'projects/receipt.md',
      contentDigest: 'b'.repeat(64), result: resultRef,
    };
    const payload = {
      kb_url: 'https://kb.example.test/#/page/projects/receipt.md',
      page_path: record.pagePath,
      publication: { sourceRefs, contentDigest: record.contentDigest, resultRef },
    };
    expect(validatePublicationDeliveryAgainstDescriptor(phase, payload, record, 'w-task')).toEqual([]);
    expect(validatePublicationDeliveryAgainstDescriptor(phase, {
      ...payload, kb_url: 'https://kb.example.test/#/page/projects/other.md',
    }, record, 'w-task')).toContain('[contract-v2] publication receipt kb_url does not match the recorded page');
    expect(validatePublicationDeliveryAgainstDescriptor(phase, payload, null, 'w-task'))
      .toContain('[contract-v2] publication receipt is missing or bound to a different task or phase');
    expect(validatePublicationDeliveryAgainstDescriptor(phase, payload, { ...record, taskId: 'other' }, 'w-task'))
      .toContain('[contract-v2] publication receipt is missing or bound to a different task or phase');
    expect(validatePublicationDeliveryAgainstDescriptor(phase, payload, {
      ...record, phase: phase === 'w2' ? 'w3' : 'w2',
    }, 'w-task')).toContain('[contract-v2] publication receipt is missing or bound to a different task or phase');
    for (const [key, wrong] of [
      ['sourceRefs', []], ['contentDigest', 'c'.repeat(64)], ['resultRef', { ...resultRef, sha256: 'c'.repeat(64) }],
    ] as const) {
      const errors = validatePublicationDeliveryAgainstDescriptor(phase, {
        ...payload, publication: { ...payload.publication, [key]: wrong },
      }, record, 'w-task');
      expect(errors).toContain(`[contract-v2] publication receipt ${key} does not match the recorded publication`);
    }
  });

  it('keeps mixed D item requirements distinct and derives rule ids from the canonical list', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module).toBeDefined();
      if (!module) return;
      expect(module.describeRoleDelivery).toBeTypeOf('function');
      if (!module.describeRoleDelivery) return;

      const gapItem = {
        ...f.item,
        id: 'approved-gap-item',
        obligationIds: ['gap-obligation'],
        method: 'approved-gap' as const,
        runner: null,
        argv: [],
        gapId: 'approved-gap-1',
      };
      const descriptor = module.describeRoleDelivery('d', {
        phase: 'd', items: [f.item, gapItem], featurePushRequired: false,
      });

      expect(descriptor.itemCoverage).toEqual([
        {
          itemId: 'item-a', method: 'automated', obligationIds: ['obligation-a'], targetIds: ['target-a'],
          evidence: {
            redRunRef: 'optional', greenRunRef: 'system-appended-after-gate',
            analysisEvidenceRefs: 'required', approvedGapId: null, runRefsAllowed: true,
          },
        },
        {
          itemId: 'approved-gap-item', method: 'approved-gap', obligationIds: ['gap-obligation'], targetIds: ['target-a'],
          evidence: {
            redRunRef: 'not-applicable', greenRunRef: 'not-applicable',
            analysisEvidenceRefs: 'required', approvedGapId: 'approved-gap-1', runRefsAllowed: false,
          },
        },
      ]);
      expect(descriptor.ruleIds).toContain('plan-coverage');
      expect(descriptor.ruleIds).toContain('method-evidence');
      expect(descriptor.ruleIds).toContain('git-commit-real');
      expect(descriptor.ruleIds).toEqual(module.DELIVERY_RULE_IDS?.filter(id => descriptor.ruleIds.includes(id)));

      const schemaProperties = descriptor.schema.properties as Record<string, Record<string, unknown>>;
      const tddProperties = schemaProperties['tdd'].properties as Record<string, Record<string, unknown>>;
      const itemsSchema = tddProperties['items'].items as Record<string, unknown>;
      const itemBranches = itemsSchema.oneOf as Record<string, unknown>[];
      expect(itemBranches).toHaveLength(2);
      expect(tddProperties['items'].minItems).toBe(2);
      expect(tddProperties['items'].maxItems).toBe(2);
      const automatedProperties = itemBranches[0].properties as Record<string, unknown>;
      const automatedRequired = itemBranches[0].required as string[];
      expect(automatedRequired).not.toContain('redRunRef');
      expect(automatedRequired).not.toContain('greenRunRef');
      expect(automatedProperties['redRunRef']).toMatchObject({
        description: expect.stringContaining('unproven'),
      });
      expect(automatedProperties).toHaveProperty('greenRunRef');
      const gapProperties = itemBranches[1].properties as Record<string, unknown>;
      expect(gapProperties).not.toHaveProperty('redRunRef');
      expect(gapProperties).not.toHaveProperty('greenRunRef');
    } finally {
      await f.dispose();
    }
  });

  it('does not invent adopted items for an initial P descriptor', async () => {
    const module = await loadRoleContract();
    expect(module).toBeDefined();
    if (!module?.describeRoleDelivery) return;

    const descriptor = module.describeRoleDelivery('p', {
      phase: 'p', items: [], featurePushRequired: false,
    });
    expect(descriptor.itemCoverage).toEqual([]);
    expect(descriptor.ruleIds).toContain('plan-coverage');
  });

  it('adds the push rule only when the bound context requires feature push', async () => {
    const f = contractFixture();
    try {
    const module = await loadRoleContract();
    expect(module).toBeDefined();
    if (!module?.describeRoleDelivery) return;

    const optional = module.describeRoleDelivery('d', { phase: 'd', items: [f.item], featurePushRequired: false });
    const required = module.describeRoleDelivery('d', { phase: 'd', items: [f.item], featurePushRequired: true });
    expect(optional.ruleIds).not.toContain('push-when-required');
    expect(required.ruleIds).toContain('push-when-required');
    expect((optional.schema.required as string[])).not.toContain('push');
    expect((required.schema.required as string[])).toContain('push');
    } finally {
      await f.dispose();
    }
  });

  it('uses plan targets for PT and delivery targets for DT without requiring codeDigest on PT', async () => {
    const module = await loadRoleContract();
    expect(module).toBeDefined();
    if (!module?.describeRoleDelivery) return;

    const f = contractFixture();
    try {
    const pt = module.describeRoleDelivery('pt', { phase: 'pt', items: [f.item], featurePushRequired: false });
    const dt = module.describeRoleDelivery('dt', { phase: 'dt', items: [f.item], featurePushRequired: false });
    expect(pt.ruleIds).toContain('review-target-current');
    expect(JSON.stringify(pt.schema)).not.toContain('codeDigest');
    expect(JSON.stringify(dt.schema)).toContain('codeDigest');
    const w2 = module.describeRoleDelivery('w2', { phase: 'w2', items: [], featurePushRequired: false });
    const w3 = module.describeRoleDelivery('w3', { phase: 'w3', items: [], featurePushRequired: false });
    expect(w2.ruleIds).toContain('publication-receipt-matches');
    expect(w3.ruleIds).toContain('publication-receipt-matches');
    } finally {
      await f.dispose();
    }
  });

  it('provides applicable examples and closes unknown keys at every object schema', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module).toBeDefined();
      if (!module?.describeRoleDelivery) return;

      for (const role of ['p', 'pt', 'w2', 'd', 'dt', 'w3', 'v']) {
        const descriptor = module.describeRoleDelivery(role, { phase: role, items: role === 'p' ? [] : [f.item], featurePushRequired: false });
        expect(descriptor.examples.length).toBeGreaterThan(0);
        expectObjectSchemasClosed(descriptor.schema);
      }
    } finally {
      await f.dispose();
    }
  });

  it('rejects a role/phase mismatch instead of describing a different actor output', async () => {
    const module = await loadRoleContract();
    expect(module).toBeDefined();
    if (!module?.describeRoleDelivery) return;
    expect(() => module.describeRoleDelivery!('d', { phase: 'dt', items: [], featurePushRequired: false })).toThrow();
  });

  it('receives a mixed D delivery only when every bound item appears exactly once', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module?.validateV2RoleDelivery).toBeTypeOf('function');
      if (!module?.validateV2RoleDelivery) return;

      const gapItem = {
        ...f.item,
        id: 'approved-gap-item',
        obligationIds: ['gap-obligation'],
        method: 'approved-gap' as const,
        runner: null,
        argv: [],
        gapId: 'approved-gap-1',
      };
      const docsItem = {
        ...f.item,
        id: 'docs-item',
        obligationIds: ['docs-obligation'],
        method: 'docs-only' as const,
        runner: null,
        argv: [],
        gapId: null,
      };
      const context = { phase: 'd', items: [f.item, gapItem, docsItem], featurePushRequired: false };
      const automated = { itemId: 'item-a', selectedFiles: ['src/a.ts'], analysisEvidenceRefs: ['analysis-a'], redRunRef: 'run-red-a' };
      const gap = { itemId: 'approved-gap-item', selectedFiles: ['src/b.md'], analysisEvidenceRefs: ['analysis-gap'] };
      const docs = { itemId: 'docs-item', selectedFiles: ['docs/a.md'], analysisEvidenceRefs: ['analysis-docs'] };
      const envelope = (items: unknown[]) => ({
        changed_files: ['src/a.ts'], commit_hash: 'abcd1234', branch: 'feature/x', worktree_dir: '/ws',
        tdd: { items },
      });

      expect(module.validateV2RoleDelivery('d', envelope([automated, gap, docs]), context)).toEqual([]);
      expect(module.validateV2RoleDelivery('d', envelope([automated, docs]), context)).toContain('tdd.items missing planned item approved-gap-item');
      expect(module.validateV2RoleDelivery('d', envelope([automated, gap, docs, automated]), context)).toContain('tdd.items duplicates item item-a');
      expect(module.validateV2RoleDelivery('d', envelope([{ ...automated, itemId: 'unbound-item' }, gap, docs]), context)).toContain('tdd.items contains unbound item unbound-item');
    } finally {
      await f.dispose();
    }
  });

  it('requires evidence for conclusive PT results and a blocking issue for PT failure', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module?.validateV2RoleDelivery).toBeTypeOf('function');
      if (!module?.validateV2RoleDelivery) return;
      const context = {
        phase: 'pt',
        items: f.plan.body.items,
        featurePushRequired: false,
        currentTarget: {
          taskId: 'plan-producer', policyRef: f.policy.ref, planRef: f.plan.ref, codeDigest: null,
        },
      };
      const planReview = (verdict: 'pass' | 'fail' | 'needs-evidence', overrides: Record<string, unknown> = {}) => ({
        artifacts_path: '/workspace/openspec/changes/plan',
        review_evidence: {
          target: { kind: 'plan', taskId: 'plan-producer', policyRef: f.policy.ref, planRef: f.plan.ref },
          verdict,
          evidenceRefs: [],
          gaps: [],
          issues: [],
          ...overrides,
        },
        reviewPage: '/workspace/reviews/plan.md',
      });

      const unsupportedPass = module.validateV2RoleDelivery('pt', planReview('pass'), context);
      expect(unsupportedPass).toContain('[contract-v2] conclusive plan review requires at least one evidence reference');
      expect(module.validateV2RoleDelivery('pt', planReview('fail'), context))
        .toContain('[contract-v2] fail plan review requires at least one unresolved critical or high issue');
      expect(module.validateV2RoleDelivery('pt', planReview('needs-evidence'), context)).toEqual([]);
      expect(module.validateV2RoleDelivery('pt', planReview('pass', { evidenceRefs: ['evidence:plan-reviewed'] }), context)).toEqual([]);

      const incompleteBlockingIssue = {
        severity: 'high', title: 'Plan omits rollback', resolved: false,
      };
      const failWithIncompleteIssue = module.validateV2RoleDelivery('pt', planReview('fail', {
        evidenceRefs: ['evidence:plan-reviewed'], issues: [incompleteBlockingIssue],
      }), context);
      expect(failWithIncompleteIssue).toContain('[contract-v2] review_evidence.issues[0].location is required for an unresolved critical or high issue');
      expect(failWithIncompleteIssue).toContain('[contract-v2] review_evidence.issues[0].basis is required for an unresolved critical or high issue');
      expect(failWithIncompleteIssue).toContain('[contract-v2] review_evidence.issues[0].problem is required for an unresolved critical or high issue');
      expect(failWithIncompleteIssue).toContain('[contract-v2] review_evidence.issues[0].refs must identify at least one affected contract reference');

      const blockingIssue = {
        severity: 'critical', title: 'Plan omits rollback', location: 'plan.md:rollback',
        basis: 'approved policy requires rollback', problem: 'No rollback step is planned',
        refs: ['target:rollback'], resolved: false,
      };
      expect(module.validateV2RoleDelivery('pt', planReview('fail', {
        evidenceRefs: ['evidence:plan-reviewed'], issues: [blockingIssue],
      }), context)).toEqual([]);
    } finally {
      await f.dispose();
    }
  });

  it('validates every DT ReviewResult canonically even when reviewMode is a string', async () => {
    const module = await loadRoleContract();
    expect(module?.validateV2RoleDelivery).toBeTypeOf('function');
    if (!module?.validateV2RoleDelivery) return;

    const policyRef = { id: 'policy-current', revision: 1, digest: 'a'.repeat(64) };
    const planRef = { id: 'plan-current', revision: 1, digest: 'b'.repeat(64) };
    const context = {
      phase: 'dt',
      items: [{
        id: 'item-current', obligationIds: ['obligation-current'], targetIds: ['target-current'],
        method: 'automated' as const, layer: 'unit', runner: 'vitest', argv: ['npm', 'test'],
        cwd: '.', sourceRefs: ['source-current'], selection: { kind: 'files' as const, values: ['test.ts'] },
        expectedAssertions: ['works'], evidenceRequirements: ['evidence'], gapId: null,
      }],
      featurePushRequired: false,
      currentTarget: { taskId: 'delivery-current', policyRef, planRef, codeDigest: 'c'.repeat(64) },
    };
    const unsupported = {
      target: { kind: 'delivery', taskId: 'delivery-current', policyRef, planRef, codeDigest: 'c'.repeat(64) },
      verdict: 'pass', acceptance: 'accepted', evidenceRefs: [], gaps: [], issues: [],
    };
    const stringMode = { review_evidence: unsupported, reviewMode: 'direct' };
    const objectMode = {
      review_evidence: unsupported,
      reviewMode: { actual: 'direct', engineStatus: 'unavailable', evidenceRefs: ['evidence:engine'] },
    };

    const stringErrors = module.validateV2RoleDelivery('dt', stringMode, context);
    const objectErrors = module.validateV2RoleDelivery('dt', objectMode, context);
    expect(stringErrors).toContain('a conclusive review result requires at least one evidence reference');
    expect(objectErrors).toContain('a conclusive review result requires at least one evidence reference');

    const supported = { ...unsupported, evidenceRefs: ['evidence:source-snapshot'] };
    expect(module.validateV2RoleDelivery('dt', { ...stringMode, review_evidence: supported }, context)).toEqual([]);
    expect(module.validateV2RoleDelivery('dt', {
      ...objectMode,
      review_evidence: supported,
      reviewMode: { ...objectMode.reviewMode, evidenceRefs: ['evidence:source-snapshot'] },
    }, context)).toEqual([]);
  });

  it('enforces item-bound run fields without letting an approved gap stand in for an automated item', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module?.validateV2RoleDelivery).toBeTypeOf('function');
      if (!module?.validateV2RoleDelivery) return;
      const gapItem = {
        ...f.item,
        id: 'approved-gap-item',
        obligationIds: ['gap-obligation'],
        method: 'approved-gap' as const,
        runner: null,
        argv: [],
        gapId: 'approved-gap-1',
      };
      const docsItem = {
        ...f.item,
        id: 'docs-item',
        obligationIds: ['docs-obligation'],
        method: 'docs-only' as const,
        runner: null,
        argv: [],
        gapId: null,
      };
      const context = { phase: 'd', items: [f.item, gapItem, docsItem], featurePushRequired: false };
      const envelope = (items: unknown[]) => ({
        changed_files: ['src/a.ts'], commit_hash: 'abcd1234', branch: 'feature/x', worktree_dir: '/ws', tdd: { items },
      });
      const autoMissingRed = { itemId: 'item-a', selectedFiles: ['src/a.ts'], analysisEvidenceRefs: ['analysis-a'] };
      const gapWithoutRun = { itemId: 'approved-gap-item', selectedFiles: ['src/b.md'], analysisEvidenceRefs: ['analysis-gap'] };
      const gapWithRun = { itemId: 'approved-gap-item', selectedFiles: ['src/b.md'], analysisEvidenceRefs: ['analysis-gap'], redRunRef: 'run-wrong' };
      const docsWithoutRun = { itemId: 'docs-item', selectedFiles: ['docs/a.md'], analysisEvidenceRefs: ['analysis-docs'] };

      expect(module.validateV2RoleDelivery('d', envelope([autoMissingRed, gapWithoutRun, docsWithoutRun]), context)).toEqual([]);
      const blankRedRunErrors = module.validateV2RoleDelivery('d', envelope([{ ...autoMissingRed, redRunRef: '' }, gapWithoutRun, docsWithoutRun]), context);
      expect(blankRedRunErrors).toContain('delivery.tdd.items[0] must match exactly one allowed shape');
      // The oneOf summary alone hides which key or branch was wrong, so the
      // concrete branch diagnostics must travel with it.
      expect(blankRedRunErrors.join('\n')).toContain('redRunRef');
      // A payload that names the item with the wrong key must say which key is
      // required and which one is not allowed, not only that no shape matched.
      const { itemId, ...withoutItemId } = autoMissingRed;
      const wrongKeyErrors = module.validateV2RoleDelivery('d', envelope([
        { ...withoutItemId, id: itemId, redRunRef: 'run-red-a' }, gapWithoutRun, docsWithoutRun,
      ]), context);
      expect(wrongKeyErrors).toContain('delivery.tdd.items[0] must match exactly one allowed shape');
      expect(wrongKeyErrors.join('\n')).toContain('itemId');
      expect(wrongKeyErrors.join('\n')).toContain('not allowed');
      expect(module.validateV2RoleDelivery('d', envelope([{ ...autoMissingRed, redRunRef: 'run-red-a' }, gapWithRun, docsWithoutRun]), context)).toContain('tdd.items[1] must not include run refs for approved-gap item approved-gap-item');
      expect(module.validateV2RoleDelivery('d', envelope([{ ...autoMissingRed, redRunRef: 'run-red-a' }, gapWithoutRun, { ...docsWithoutRun, greenRunRef: 'run-wrong' }]), context)).toContain('tdd.items[2] must not include run refs for docs-only item docs-item');

      const noAnalysis = envelope([
        { ...autoMissingRed, redRunRef: 'run-red-a', analysisEvidenceRefs: [] },
        { ...gapWithoutRun, analysisEvidenceRefs: ['   '] },
        { ...docsWithoutRun, analysisEvidenceRefs: [''] },
      ]);
      const analysisErrors = module.validateV2RoleDelivery('d', noAnalysis, context);
      expect(analysisErrors).toContain('tdd.items[0].analysisEvidenceRefs requires a nonblank reference');
      expect(analysisErrors).toContain('tdd.items[1].analysisEvidenceRefs requires a nonblank reference');
      expect(analysisErrors).toContain('tdd.items[2].analysisEvidenceRefs requires a nonblank reference');

      expect(module.validateV2RoleDelivery('d', { ...envelope([{ ...autoMissingRed, redRunRef: 'run-red-a' }, gapWithoutRun, docsWithoutRun]), untrusted: true }, context)).toContain('delivery.untrusted is not allowed');
      expect(module.validateV2RoleDelivery('d', envelope([{ ...autoMissingRed, redRunRef: 'run-red-a', untrusted: true }, gapWithoutRun, docsWithoutRun]), context)).toContain('delivery.tdd.items[0] must match exactly one allowed shape');
    } finally {
      await f.dispose();
    }
  });

  it('allows empty current items only for P and rejects empty D/DT plans', async () => {
    const f = contractFixture();
    try {
      const module = await loadRoleContract();
      expect(module?.describeRoleDelivery).toBeTypeOf('function');
      expect(module?.validateV2RoleDelivery).toBeTypeOf('function');
      if (!module?.describeRoleDelivery || !module.validateV2RoleDelivery) return;
      const describe = module.describeRoleDelivery!;
      const validate = module.validateV2RoleDelivery!;

      const p = describe('p', { phase: 'p', items: [], featurePushRequired: false });
      expect(p.itemCoverage).toEqual([]);
      expect(p.ruleIds).toContain('plan-coverage');
      const dContext = { phase: 'd', items: [], featurePushRequired: false };
      const dtContext = { phase: 'dt', items: [], featurePushRequired: false };
      expect(() => describe('d', dContext)).toThrow(/non-empty current plan items/);
      expect(() => describe('dt', dtContext)).toThrow(/non-empty current plan items/);
      expect(validate('d', { changed_files: [], commit_hash: 'abcd1234', branch: 'feature/x', worktree_dir: '/ws', tdd: { items: [] } }, dContext).join('\n')).toContain('D/DT delivery requires non-empty current plan items');
      expect(validate('dt', {}, dtContext).join('\n')).toContain('D/DT delivery requires non-empty current plan items');

      const d = describe('d', { phase: 'd', items: [f.item], featurePushRequired: false });
      const dt = describe('dt', { phase: 'dt', items: [f.item], featurePushRequired: false });
      expect(d.ruleIds).toContain('plan-coverage');
      expect(dt.ruleIds).toContain('plan-coverage');
    } finally {
      await f.dispose();
    }
  });
});
