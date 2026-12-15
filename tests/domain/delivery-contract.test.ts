import { describe, it, expect } from 'vitest';
import { requiredDeliveryKeys, missingDeliveryKeys, missingParentDelivery, missingChecklistContractKeys } from '../../src/domain/delivery-contract.js';
import * as deliveryContractModule from '../../src/domain/delivery-contract.js';
import { KB_PAGE_NAMESPACES_HINT } from '../../src/wiki/page-path.js';
import type { BoardState, Chain, Task } from '../../src/domain/types.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { contractDeliveryFixture } from '../helpers/contract-delivery-fixture.js';

const task = (id: string, assignee: Task['assignee'], mode: Task['mode']): Task => ({
  id, chainId: 'ch_1', title: 'x', body: '', assignee, status: 'done', mode, priority: 1,
  parents: [], children: [], createdBy: 'v', attempts: 0, heartbeats: [], sessionId: 'kbn-' + id,
  reworkOfTaskId: null, resumeSessionId: null, reviewAttempt: 0, reviewStatus: 'not-required',
});

describe('delivery-contract (R20 上游对下游负责)', () => {
  it('w:kb requires kb_url + page_path (both non-empty)', () => {
    expect(missingDeliveryKeys('w', 'kb', { summary: 's', metadata: { kb_url: 'http://x' }, completedAt: 0 })).toEqual(['page_path']);
    expect(missingDeliveryKeys('w', 'kb', { summary: 's', metadata: { kb_url: 'http://x', page_path: '/kb/1' }, completedAt: 0 })).toEqual([]);
  });

  it('Q4: 提供 kbUrlBase 时，kb_url host 前缀不符 → 缺失（防 LLM 手写错域名）', () => {
    const base = 'http://kb.example.local:3000';
    const ok = { summary: 's', metadata: { kb_url: base + '/#/page/projects/repo/ch_1/t_1.md', page_path: 'projects/repo/ch_1/t_1.md' }, completedAt: 0 };
    expect(missingDeliveryKeys('w', 'kb', ok, base)).toEqual([]);
    // 错误域名（如 LLM 手写 127.0.0.1:3080）→ 判缺失，带可读原因
    const bad = { summary: 's', metadata: { kb_url: 'http://127.0.0.1:3080/#/page/projects/repo/ch_1/t_1.md', page_path: 'projects/repo/ch_1/t_1.md' }, completedAt: 0 };
    expect(missingDeliveryKeys('w', 'kb', bad, base)).toEqual([`kb_url (host 前缀必须为 ${base})`]);
    // 未提供 kbUrlBase → 仅非空校验（兼容旧调用）
    expect(missingDeliveryKeys('w', 'kb', bad)).toEqual([]);
  });

  it('Q3&5: 提供 kbUrlBase 时，page_path 非白名单格式 → 缺失（防 LLM 自造路径）', () => {
    const base = 'http://kb.example.local:3000';
    const h = (pagePath: string) => ({ summary: 's', metadata: { kb_url: base + '/#/page/' + pagePath, page_path: pagePath }, completedAt: 0 });
    // 白名单三类命名空间通过（repoSlug 维度）
    expect(missingDeliveryKeys('w', 'kb', h('projects/repo/ch_1/t_1.md'), base)).toEqual([]);
    expect(missingDeliveryKeys('w', 'kb', h('projects/repo/ch_1/review/r1.md'), base)).toEqual([]);
    expect(missingDeliveryKeys('w', 'kb', h('projects/repo/checklists/req.md'), base)).toEqual([]);
    // 自造路径/旧格式断代（绝对/缺前缀/缺 repoSlug/拼错层级）→ 判缺失
    for (const badPath of ['/kb/x.md', 'kb/x.md', 'projects/x.md', 'projects/ch_1/foo.md', 'projects/ch_1/t_1.md', 'projects/checklists/req.md']) {
      expect(missingDeliveryKeys('w', 'kb', h(badPath), base)).toEqual([`page_path (必须为 ${KB_PAGE_NAMESPACES_HINT} 命名空间)`]);
    }
    // 未提供 kbUrlBase → 仅非空校验（旧格式 /kb/1 仍兼容）
    expect(missingDeliveryKeys('w', 'kb', h('/kb/1'))).toEqual([]);
  });

  it('p:openspec requires artifacts_path + pt_decision', () => {
    expect(missingDeliveryKeys('p', 'openspec', { summary: 's', metadata: {}, completedAt: 0 })).toEqual(['artifacts_path', 'pt_decision']);
  });

  it('d:execute has no hard-delivery key (git evidence judged separately)', () => {
    expect(missingDeliveryKeys('d', 'execute', { summary: 's', metadata: {}, completedAt: 0 })).toEqual([]);
  });

  it('missingParentDelivery lists missing keys per done parent', () => {
    const w2 = task('t_w2', 'w', 'kb');
    const p = task('t_p', 'p', 'openspec');
    const state = {
      tasks: new Map([[w2.id, w2], [p.id, p]]),
      handoffs: new Map([[w2.id, { summary: 's', metadata: { kb_url: 'http://x' }, completedAt: 0 }]]),
    } as unknown as BoardState;
    expect(missingParentDelivery(state, [w2.id, p.id])).toEqual([
      { taskId: 't_w2', assignee: 'w', mode: 'kb', missing: ['page_path'] },
      { taskId: 't_p', assignee: 'p', mode: 'openspec', missing: ['artifacts_path', 'pt_decision'] },
    ]);
  });

  it('v2: p:openspec 必须带 pt_decision；needed=true 时 reason 必填', () => {
    expect(requiredDeliveryKeys('p', 'openspec')).toEqual(['artifacts_path', 'pt_decision']);
    // 缺 pt_decision → 缺失
    expect(missingDeliveryKeys('p', 'openspec', { summary: 's', metadata: { artifacts_path: '/ws/p.md' }, completedAt: 0 })).toEqual(['pt_decision']);
    // needed=true 无 reason → 缺失（reason 必填）
    expect(missingDeliveryKeys('p', 'openspec', {
      summary: 's', metadata: { artifacts_path: '/ws/p.md', pt_decision: { needed: true } }, completedAt: 0,
    })).toEqual(['pt_decision.reason']);
    // needed=false 无需 reason → 通过
    expect(missingDeliveryKeys('p', 'openspec', {
      summary: 's', metadata: { artifacts_path: '/ws/p.md', pt_decision: { needed: false } }, completedAt: 0,
    })).toEqual([]);
  });

  it('v1 chain reports checklist contract validation errors while legacy chains bypass it', () => {
    const chain = { checklistContractVersion: 1 } as Chain;
    expect(missingChecklistContractKeys(chain, { summary: 's', metadata: {}, completedAt: 0 })).toEqual(['[checklist-contract] contract must be an object']);
    expect(missingChecklistContractKeys({ checklistContractVersion: null } as Chain, undefined)).toEqual([]);
  });

  it('v2: w:file 交付键已删除（断代，无 W1-pre）', () => {
    expect(requiredDeliveryKeys('w', 'file')).toEqual([]);
    expect(missingDeliveryKeys('w', 'file', { summary: 's', metadata: { ref: '/ws' }, completedAt: 0 })).toEqual([]);
  });
});

  // 2026-10-29 t_7_mvsg59r7 实测事故：模型把交付字段放进 metadata.handoff 嵌套层，
  // 接收端读 metadata 顶层读不到，报出与真因不符的「缺键」错误。
  it('reports the real cause when a delivery key sits at the wrong metadata level', () => {
    const nested = {
      summary: 's', completedAt: 0,
      metadata: { handoff: { kb_url: 'http://x', page_path: 'projects/p/t.md' } },
    };
    const missing = missingDeliveryKeys('w', 'kb', nested);
    expect(missing).toHaveLength(2);
    for (const entry of missing) {
      expect(entry).toContain('found under metadata.handoff');
      expect(entry).toContain('must be a top-level key of metadata');
    }
  });

  it('still reports a plain missing key when the field is genuinely absent', () => {
    const missing = missingDeliveryKeys('w', 'kb', { summary: 's', completedAt: 0, metadata: {} });
    expect(missing).toEqual(['kb_url', 'page_path']);
  });

  // 嵌套诊断的边界：只有顶层键**不存在**时才提示层级。
  // 顶层键存在但为空是「值不合法」，报「found under ...」会把模型引向改层级而不是补值。
  it('does not blame the metadata level when the top-level key exists but is empty', () => {
    const missing = missingDeliveryKeys('w', 'kb', {
      summary: 's', completedAt: 0,
      metadata: { kb_url: '', page_path: '', handoff: { kb_url: 'http://x', page_path: 'projects/p/t.md' } },
    });
    expect(missing).toEqual(['kb_url', 'page_path']);
    for (const entry of missing) {
      expect(entry).not.toContain('found under');
    }
  });

  // local KB 严格模式：kb_url 走「必须为空串」分支时，同样要先区分层级错与真缺键。
  it('reports the metadata level for a nested kb_url in local KB mode', () => {
    const missing = missingDeliveryKeys('w', 'kb', {
      summary: 's', completedAt: 0,
      metadata: { page_path: 'wiki/p/t.md', handoff: { kb_url: 'http://x' } },
    }, '');
    const kbUrlEntry = missing.find((entry) => entry.startsWith('kb_url'));
    expect(kbUrlEntry).toBeDefined();
    expect(kbUrlEntry).toContain('found under metadata.handoff');
    expect(kbUrlEntry).toContain('must be a top-level key of metadata');
  });

describe('T13 GitDelivery contract', () => {
  const validate = Reflect.get(deliveryContractModule, 'validateGitDelivery') as
    ((value: unknown, requiredPush: boolean) => { ok: boolean }) | undefined;
  const fixture = contractDeliveryFixture();

  it.each(['commitHash', 'branch', 'worktreeDir'])('reports the invalid Git field %s', field => {
    const delivery = fixture.gitDeliveryNoPush();
    delivery[field] = field === 'worktreeDir' ? 'relative/path' : '';
    expect(deliveryContractModule.validateGitDelivery(delivery, false)).toMatchObject({
      ok: false, paths: [field],
    });
  });

  it('keeps an unperformed optional push acceptable only with a commit', () => {
    expect(typeof validate).toBe('function');
    if (!validate) return;
    expect(validate(fixture.gitDeliveryNoPush(), false).ok).toBe(true);
    expect(validate(fixture.gitDeliveryPushWithoutCommit(), false).ok).toBe(false);
  });

  it('rejects a failed required push and closed-shape violations', () => {
    expect(typeof validate).toBe('function');
    if (!validate) return;
    expect(validate(fixture.gitDeliveryRequiredPushFailed(), true).ok).toBe(false);
    const extraRefField = fixture.gitDeliveryNoPush();
    (extraRefField['push'] as Record<string, unknown>)['fabricatedReceipt'] = 'stub';
    expect(validate(extraRefField, false).ok).toBe(false);
  });
});

describe('T13 publication URL derivation', () => {
  const buildUrl = Reflect.get(deliveryContractModule, 'publicationKbUrl') as
    ((kbMode: 'remote' | 'local', configuredBaseUrl: string, pagePath: string) => string) | undefined;

  it('uses an empty local URL and only the injected remote base URL', () => {
    expect(typeof buildUrl).toBe('function');
    if (!buildUrl) return;
    expect(buildUrl('local', 'https://unused.example.test', 'wiki/sources/ch_1/t_1.md')).toBe('');
    expect(buildUrl('remote', 'https://kb-injected.example.test/', 'projects/repo/ch_1/t_1.md'))
      .toBe('https://kb-injected.example.test/#/page/projects/repo/ch_1/t_1.md');
    expect(() => buildUrl('remote', '', 'projects/repo/ch_1/t_1.md')).toThrow(/base URL/i);
  });
});

describe('w:kb local 模式契约（D5）', () => {
  const handoff = (m: Record<string, unknown>) => ({ metadata: m }) as never;
  it('local：kb_url 空串 + page_path 命中 wiki/** → 通过', () => {
    expect(missingDeliveryKeys('w', 'kb', handoff({ kb_url: '', page_path: 'wiki/sources/ch_c1/t_t1.md' }), '')).toEqual([]);
  });
  it('local：kb_url 非空 → 拒绝', () => {
    expect(missingDeliveryKeys('w', 'kb', handoff({ kb_url: 'http://x/#/page/a', page_path: 'wiki/sources/ch_c1/t_t1.md' }), '').length).toBeGreaterThan(0);
  });
  it('local：page_path 越出 wiki/** → 拒绝', () => {
    expect(missingDeliveryKeys('w', 'kb', handoff({ kb_url: '', page_path: 'projects/ch_c1/t_t1.md' }), '').length).toBeGreaterThan(0);
  });
  it('remote：现状规则不回归（host 前缀 + projects/<repoSlug>/ 命名空间）', () => {
    expect(missingDeliveryKeys('w', 'kb', handoff({ kb_url: 'http://h/#/page/projects/repo/ch_c1/t_t1.md', page_path: 'projects/repo/ch_c1/t_t1.md' }), 'http://h')).toEqual([]);
  });
  it('双重编码防线：metadata 为字符串 → 报类型真因而非误导性缺键（2026-09-21 事故）', () => {
    // 模拟运行时类型谎言：Handoff.metadata 类型标 Record 但实际收到双重编码字符串
    const errs = missingDeliveryKeys('p', 'openspec', { summary: 's', metadata: '{"artifacts_path":"/x"}' as unknown as Record<string, unknown>, completedAt: 0 });
    expect(errs.some((e) => e.includes('metadata must be an object, got string'))).toBe(true);
    expect(errs.some((e) => e.includes('pt_decision'))).toBe(true);
  });
});

describe('per-item contract delivery coverage', () => {
  it('derives evidence requirements independently for automated, docs-only, and approved-gap items', async () => {
    const f = contractFixture();
    try {
      const docsItem = {
        ...f.item,
        id: 'docs-item',
        obligationIds: ['docs-obligation'],
        method: 'docs-only' as const,
        runner: null,
        argv: [],
        gapId: null,
      };
      const gapItem = {
        ...f.item,
        id: 'approved-gap-item',
        obligationIds: ['gap-obligation'],
        method: 'approved-gap' as const,
        runner: null,
        argv: [],
        gapId: 'approved-gap-1',
      };
      const resolveCoverage = (deliveryContractModule as unknown as {
        deriveDeliveryCoverage?: (context: unknown) => unknown;
      }).deriveDeliveryCoverage;

      expect(resolveCoverage?.({ phase: 'd', items: [f.item, docsItem, gapItem], featurePushRequired: false })).toEqual([
        {
          itemId: 'item-a', method: 'automated', obligationIds: ['obligation-a'], targetIds: ['target-a'],
          evidence: {
            redRunRef: 'optional', greenRunRef: 'system-appended-after-gate',
            analysisEvidenceRefs: 'required', approvedGapId: null, runRefsAllowed: true,
          },
        },
        {
          itemId: 'docs-item', method: 'docs-only', obligationIds: ['docs-obligation'], targetIds: ['target-a'],
          evidence: {
            redRunRef: 'not-applicable', greenRunRef: 'not-applicable',
            analysisEvidenceRefs: 'required', approvedGapId: null, runRefsAllowed: false,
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
    } finally {
      await f.dispose();
    }
  });

  it('keeps pre-adoption P coverage empty instead of inventing verification items', () => {
    const resolveCoverage = (deliveryContractModule as unknown as {
      deriveDeliveryCoverage?: (context: unknown) => unknown;
    }).deriveDeliveryCoverage;
    expect(resolveCoverage?.({ phase: 'p', items: [], featurePushRequired: false })).toEqual([]);
  });
});

describe('delegation contract shape is fail-closed', () => {
  const items = contractDeliveryFixture().dContext.items;
  const validDelegation = (): Record<string, unknown> => {
    const delivery = contractDeliveryFixture().normalSequentialD();
    return delivery['delegation'] as Record<string, unknown>;
  };
  const malformed = (patch: Record<string, unknown>): unknown => ({ ...validDelegation(), ...patch });

  it('accepts a well-formed sequential delegation', () => {
    expect(deliveryContractModule.validateDelegationContract(validDelegation(), items)).toEqual([]);
  });

  it('rejects a delegation that is not an object', () => {
    expect(deliveryContractModule.validateDelegationContract('package-a', items)).toEqual(['delegation must be an object']);
    expect(deliveryContractModule.validateDelegationContract(null, items)).toEqual(['delegation must be an object']);
    expect(deliveryContractModule.validateDelegationContract(['package-a'], items)).toEqual(['delegation must be an object']);
  });

  it('rejects packages that are not an array', () => {
    expect(deliveryContractModule.validateDelegationContract(malformed({ packages: 'package-a' }), items))
      .toEqual(['delegation.packages must be an array']);
  });

  it('rejects attempts that are not an array', () => {
    expect(deliveryContractModule.validateDelegationContract(malformed({ attempts: { attemptId: 'attempt-a' } }), items))
      .toEqual(['delegation.attempts must be an array']);
  });

  it('rejects recovery that is not an object', () => {
    expect(deliveryContractModule.validateDelegationContract(malformed({ recovery: 'not-required' }), items))
      .toEqual(['delegation.recovery must be an object']);
  });

  it('rejects takeover that is not an object', () => {
    expect(deliveryContractModule.validateDelegationContract(malformed({ takeover: null }), items))
      .toEqual(['delegation.takeover must be an object']);
  });

  it('reports every malformed section at once instead of stopping at the first', () => {
    expect(deliveryContractModule.validateDelegationContract(
      malformed({ packages: null, attempts: 0, recovery: [], takeover: 'not-taken-over' }),
      items,
    )).toEqual([
      'delegation.packages must be an array',
      'delegation.attempts must be an array',
      'delegation.recovery must be an object',
      'delegation.takeover must be an object',
    ]);
  });

  it('names a package entry that is not an object instead of skipping it', () => {
    const errors = deliveryContractModule.validateDelegationContract(
      malformed({ packages: ['package-a', validDelegation()['packages']] }),
      items,
    );
    expect(errors).toContain('delegation.packages[0] must be an object');
  });

  it('names an attempt entry that is not an object instead of skipping it', () => {
    const errors = deliveryContractModule.validateDelegationContract(
      malformed({ attempts: ['attempt-a'] }),
      items,
    );
    expect(errors).toContain('delegation.attempts[0] must be an object');
  });
});
