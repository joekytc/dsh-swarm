// src/domain/delivery-contract.ts
import type { BoardState, Chain, Handoff, Role, TaskMode } from './types.js';
import { validateOpenSpecChecklistContractV1 } from './openspec-checklist.js';
import { isAllowedWikiPagePath, isLocalKbPagePath, KB_PAGE_NAMESPACES_HINT } from '../wiki/page-path.js';

/**
 * 上游交付契约（「上游对下游负责」宗旨）：每阶段任务完成交接 metadata 必须产出的键。
 * key = `${assignee}:${mode}`；仅列出「下游实际读取」的硬交付物——
 *   - w:kb（W2/W3）：kb_url + page_path = KB 同步页（下游 wiki_read 读原文 / 收尾）
 *   - p:openspec（P）：artifacts_path = openspec 实施计划产物路径（W2 读取同步 KB）；
 *     pt_decision = P 判定是否需要计划评审的硬键（v2：needed 布尔必填，needed=true 时 reason 必填）
 * d:execute 的 git 产物证据由 hasDeliveryEvidence 单独判定；pt/dt 由 validateReviewEvidence 判定，
 * 二者不重复登记。
 * 未列出的 mode（w:external 可选、align 旧兼容等）无硬交付约束。
 * v2 断代：w:file 交付键随旧 w1 预取阶段已删除。
 */
const REQUIRED_DELIVERY: Record<string, string[]> = {
  'w:kb': ['kb_url', 'page_path'],
  'p:openspec': ['artifacts_path', 'pt_decision'],
};

export function requiredDeliveryKeys(assignee: Role, mode: TaskMode): string[] {
  return REQUIRED_DELIVERY[`${assignee}:${mode}`] ?? [];
}

/** v2：pt_decision 结构校验（needed 布尔必填；needed=true 时 reason 必填）。返回缺失键列表。
 *  2026-09-21：metadata 非对象（双重编码字符串）时报类型真因，不产生误导性 'pt_decision' 缺键文案。 */
export function missingPtDecisionKeys(handoff: Handoff | undefined): string[] {
  const rawMeta: unknown = handoff?.metadata ?? {};
  if (typeof rawMeta !== 'object' || rawMeta === null) {
    return [`pt_decision (metadata must be an object, got ${Array.isArray(rawMeta) ? 'array' : typeof rawMeta})`];
  }
  const d = (rawMeta as Record<string, unknown>)['pt_decision'];
  if (typeof d !== 'object' || d === null) return ['pt_decision'];
  const o = d as Record<string, unknown>;
  if (typeof o['needed'] !== 'boolean') return ['pt_decision.needed'];
  if (o['needed'] === true && (typeof o['reason'] !== 'string' || o['reason'].trim().length === 0)) {
    return ['pt_decision.reason'];
  }
  return [];
}

/** 缺失的交付键（存在但为空的字符串/非字符串均视为缺失；pt_decision 走结构校验透传细粒度键）。
 *  可选 kbUrlBase：提供时对 w:kb 的 kb_url 做 host 前缀硬校验（防 LLM 手写错域名）、对 page_path 做
 *  命名空间格式校验（防 LLM 自造路径/拼错层级）——未提供则仅非空校验（兼容旧调用/测试）。 */
export function missingDeliveryKeys(assignee: Role, mode: TaskMode, handoff: Handoff | undefined, kbUrlBase?: string): string[] {
  const keys = requiredDeliveryKeys(assignee, mode);
  if (keys.length === 0) return [];
  if (!handoff) return keys.slice();
  // 2026-09-21：metadata 非对象（模型双重编码字符串穿透 {type:'json'} 宽参数）时，m[k] 对字符串
  // 索引静默 undefined → 误导性 "delivery required" 缺键报错。此处报类型真因（纵深防线）。
  const rawMeta: unknown = handoff.metadata ?? {};
  const metaOk = typeof rawMeta === 'object' && rawMeta !== null && !Array.isArray(rawMeta);
  const m = metaOk ? (rawMeta as Record<string, unknown>) : null;
  // 推导修正：kbUrlBase === undefined 才是宽松；'' 是 local strict
  const hasBase = kbUrlBase !== undefined;
  const base = hasBase ? kbUrlBase.replace(/\/$/, '') : null;
  const strict = base !== null;
  const missing: string[] = [];
  for (const k of keys) {
    if (k === 'pt_decision') {
      missing.push(...missingPtDecisionKeys(handoff));
      continue;
    }
    if (!metaOk) {
      missing.push(`${k} (metadata must be an object, got ${Array.isArray(rawMeta) ? 'array' : typeof rawMeta})`);
      continue;
    }
    const v = m![k];
    if (strict && k === 'kb_url' && base === '') {
      // local 模式：kb_url 必须显式空串（非缺失键）
      if (typeof v !== 'string' || v.trim() !== '') missing.push(`${k} (本地模式 kb_url 必须为空串)`);
      continue;
    }
    if (typeof v !== 'string' || v.trim().length === 0) {
      missing.push(k);
    } else if (strict && k === 'kb_url' && !v.startsWith(base)) {
      missing.push(`${k} (host 前缀必须为 ${base})`);
    } else if (strict && k === 'page_path' && base === '') {
      if (!isLocalKbPagePath(v)) missing.push(`${k} (本地模式必须为本地库 wiki/** 相对路径)`);
    } else if (strict && k === 'page_path' && !isAllowedWikiPagePath(v)) {
      missing.push(`${k} (必须为 ${KB_PAGE_NAMESPACES_HINT} 命名空间)`);
    }
  }
  return missing;
}

export function missingChecklistContractKeys(chain: Chain, handoff: Handoff | undefined): string[] {
  if (chain.checklistContractVersion !== 1) return [];
  const result = validateOpenSpecChecklistContractV1(handoff?.metadata?.['checklist_contract']);
  return result.ok ? [] : result.errors;
}

export function hasRequiredDelivery(assignee: Role, mode: TaskMode, handoff: Handoff | undefined): boolean {
  return missingDeliveryKeys(assignee, mode, handoff).length === 0;
}

/** 交付契约缺失的父卡项（供 V 建下游卡前的前置校验）。 */
export interface MissingParentDelivery {
  taskId: string;
  assignee: Role;
  mode: TaskMode;
  missing: string[];
}

/** 对一组父任务 id 做交付契约校验，返回缺关键交付物的父卡清单（无缺失返回空数组）。
 *  kbUrlBase 可选透传 missingDeliveryKeys（与上方 kbUrlBase 推导修正配套——local 模式传 '' 走 strict local 分支）。 */
export function missingParentDelivery(state: BoardState, parentIds: string[], kbUrlBase?: string): MissingParentDelivery[] {
  const out: MissingParentDelivery[] = [];
  for (const pid of parentIds) {
    const pt = state.tasks.get(pid);
    if (!pt) continue;
    const missing = missingDeliveryKeys(pt.assignee, pt.mode, state.handoffs.get(pid), kbUrlBase);
    if (missing.length > 0) out.push({ taskId: pid, assignee: pt.assignee, mode: pt.mode, missing });
  }
  return out;
}