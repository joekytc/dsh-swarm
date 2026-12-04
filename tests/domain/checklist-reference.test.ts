import { describe, expect, it } from 'vitest';
import {
  normalizeChecklistReference, normalizeChecklistReferences,
} from '../../src/domain/checklist-reference.js';

const TASKS = '/repo/openspec/changes/add-tab/tasks.md';
const context = { tasksPath: TASKS, knownRefs: ['1.1', '1.2'] };

describe('checklist reference normalization', () => {
  it('normalizes a bare ref to the current logical id', () => {
    expect(normalizeChecklistReference('1.1', context)).toEqual({
      ok: true, ref: '1.1', source: 'bare',
    });
  });

  it('normalizes a trusted tasks path reference to the same logical id', () => {
    expect(normalizeChecklistReference(`${TASKS}#1.1`, context)).toEqual({
      ok: true, ref: '1.1', source: 'trusted-path',
    });
  });

  it('accepts a relative prefix that resolves to the trusted tasks file', () => {
    expect(normalizeChecklistReference('openspec/changes/add-tab/tasks.md#1.2', {
      ...context, workspaceDir: '/repo',
    }).ok).toBe(true);
  });

  it('refuses a relative prefix that resolves outside the contract workspace', () => {
    const result = normalizeChecklistReference('other/tasks.md#1.2', {
      ...context, workspaceDir: '/repo',
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('reference-path-not-traceable');
  });

  it('refuses a file elsewhere in the repo with the same name', () => {
    const result = normalizeChecklistReference('/other/repo/openspec/changes/add-tab/tasks.md#1.1', context);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('reference-path-not-traceable');
  });

  it('refuses a path traversal', () => {
    const result = normalizeChecklistReference('/repo/openspec/changes/../../etc/tasks.md#1.1', context);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('reference-path-traversal');
  });

  it('refuses an unknown logical id', () => {
    const result = normalizeChecklistReference('9.9', context);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('reference-unknown');
  });

  it('refuses a malformed reference', () => {
    expect(normalizeChecklistReference('', context).ok).toBe(false);
    expect(normalizeChecklistReference('#1.1', context).ok).toBe(false);
    expect(normalizeChecklistReference(`${TASKS}#`, context).ok).toBe(false);
    expect(normalizeChecklistReference(`${TASKS}#1.1#2`, context).ok).toBe(false);
    expect(normalizeChecklistReference('has space', context).ok).toBe(false);
    expect(normalizeChecklistReference(42, context).ok).toBe(false);
  });

  it('refuses a whole batch when one reference is invalid', () => {
    const result = normalizeChecklistReferences(['1.1', '9.9'], context);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.index).toBe(1);
  });

  it('accepts a batch whose references all normalize', () => {
    expect(normalizeChecklistReferences(['1.1', `${TASKS}#1.2`], context)).toEqual({
      ok: true, refs: ['1.1', '1.2'],
    });
  });
});

