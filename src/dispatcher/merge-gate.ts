// src/dispatcher/merge-gate.ts
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { KanbanService } from '../domain/kanban-service.js';
import type { BoardState, Task } from '../domain/types.js';
import { resolveTargetRepoDir } from './target-repo.js';

/** 合入输入：repoDir=目标仓库绝对路径；targetBranch=规格卡声明分支；featureBranch=D 交接 metadata.branch。 */
export interface MergeInput {
  repoDir: string;
  targetBranch: string;
  featureBranch: string;
  greenfield: boolean; // 绿地首合入：target 分支缺失时以 feature 建基线
}

export const MERGE_DONE_PREFIX = '[merge-done]';
export const MERGE_SKIP_PREFIX = '[merge-skip]';
export const MERGE_FAILED_PREFIX = '[merge-failed]';

export interface GitRun { (args: string[], cwd: string): string }

/** 真实 git 执行器：execFileSync 同步执行，非零退出抛错（与 git-credentials.ts 同模式）。 */
export function realGitRun(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
}

/** 从 D(execute) 终态卡解析合入输入。任一要素缺失（repo 不存在 / TARGET_BRANCH 标记 / branch metadata）→ null（软跳过）。 */
export function resolveMergeInput(dTask: Task, state: BoardState, fallbackRepo: string): MergeInput | null {
  // allowFallback=false：合入仓库必须是显式声明的 TARGET_REPO/规格卡 ref，绝不回退到 kanban 存储等目录。
  const repoDir = resolveTargetRepoDir(dTask, state, fallbackRepo, false);
  if (!repoDir || !existsSync(resolve(repoDir))) return null;
  // targetBranch 优先级（与 gate-policy resolveDiffBase 同一语义）：规格卡 targetBranch 字段（上游真源）
  // > D 卡 body TARGET_BRANCH 文本。规格卡未声明（旧链/存量事件）→ 回落 body regex，行为不变。
  const chain = state.chains.get(dTask.chainId);
  const card = chain?.specCardId ? state.specCards.get(chain.specCardId) : undefined;
  const upstream = typeof card?.targetBranch === 'string' && card.targetBranch.trim() ? card.targetBranch.trim() : null;
  const targetBranch = upstream ?? dTask.body?.match(/TARGET_BRANCH\s*=\s*(\S+)/)?.[1] ?? null;
  const featureBranch = String(state.handoffs.get(dTask.id)?.metadata?.['branch'] ?? '').trim();
  if (!targetBranch || !featureBranch) return null;
  const greenfield = /GREENFIELD\s*=\s*1/.test(dTask.body ?? '');
  return { repoDir, targetBranch, featureBranch, greenfield };
}

/** 幂等判定：已存在 [merge-done] 评论，或 feature 分支已是 target 祖先（git merge-base --is-ancestor exit 0）。 */
export function isAlreadyMerged(
  state: BoardState,
  dTaskId: string,
  repoDir: string,
  targetBranch: string,
  featureBranch: string,
  git: GitRun,
): boolean {
  // 仅认 system 写入的 [merge-done] 标记：角色可伪造评论体，author 过滤防幂等门被冒名绕过。
  const doneComment = state.events.some((e) =>
    e.taskId === dTaskId && e.kind === 'task/commented' && e.author === 'system' &&
    String(e.payload['body'] ?? '').startsWith(MERGE_DONE_PREFIX));
  if (doneComment) return true;
  try { git(['merge-base', '--is-ancestor', featureBranch, targetBranch], repoDir); return true; } catch { return false; }
}

/** 该链最近 DT review/passed 是否收敛闸降级（payload.evidence.downgraded 留痕，v-orchestrator 同读法）。
 * 用于 merge-done 留痕补因果标记：让「因降级而合入」在审计里机器可辨。 */
function lastDtPassDowngraded(state: BoardState, chainId: string): boolean {
  const passed = [...state.events]
    .filter((e) => e.kind === 'review/passed')
    .map((e) => ({ e, rt: state.tasks.get(String(e.payload['reviewTaskId'] ?? '')) }))
    .filter(({ rt }) => !!rt && rt.chainId === chainId && rt.assignee === 'dt' && rt.mode === 'review-impl')
    .at(-1);
  const ev = passed?.e.payload['evidence'] as { downgraded?: unknown } | undefined;
  return !!ev?.downgraded;
}

/**
 * 执行合入（DT 通过后由 system 调用）：checkout target → merge --no-ff feature → push。
 * 返回 'merged' | 'failed' | 'skipped'。失败不抛：记录 [merge-failed] 评论，链仍可收尾
 * （坏代码未被合入 = 方向安全；人工可事后修复）。
 */
export async function runMergeGate(
  kanban: KanbanService,
  state: BoardState,
  dTask: Task,
  input: MergeInput,
  git: GitRun = realGitRun,
): Promise<'merged' | 'failed' | 'skipped'> {
  const { repoDir, targetBranch, featureBranch } = input;
  if (isAlreadyMerged(state, dTask.id, repoDir, targetBranch, featureBranch, git)) return 'skipped';
  // 降级因果标记：最近 DT pass 为收敛闸降级 → merge-done 末尾追加标记（审计可辨「因降级而合入」）
  const downgradedSuffix = lastDtPassDowngraded(state, dTask.chainId) ? '（verdict=downgraded pass，收敛闸降级通过后合入）' : '';
  if (input.greenfield) {
    // 首合入建基线：target 分支不存在（rev-parse --verify 非零）→ 以 feature HEAD 建基线分支
    let targetExists = true;
    try { git(['rev-parse', '--verify', targetBranch], repoDir); } catch { targetExists = false; }
    if (!targetExists) {
      try {
        // 免 checkout 建分支：D 在 linked git worktree 中 feature 分支已检出，checkout 会硬失败；
        // branch 自 featureBranch 指针对齐（linked-worktree 与原地场景均可用）。
        git(['branch', targetBranch, featureBranch], repoDir);
        git(['push', '-u', 'origin', targetBranch], repoDir);
        const hash = git(['rev-parse', featureBranch], repoDir);
        await kanban.comment(dTask.id, `${MERGE_DONE_PREFIX} greenfield baseline ${targetBranch} ← ${featureBranch} hash=${hash}${downgradedSuffix}`, 'system');
        return 'merged';
      } catch (err) {
        await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} greenfield baseline ${featureBranch} → ${targetBranch} failed: ${String(err)}`, 'system');
        return 'failed';
      }
    }
    // target 已存在（后续卡）→ 落回既有 checkout/merge 路径
  }
  try {
    git(['checkout', targetBranch], repoDir);
    git(['merge', '--no-ff', featureBranch, '-m', `[AI-GEN] merge ${featureBranch} into ${targetBranch} after DT pass`], repoDir);
    git(['push'], repoDir);
    const hash = git(['rev-parse', 'HEAD'], repoDir);
    await kanban.comment(dTask.id, `${MERGE_DONE_PREFIX} merged ${featureBranch} → ${targetBranch} hash=${hash}${downgradedSuffix}`, 'system');
    return 'merged';
  } catch (err) {
    await kanban.comment(dTask.id, `${MERGE_FAILED_PREFIX} merge ${featureBranch} → ${targetBranch} failed: ${String(err)}`, 'system');
    return 'failed';
  }
}

/** 链完成钩子入口（dispatcher setOnChainCompleted 调用）：DT 通过后合入。解析失败软跳过。 */
export async function mergeDAfterReview(
  kanban: KanbanService,
  chainId: string,
  fallbackRepo: string,
): Promise<'merged' | 'failed' | 'skipped'> {
  const state = await kanban.snapshot();
  const dTask = [...state.tasks.values()].find((t) =>
    t.chainId === chainId && t.assignee === 'd' && t.mode === 'execute' && t.status === 'done');
  if (!dTask) return 'skipped';
  const input = resolveMergeInput(dTask, state, fallbackRepo);
  if (!input) {
    await kanban.comment(dTask.id, `${MERGE_SKIP_PREFIX} 无法解析合入输入（缺 branch metadata / TARGET_BRANCH 标记 / repo 不存在），跳过自动合入`, 'system');
    return 'skipped';
  }
  return runMergeGate(kanban, state, dTask, input);
}
