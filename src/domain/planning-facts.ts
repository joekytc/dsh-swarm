import { canonicalDigest, type ArtifactRef, type ContractArtifactStore } from './execution-contract.js';
import { validatePrefetchManifest, type PrefetchManifest } from './prefetch-manifest.js';
import type { PlanningFactsScope } from './planning-journal.js';

export interface PlanningPrefetchFacts {
  ok: true;
  manifest: PrefetchManifest;
  tasks: unknown[];
  partial?: boolean;
  failedTasks?: Array<{ scope: string; attempts: number; error: string }>;
  degraded?: string[];
}
export function validPlanningFactsResult(raw: unknown, scope: PlanningFactsScope): raw is PlanningPrefetchFacts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const result = raw as PlanningPrefetchFacts;
  return result.ok === true && Array.isArray(result.tasks)
    && validatePrefetchManifest(result.manifest).length === 0 && result.manifest.repo.localPath === scope.repoDir
    && (result.partial === undefined || typeof result.partial === 'boolean')
    && (result.failedTasks === undefined || (Array.isArray(result.failedTasks)
      && result.failedTasks.every(f => f && typeof f.scope === 'string' && Number.isSafeInteger(f.attempts)
        && f.attempts > 0 && typeof f.error === 'string') && (result.failedTasks.length === 0 || result.partial === true)))
    && (result.degraded === undefined || (Array.isArray(result.degraded) && result.degraded.every(d => typeof d === 'string')));
}
export async function readPlanningFactsArtifact(store: ContractArtifactStore, scope: PlanningFactsScope, ref: ArtifactRef): Promise<PlanningPrefetchFacts> {
  if (!ref || ref.complete !== true || ref.mediaType !== 'application/json' || !/^[a-f0-9]{64}$/.test(ref.sha256)
    || ref.path !== `objects/${ref.sha256}.json`) throw new Error('[planning-facts-invalid] Invalid artifact reference');
  const raw = await store.readJson(ref);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || canonicalDigest(raw) !== ref.sha256) throw new Error('[planning-facts-invalid] Corrupt artifact');
  const record = raw as { version?: unknown; scope?: unknown; result?: unknown };
  if (record.version !== 1 || canonicalDigest(record.scope) !== canonicalDigest(scope) || !validPlanningFactsResult(record.result, scope)) {
    throw new Error('[planning-facts-invalid] Artifact scope or result mismatch');
  }
  return record.result;
}
