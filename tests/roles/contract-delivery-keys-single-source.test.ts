import { describe, expect, it } from 'vitest';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';
import { effectiveRequiredKeys, renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();
const render = renderRoleContract as unknown as (v: unknown, o?: { resume?: boolean }) => string;

describe('delivery keys are derived from the descriptor, not a copied schema blob', () => {
  it('shows ordered repository and item bindings on multi-repo cards only', () => {
    const secondary = { repoDir: '/ws/b', targetBranch: 'feat/b', baseBranch: 'main', baselineSha: 'a'.repeat(40), commonGitDir: null };
    for (const role of ['p', 'pt', 'd', 'dt'] as const) {
      const { view } = fixture.matrix.find(row => row.role === role && row.scenario === 'initial')!;
      const context = view.deliveryContext;
      const multi = { ...view, deliveryContext: { ...context, additionalRepos: [secondary],
        items: context.items.map(item => ({ ...item, repoIndex: 1 })),
        currentAdditionalDeliveries: [{ repo: '/ws/b', worktree_dir: '/wt/b', branch: 'feat/b', commit_hash: 'b'.repeat(40) }],
      } };
      const card = render(multi);
      expect(card).toContain('repoIndex=1');
      if (role !== 'd') expect(card).toContain('/ws/b');
      if (role === 'dt') {
        expect(card).toContain('/wt/b');
        expect(card).toContain('b'.repeat(40));
      }
      for (const item of context.items) expect(card).toContain('repoIndex=1 → ' + item.id);
      expect(render(view)).not.toContain('repoIndex=1');
    }
  });
  it.each(fixture.matrix)('$role / $scenario renders descriptor key names without the full schema JSON', ({ view, role, scenario }) => {
    const descriptor = describeRoleDelivery(role, view.deliveryContext as never);
    const declared = Object.keys(descriptor.schema.properties ?? {});
    // 必填集必须走渲染器用的同一个函数：dt 的 schema 顶层没有 required（必填性
    // 由 anyOf 两分支表达），直接读 `schema.required ?? []` 会得到空集，于是这条
    // 断言会替「required=[] 骗模型什么都没必填」这个缺陷背书。
    const required = effectiveRequiredKeys(descriptor.schema);
    const rendered = render(view);
    // 原来锁：渲染文本含 `declared.join(', ')`（全量键名一行），且不含 schema JSON。
    // 现在锁：键名行固定为 `- delivery keys (handoff.metadata; derived from
    // describeRoleDelivery): required=[…]`，续跑只留 required 一行，首卡/返工再追加
    // `declared=[…]`。所以 required 集合是两种形态都必须印出的那一半。
    // 等价语义 = 「键名来自 descriptor，而不是复制一份 schema」—— 无论形态如何，
    // 渲染出的键名必须逐字等于 descriptor 的 required（首卡/返工还要等于 declared）。
    expect(rendered).not.toContain(JSON.stringify(descriptor.schema));
    expect(rendered).not.toContain('- exact output schema:');
    expect(rendered).toContain(
      `- delivery keys (handoff.metadata; derived from describeRoleDelivery): required=[${required.join(', ')}]`,
    );
    if (scenario === 'resume') {
      // 续跑是增量：required 是它必须满足的那一半，必须逐字印出；有效必填集
      // 为空时渲染器回落到 `keys=[…declared]`（见下面的独立用例）。
      expect(required.length, `${role} 续跑必须至少有一个必填键或回落 declared`).toBeGreaterThan(0);
    } else if (declared.length === required.length && declared.every(name => required.includes(name))) {
      // required 与 declared 同集合时只印一行，避免同一批名字打印两次。
      expect(rendered).not.toContain('declared=[');
    } else if (declared.length > 0) {
      expect(rendered).toContain(`declared=[${declared.join(', ')}]`);
    }
  });
});
