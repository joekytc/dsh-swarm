/**
 * 传输层类型还原。
 *
 * 2026-11-26 P 卡事故（README 徽章任务）：宿主逐字段传 metadata 时把数字与空数组
 * 字符串化——`checklistContractVersion:"1"`、`constraintIndex:"0"`、`bootstrap:""`、
 * `policyRef.revision:"1"`。13 条预检错误里 11 条来自这一个传输事实。
 *
 * 这是传输事实，不是模型判断，所以按 descriptor 的 `properties` 表还原一次；
 * 只在 schema 已声明该类型、且字符串可无损还原时还原。其余保持原样交给原校验器。
 */

export interface TransportCoercion {
  path: string;
  from: string;
  to: string;
}

type Schema = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function restoreScalar(schema: Schema, value: string): { value: unknown; to: string } | null {
  const type = schema['type'];
  const trimmed = value.trim();
  if (type === 'integer' && /^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? { value: parsed, to: 'integer' } : null;
  }
  if (type === 'number' && trimmed !== '' && Number.isFinite(Number(trimmed))) {
    return { value: Number(trimmed), to: 'number' };
  }
  if (type === 'boolean' && (trimmed === 'true' || trimmed === 'false')) {
    return { value: trimmed === 'true', to: 'boolean' };
  }
  // 空字符串是宿主对空数组/空对象的序列化形态；其余字符串不做 JSON 解析（不猜）。
  if (type === 'array' && trimmed === '') return { value: [], to: 'array' };
  if (type === 'object' && trimmed === '') return { value: {}, to: 'object' };
  if (typeof schema['const'] === 'number' && /^-?\d+$/.test(trimmed) && Number(trimmed) === schema['const']) {
    return { value: schema['const'], to: 'number' };
  }
  return null;
}

function walk(schema: Schema, value: unknown, path: string, out: TransportCoercion[]): unknown {
  if (typeof value === 'string') {
    const restored = restoreScalar(schema, value);
    if (!restored) return value;
    out.push({ path: path || '$', from: value, to: restored.to });
    return restored.value;
  }
  if (isRecord(value) && isRecord(schema['properties'])) {
    let changed = false;
    const next = { ...value };
    for (const [key, child] of Object.entries(schema['properties'])) {
      if (!Object.hasOwn(value, key) || !isRecord(child)) continue;
      const restored = walk(child, value[key], path ? `${path}.${key}` : key, out);
      if (restored !== value[key]) { next[key] = restored; changed = true; }
    }
    return changed ? next : value;
  }
  if (Array.isArray(value) && isRecord(schema['items'])) {
    let changed = false;
    const next = value.map((entry, index) => {
      const restored = walk(schema['items'] as Schema, entry, `${path}[${index}]`, out);
      if (restored !== entry) changed = true;
      return restored;
    });
    return changed ? next : value;
  }
  return value;
}

/** 按 descriptor 的 `properties` 表还原一次；返回新对象与还原事实，不修改入参。 */
export function coerceTransportTypes(payload: unknown, properties: unknown): { value: unknown; coerced: TransportCoercion[] } {
  if (!isRecord(payload) || !isRecord(properties)) return { value: payload, coerced: [] };
  const coerced: TransportCoercion[] = [];
  const value = walk({ type: 'object', properties }, payload, '', coerced);
  return { value, coerced };
}
