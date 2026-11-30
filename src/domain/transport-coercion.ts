// src/domain/transport-coercion.ts

/**
 * Transport-layer type restoration.
 *
 * The host serialises some metadata fields as strings: a number arrives as
 * "1", an empty array or object arrives as "". Those are transport facts, not
 * model mistakes, so a model cannot repair them by editing its own answer —
 * it can only repeat the same rejected submission.
 *
 * Restoration is therefore driven by the role descriptor's own `properties`
 * table: only a field whose declared type is already known is converted, and
 * only when the string is unambiguous. Everything else keeps its original
 * value so the real validator still sees the real defect.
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
    const parsed = Number(trimmed);
    // An integer beyond the safe range loses precision when it is parsed, so
    // restoring it would silently change the value. Such a string stays a
    // string and keeps failing the original validator.
    if (/^-?\d+$/.test(trimmed) && !Number.isSafeInteger(parsed)) return null;
    return { value: parsed, to: 'number' };
  }
  if (type === 'boolean' && (trimmed === 'true' || trimmed === 'false')) {
    return { value: trimmed === 'true', to: 'boolean' };
  }
  // An empty string is how the host serialises an empty array or object.
  if (type === 'array' && trimmed === '') return { value: [], to: 'array' };
  if (type === 'object' && trimmed === '') return { value: {}, to: 'object' };
  const declaredConst = schema['const'];
  if (typeof declaredConst === 'number' && /^-?\d+$/.test(trimmed) && Number(trimmed) === declaredConst) {
    return { value: declaredConst, to: 'number' };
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
      if (restored !== value[key]) {
        next[key] = restored;
        changed = true;
      }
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

/**
 * Restore the declared types of one payload. Returns a new value plus the
 * audit trail of what was restored; an empty trail means the payload was not
 * changed at all.
 */
export function coerceTransportTypes(
  payload: unknown,
  properties: unknown,
): { value: unknown; coerced: TransportCoercion[] } {
  if (!isRecord(payload) || !isRecord(properties)) return { value: payload, coerced: [] };
  const coerced: TransportCoercion[] = [];
  const value = walk({ type: 'object', properties }, payload, '', coerced);
  return { value, coerced };
}
