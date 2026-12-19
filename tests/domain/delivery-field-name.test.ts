import { describe, expect, it } from 'vitest';
import { deliveryFieldName } from '../../src/domain/delivery-contract.js';

/**
 * 2026-11-26 P 卡事故的同类缺陷：`missingDeliveryKeys` 会返回带括号说明的条目
 * （如 `kb_url (host 前缀必须为 …)`）。调用方把它整条当字段名拼进
 * `metadata.${key}`，产出不存在的字段，模型照着补永远补不上。
 * W 卡（kb_url / page_path）与 P 卡（checklist_contract）都会中招。
 */
describe('deliveryFieldName', () => {
  it('preserves numeric indices without including explanations or invalid subscripts', () => {
    expect(deliveryFieldName(' tdd.items[12].greenRunRef (wrong run)')).toBe('tdd.items[12].greenRunRef');
    expect(deliveryFieldName('items[0].files[2] missing')).toBe('items[0].files[2]');
    expect(deliveryFieldName('items[other]')).toBe('items');
  });

  it('returns the bare field name for plain entries', () => {
    for (const entry of ['artifacts_path', 'page_path', 'kb_url', 'pt_decision.needed']) {
      expect(deliveryFieldName(entry)).toBe(entry);
    }
  });

  it('strips parenthesised explanations so no fake field name is produced', () => {
    expect(deliveryFieldName('kb_url (host 前缀必须为 https://kb.example)')).toBe('kb_url');
    expect(deliveryFieldName('page_path (必须为 projects/ 命名空间)')).toBe('page_path');
    expect(deliveryFieldName('artifacts_path (found under metadata.handoff — it must be a top-level key of metadata)'))
      .toBe('artifacts_path');
    expect(deliveryFieldName('kb_url (本地模式 kb_url 必须为空串)')).toBe('kb_url');
  });

  it('never yields a bracketed or spaced pseudo-field', () => {
    const entries = [
      'kb_url (host 前缀必须为 x)',
      'artifacts_path (metadata must be an object, got array)',
    ];
    for (const entry of entries) {
      const name = deliveryFieldName(entry);
      expect(name).not.toContain('(');
      expect(name).not.toContain(' ');
      expect(name).not.toContain('[');
    }
  });
});
