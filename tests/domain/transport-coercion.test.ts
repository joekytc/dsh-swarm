import { describe, expect, it } from 'vitest';
import { coerceTransportTypes } from '../../src/domain/transport-coercion.js';

/**
 * Transport-layer type restoration.
 *
 * The host serialises some metadata fields as strings: a number arrives as
 * "1", an empty array or object arrives as "". Those are transport facts, not
 * model mistakes, so a model cannot repair them by editing its own answer.
 * Restoration is driven by the role descriptor's own `properties` table and
 * only applies to a declared, unambiguous type.
 */
describe('coerceTransportTypes', () => {
  const schema = {
    checklist_contract: {
      type: 'object',
      properties: { checklistContractVersion: { const: 1 } },
    },
    execution_plan: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'object', properties: { cwd: { type: 'string' } } } },
        constraintEvidence: { type: 'array', items: { type: 'object', properties: { constraintIndex: { type: 'integer' } } } },
        bootstrap: { type: 'array' },
        dependencies: { type: 'array' },
        policyRef: { type: 'object', properties: { revision: { type: 'integer' } } },
      },
    },
    pt_risk: { type: 'object', properties: { lowRisk: { type: 'object', properties: { goalClear: { type: 'boolean' } } } } },
  };

  it('restores stringified integers, empty arrays, booleans and declared consts', () => {
    const result = coerceTransportTypes({
      checklist_contract: { checklistContractVersion: '1' },
      execution_plan: {
        items: [{ cwd: '/abs/path' }],
        constraintEvidence: [{ constraintIndex: '0' }],
        bootstrap: '',
        dependencies: '',
        policyRef: { revision: '1' },
      },
      pt_risk: { lowRisk: { goalClear: 'true' } },
    }, schema);

    const value = result.value as Record<string, any>;
    expect(value.checklist_contract.checklistContractVersion).toBe(1);
    expect(value.execution_plan.constraintEvidence[0].constraintIndex).toBe(0);
    expect(value.execution_plan.bootstrap).toEqual([]);
    expect(value.execution_plan.dependencies).toEqual([]);
    expect(value.execution_plan.policyRef.revision).toBe(1);
    expect(value.pt_risk.lowRisk.goalClear).toBe(true);
    expect(result.coerced.map(entry => entry.path)).toEqual([
      'checklist_contract.checklistContractVersion',
      'execution_plan.constraintEvidence[0].constraintIndex',
      'execution_plan.bootstrap',
      'execution_plan.dependencies',
      'execution_plan.policyRef.revision',
      'pt_risk.lowRisk.goalClear',
    ]);
  });

  it('leaves real content errors untouched and never guesses a value', () => {
    const result = coerceTransportTypes({
      execution_plan: { items: [{ cwd: '/absolute/path' }], bootstrap: 'not-an-array', dependencies: [] },
    }, schema);
    const value = result.value as Record<string, any>;
    expect(value.execution_plan.items[0].cwd).toBe('/absolute/path');
    expect(value.execution_plan.bootstrap).toBe('not-an-array');
    expect(result.coerced).toEqual([]);
  });

  it('never JSON-parses a non-empty string into a declared object or array', () => {
    const result = coerceTransportTypes({
      execution_plan: { policyRef: '{"revision":1}', bootstrap: '[1,2]' },
    }, schema);
    const value = result.value as Record<string, any>;
    expect(value.execution_plan.policyRef).toBe('{"revision":1}');
    expect(value.execution_plan.bootstrap).toBe('[1,2]');
    expect(result.coerced).toEqual([]);
  });

  it('keeps undeclared fields and unknown declared values as they are', () => {
    const result = coerceTransportTypes({
      undeclared: '1',
      execution_plan: { constraintEvidence: [{ constraintIndex: 'abc' }] },
      pt_risk: { lowRisk: { goalClear: 'yes' } },
    }, schema);
    const value = result.value as Record<string, any>;
    expect(value.undeclared).toBe('1');
    expect(value.execution_plan.constraintEvidence[0].constraintIndex).toBe('abc');
    expect(value.pt_risk.lowRisk.goalClear).toBe('yes');
    expect(result.coerced).toEqual([]);
  });

  it('restores a declared number and rejects an unsafe integer', () => {
    const result = coerceTransportTypes({
      execution_plan: { policyRef: { revision: '9007199254740993' } },
      pt_risk: { lowRisk: { goalClear: 'false' } },
    }, schema);
    const value = result.value as Record<string, any>;
    expect(value.pt_risk.lowRisk.goalClear).toBe(false);
    expect(value.execution_plan.policyRef.revision).toBe('9007199254740993');
  });

  it('never restores an unsafe integer under a declared number', () => {
    const numberSchema = {
      evidence: { type: 'object', properties: { exit: { type: 'number' } } },
    };
    const result = coerceTransportTypes({ evidence: { exit: '9007199254740993' } }, numberSchema);
    const value = result.value as Record<string, any>;
    // Rounding the value would silently change it, so the string stays.
    expect(value.evidence.exit).toBe('9007199254740993');
    expect(result.coerced).toEqual([]);
  });

  it('is a no-op without a declared schema or with a non-record payload', () => {
    const payload = { execution_plan: { bootstrap: '' } };
    expect(coerceTransportTypes(payload, {})).toEqual({ value: payload, coerced: [] });
    expect(coerceTransportTypes('not-an-object', schema)).toEqual({ value: 'not-an-object', coerced: [] });
    expect(coerceTransportTypes(null, schema)).toEqual({ value: null, coerced: [] });
  });

  it('does not mutate the payload it was given', () => {
    const payload = { execution_plan: { bootstrap: '' } };
    coerceTransportTypes(payload, schema);
    expect(payload.execution_plan.bootstrap).toBe('');
  });
});
