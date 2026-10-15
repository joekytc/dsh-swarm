// src/domain/openspec-checklist.ts
import type { BoardState, Handoff, Task } from './types.js';

export interface OpenSpecChecklistContractV1 {
  checklistContractVersion: 1;
  artifactsPath: string;
  tasksPath: string;
  taskRefs: string[];
}
export interface ChecklistItem { ref: string; text: string; done: boolean; line: number }
export type Validation<T> = { ok: true; value: T } | { ok: false; errors: string[] };
export type ChecklistContract = OpenSpecChecklistContractV1;
export type ChecklistValidation<T> = Validation<T>;
export type ResolvedChecklistContract =
  | { kind: 'v1'; contract: OpenSpecChecklistContractV1 }
  | { kind: 'legacy' }
  | { kind: 'invalid'; errors: string[] };

const PREFIX = '[checklist-contract]';
const ABS = /^(?:\/|[A-Za-z]:[\\/])/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const error = (message: string) => PREFIX + ' ' + message;
const failure = <T>(...messages: string[]): Validation<T> => ({ ok: false, errors: messages.map(error) });
const success = <T>(value: T): Validation<T> => ({ ok: true, value });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const validRef = (value: unknown): value is string => typeof value === 'string' && REF.test(value);

export function isSafeChecklistPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !ABS.test(value)) return false;
  return !value.replaceAll('\\', '/').split('/').some((segment) => segment === '.' || segment === '..');
}
const normalizePath = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '') || '/';

export function validateOpenSpecChecklistContractV1(raw: unknown): Validation<OpenSpecChecklistContractV1> {
  if (!isObject(raw)) return failure('contract must be an object');
  const errors: string[] = [];
  if (raw.checklistContractVersion !== 1) errors.push('checklistContractVersion must be 1');
  if (!isSafeChecklistPath(raw.artifactsPath)) errors.push('artifactsPath must be an absolute safe path');
  if (!isSafeChecklistPath(raw.tasksPath)) errors.push('tasksPath must be an absolute safe path');
  if (isSafeChecklistPath(raw.artifactsPath) && isSafeChecklistPath(raw.tasksPath) && normalizePath(raw.tasksPath) !== normalizePath(raw.artifactsPath) + '/tasks.md') {
    errors.push('tasksPath must equal artifactsPath/tasks.md');
  }
  if (!Array.isArray(raw.taskRefs) || raw.taskRefs.length === 0) {
    errors.push('taskRefs must be a non-empty array');
  } else {
    const seen = new Set<string>();
    raw.taskRefs.forEach((value, index) => {
      if (!validRef(value)) errors.push('taskRefs[' + index + '] is empty or invalid');
      else if (seen.has(value)) errors.push('duplicate taskRef ' + value);
      else seen.add(value);
    });
  }
  if (errors.length) return { ok: false, errors: errors.map(error) };
  return success({ checklistContractVersion: 1, artifactsPath: raw.artifactsPath as string, tasksPath: raw.tasksPath as string, taskRefs: [...raw.taskRefs as string[]] });
}

export function parseOpenSpecChecklist(markdown: string): Validation<ChecklistItem[]> {
  if (typeof markdown !== 'string') return failure('markdown must be a string');
  const items: ChecklistItem[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  markdown.split(/\r?\n/).forEach((line, index) => {
    const checkbox = line.match(/^\s*[-*+]\s+\[([ xX])\]\s*/);
    const marker = line.match(/<!--\s*dsh-task:([^>]*)-->/i);
    if (!marker) return;
    const ref = marker[1].trim();
    if (!ref) { errors.push(error('line ' + (index + 1) + ' has an empty ref')); return; }
    if (!validRef(ref)) { errors.push(error('line ' + (index + 1) + ' has an invalid ref ' + ref)); return; }
    if (seen.has(ref)) { errors.push(error('line ' + (index + 1) + ' has duplicate ref ' + ref)); return; }
    seen.add(ref);
    if (!checkbox) { errors.push(error('line ' + (index + 1) + ' ref ' + ref + ' is not a checkbox')); return; }
    const beforeMarker = line.slice(checkbox[0].length, marker.index);
    const afterMarker = line.slice((marker.index ?? 0) + marker[0].length);
    const text = (beforeMarker + afterMarker).trim();
    if (!text) { errors.push(error('line ' + (index + 1) + ' ref ' + ref + ' has empty text')); return; }
    items.push({ ref, text, done: checkbox[1].toLowerCase() === 'x', line: index + 1 });
  });
  return errors.length ? { ok: false, errors } : success(items);
}

export function validateChecklistSnapshot(contract: OpenSpecChecklistContractV1, markdown: string): Validation<ChecklistItem[]>;
export function validateChecklistSnapshot(markdown: string, contract: OpenSpecChecklistContractV1): Validation<ChecklistItem[]>;
export function validateChecklistSnapshot(first: OpenSpecChecklistContractV1 | string, second: string | OpenSpecChecklistContractV1): Validation<ChecklistItem[]> {
  const contract = typeof first === 'string' ? second as OpenSpecChecklistContractV1 : first;
  const markdown = typeof first === 'string' ? first : second as string;
  const contractResult = validateOpenSpecChecklistContractV1(contract);
  if (!contractResult.ok) return contractResult;
  const parsed = parseOpenSpecChecklist(markdown);
  if (!parsed.ok) return parsed;
  const expected = contractResult.value.taskRefs;
  const actual = parsed.value;
  const errors: string[] = [];
  if (actual.length !== expected.length) errors.push(error('taskRefs and markdown task count differ'));
  expected.forEach((ref, index) => { if (actual[index]?.ref !== ref) errors.push(error('task ref order mismatch at index ' + index)); });
  actual.forEach((item) => { if (!expected.includes(item.ref)) errors.push(error('unexpected markdown task ref: ' + item.ref)); });
  return errors.length ? { ok: false, errors } : parsed;
}

type ReportMode = 'v1' | 'legacy';
export function validateChecklistReport(items: ChecklistItem[], rawReport: unknown, mode?: ReportMode): Validation<ChecklistItem[]>;
export function validateChecklistReport(rawReport: unknown, items: ChecklistItem[], mode?: ReportMode): Validation<ChecklistItem[]>;
export function validateChecklistReport(first: ChecklistItem[] | unknown, second: unknown, mode: ReportMode = 'v1'): Validation<ChecklistItem[]> {
  const items = Array.isArray(first) ? first as ChecklistItem[] : Array.isArray(second) ? second as ChecklistItem[] : [];
  const report = Array.isArray(first) ? second : first;
  if (!isObject(report) || !Array.isArray(report.tasks)) return failure('report.tasks must be an array');
  if (report.tasks.length !== items.length) return failure(`report.tasks 数量不符：合同期望 ${items.length} 项，你提交 ${report.tasks.length} 项`);
  const errors: string[] = [];
  report.tasks.forEach((raw, index) => {
    if (!isObject(raw)) { errors.push(error('report.tasks[' + index + '] must be an object')); return; }
    if (typeof raw.text !== 'string' || raw.text.trim().length === 0) {
      errors.push(error(`report.tasks[${index}].text must be non-empty：合同「${items[index].text}」/你提交「${String(raw.text)}」——请从 tasks.md 逐字复制`));
    } else if (raw.text !== items[index].text) {
      errors.push(error(`mismatch 第 ${index + 1} 项：合同「${items[index].text}」/你提交「${raw.text}」——请从 tasks.md 逐字复制`));
    }
    if (typeof raw.done !== 'boolean') errors.push(error('report.tasks[' + index + '].done must be boolean'));
    else if (raw.done !== items[index].done) errors.push(error('report.tasks[' + index + '].done mismatch'));
    if (mode === 'v1') {
      if (!validRef(raw.ref) || raw.ref !== items[index].ref) errors.push(error('report.tasks[' + index + '].ref mismatch'));
    }
  });
  return errors.length ? { ok: false, errors } : success(items);
}

const invalid = (messages: string[]): ResolvedChecklistContract => ({ kind: 'invalid', errors: messages.map((message) => message.startsWith(PREFIX) ? message : error(message)) });
export function resolveChainChecklistContract(state: BoardState, chainId: string): ResolvedChecklistContract {
  const chain = state.chains.get(chainId);
  const candidates: Array<{ task: Task; handoff: Handoff | undefined }> = [];
  for (const task of state.tasks.values()) {
    if (task.chainId === chainId && task.assignee === 'p' && task.mode === 'openspec' && task.status === 'done') candidates.push({ task, handoff: state.handoffs.get(task.id) });
  }
  if (!candidates.length) {
    return chain?.checklistContractVersion === 1
      ? invalid(['v1 checklist chain has no completed P handoff'])
      : { kind: 'legacy' };
  }
  candidates.sort((a, b) => (a.handoff?.completedAt ?? Number.POSITIVE_INFINITY) - (b.handoff?.completedAt ?? Number.POSITIVE_INFINITY) || a.task.id.localeCompare(b.task.id));
  const latest = candidates[candidates.length - 1];
  if (!latest.handoff) return invalid(['latest completed P handoff is missing']);
  const metadata = latest.handoff.metadata;
  if (!isObject(metadata) || !Object.prototype.hasOwnProperty.call(metadata, 'checklist_contract')) return invalid(['latest completed P handoff is missing checklist_contract']);
  const result = validateOpenSpecChecklistContractV1(metadata.checklist_contract);
  return result.ok ? { kind: 'v1', contract: result.value } : invalid(result.errors);
}

export const validateChecklistContract = validateOpenSpecChecklistContractV1;
export function resolveChecklistContract(input: unknown): ResolvedChecklistContract {
  if (!isObject(input)) return { kind: 'legacy' };
  const metadata = 'metadata' in input ? input.metadata : input;
  if (!isObject(metadata) || !Object.prototype.hasOwnProperty.call(metadata, 'checklist_contract')) return { kind: 'legacy' };
  const result = validateOpenSpecChecklistContractV1(metadata.checklist_contract);
  return result.ok ? { kind: 'v1', contract: result.value } : invalid(result.errors);
}
export const resolveLegacyChainContract = resolveChecklistContract;
