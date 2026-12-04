import { describe, expect, it } from 'vitest';
import { describeRoleDelivery } from '../../src/domain/role-contract.js';

/**
 * 2026-11-26 P 卡事故第二个根因：descriptor 声明 `cwd` 是任意非空字符串，
 * 而 plan 校验器（contract-policy 的 relative）要求相对路径。模型照 descriptor
 * 写绝对路径 → 被拒 → 报错只剩 `execution_plan.$ is invalid`，无从定位。
 * descriptor 必须与闸门说同一件事。
 */
describe('P descriptor 的 execution_plan.items[].cwd 必须与 plan 闸门一致', () => {
  const descriptor = describeRoleDelivery('p', {
    phase: 'p',
    items: [],
    featurePushRequired: false,
    currentPolicy: { ref: { id: 'pol', revision: 1, digest: 'a'.repeat(64) }, approvedGapIds: [] },
  } as never);
  const itemSchema = (descriptor.schema.properties as Record<string, any>)['execution_plan']
    .properties.items.items.properties.cwd as { pattern?: string };

  it('declares a pattern (not a bare non-empty string)', () => {
    expect(itemSchema.pattern).toBeTypeOf('string');
  });

  it('rejects absolute paths and .. traversal, accepts repo-relative paths', () => {
    const pattern = new RegExp(itemSchema.pattern!);
    for (const accepted of ['README.md', 'openspec/changes/x', '.', 'a/b/c.md']) {
      expect(pattern.test(accepted), accepted).toBe(true);
    }
    for (const rejected of ['/Users/jc/repo', '../up', 'a/../b', 'a\\b']) {
      expect(pattern.test(rejected), rejected).toBe(false);
    }
  });
});
