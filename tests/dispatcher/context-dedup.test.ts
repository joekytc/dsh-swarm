// tests/dispatcher/context-dedup.test.ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * `slimParentMetadata` 是 PR1 注入去重的遗留实现，仓库内零调用方，已按
 * §18.7 P10 删除。这里保留一条守卫断言，防止它被悄悄加回来：父链 metadata
 * 现在由角色合同视图按字段投影，通用整块瘦身会与投影重复且不可审计。
 */
describe('context-dedup dead path', () => {
  it('no longer exports the generic parent-metadata slimmer', () => {
    const source = readFileSync(new URL('../../src/dispatcher/context-dedup.ts', import.meta.url), 'utf8');
    const exported = [...source.matchAll(/export\s+(?:function|const|class)\s+(\w+)/g)].map(match => match[1]);
    expect(exported).toEqual([]);
  });

  it('keeps no consumer of the removed slimmer', () => {
    const source = readFileSync(new URL('../../src/dispatcher/contract-context.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('slimParent' + 'Metadata');
  });
});
