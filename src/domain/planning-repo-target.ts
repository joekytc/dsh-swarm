import { execFileSync } from 'node:child_process';
import { readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildRepoSlug } from './memory.js';
import { isHostAbsolutePath, resolveWorkspacePath } from './path-containment.js';

export type PlanningRepoTarget =
  | { kind: 'resolved'; targetDir: string; repoSlug: string; targetType: 'git' | 'greenfield' }
  | { kind: 'rejected'; code: string; reason: string; expectedPath?: string; actualPath?: string };

type GitProbe = { kind: 'git'; root: string } | { kind: 'greenfield' } | Extract<PlanningRepoTarget, { kind: 'rejected' }>;

const GIT_PROBE_TIMEOUT_MS = 2_000;

function rejected(
  code: string,
  reason: string,
  expectedPath?: string,
  actualPath?: string,
): Extract<PlanningRepoTarget, { kind: 'rejected' }> {
  return {
    kind: 'rejected', code, reason,
    ...(expectedPath ? { expectedPath } : {}),
    ...(actualPath ? { actualPath } : {}),
  };
}

function canonicalDirectory(rawPath: string, label: string): string | Extract<PlanningRepoTarget, { kind: 'rejected' }> {
  if (!rawPath.trim()) return rejected(`${label}-missing`, `${label} path is empty`);
  try {
    const canonicalPath = realpathSync(rawPath);
    if (!statSync(canonicalPath).isDirectory()) {
      return rejected(`${label}-invalid`, `${label} path is not a directory: ${canonicalPath}`, undefined, canonicalPath);
    }
    return canonicalPath;
  } catch (error) {
    return rejected(`${label}-missing`, `${label} directory is unavailable: ${rawPath} (${String(error)})`, undefined, rawPath);
  }
}

function probeGitRoot(directory: string): GitProbe {
  try {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!key.startsWith('GIT_')) env[key] = value;
    }
    env.LC_ALL = 'C';
    const output = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: GIT_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const root = output.trim();
    if (!root) return rejected('git-probe-failed', `Git root probe returned an empty path for ${directory}`);
    try {
      return { kind: 'git', root: realpathSync(root) };
    } catch (error) {
      return rejected('git-probe-failed', `Git root is not available: ${root} (${String(error)})`);
    }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number; stderr?: Buffer | string; killed?: boolean; signal?: string };
    const stderr = String(failure.stderr ?? '');
    if (failure.code === 'ETIMEDOUT' || (failure.killed && failure.signal)) {
      return rejected('git-probe-timeout', `Git root probe timed out after ${GIT_PROBE_TIMEOUT_MS} ms for ${directory}`);
    }
    if (failure.status === 128 && /not a git repository/i.test(stderr)) return { kind: 'greenfield' };
    return rejected('git-probe-failed', `Git root probe failed for ${directory}: ${stderr.trim() || failure.message || String(error)}`);
  }
}

type ChildGitRepo = { name: string; root: string };

function probeGreenfieldChildRepos(workspace: string): ChildGitRepo[] {
  let children: Dirent[];
  try {
    children = readdirSync(workspace, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  const repos: ChildGitRepo[] = [];
  for (const child of children) {
    const probe = probeGitRoot(join(workspace, child.name));
    if (probe.kind === 'git') repos.push({ name: child.name, root: probe.root });
  }
  return repos;
}

/** Before a checklist is read, its URL may name any direct repository in the container. */
export function planningRepoSlugs(workspaceDir: string): string[] {
  if (!isHostAbsolutePath(workspaceDir)) return [];
  const workspace = canonicalDirectory(workspaceDir, 'workspace');
  if (typeof workspace !== 'string') return [];
  const probe = probeGitRoot(workspace);
  if (probe.kind === 'rejected') return [];
  if (probe.kind === 'git') return [buildRepoSlug(probe.root)];
  const children = probeGreenfieldChildRepos(workspace);
  return children.length ? children.map(child => buildRepoSlug(child.root)) : [buildRepoSlug(workspace)];
}

function isImmediateChildRepo(workspace: string, repoRoot: string): boolean {
  try {
    return realpathSync(dirname(repoRoot)) === workspace;
  } catch {
    return false;
  }
}

function resolvedGitTarget(targetDir: string): PlanningRepoTarget {
  return { kind: 'resolved', targetDir, repoSlug: buildRepoSlug(targetDir), targetType: 'git' };
}

/**
 * Bind a model-supplied repository path to one repository captured by /plan:.
 * When the captured workspace is greenfield, an explicit path wins if it resolves
 * to an immediate child Git repository; the alphabetically first child is only
 * the deterministic fallback. One chain still has exactly one primary repo.
 */
export function resolvePlanningRepoTarget(workspaceDir: string | null, requestedPath?: string): PlanningRepoTarget {
  if (workspaceDir === null || !isHostAbsolutePath(workspaceDir)) {
    return rejected('workspace-missing', 'No captured planning workspace is available. Run the planning route to capture the target workspace first.');
  }

  const workspace = canonicalDirectory(workspaceDir, 'workspace');
  if (typeof workspace !== 'string') return workspace;
  if (requestedPath !== undefined) {
    const absolute = resolveWorkspacePath(workspace, requestedPath);
    if (!absolute) return rejected('requested-path-invalid', 'Use a workspace-relative path or a fully qualified local path.');
    requestedPath = absolute;
  }
  const workspaceProbe = probeGitRoot(workspace);
  if (workspaceProbe.kind === 'rejected') return workspaceProbe;

  if (workspaceProbe.kind === 'git') {
    const targetDir = workspaceProbe.root;
    if (requestedPath !== undefined) {
      const requested = canonicalDirectory(requestedPath, 'requested-path');
      if (typeof requested !== 'string') {
        return rejected(requested.code, requested.reason, targetDir, requested.actualPath ?? requestedPath);
      }
      const requestedProbe = probeGitRoot(requested);
      if (requestedProbe.kind === 'rejected') {
        return rejected(requestedProbe.code, requestedProbe.reason, targetDir, requested);
      }
      const actualPath = requestedProbe.kind === 'git' ? requestedProbe.root : requested;
      if (actualPath !== targetDir) {
        return rejected('workspace-mismatch', `Requested path does not match the captured repository; retry with ${targetDir}`, targetDir, actualPath);
      }
    }
    return resolvedGitTarget(targetDir);
  }

  const childRepos = () => probeGreenfieldChildRepos(workspace);
  const fallbackDir = (children: ChildGitRepo[]) => children[0]?.root ?? workspace;

  if (requestedPath !== undefined) {
    const requested = canonicalDirectory(requestedPath, 'requested-path');
    if (typeof requested !== 'string') {
      const children = childRepos();
      return rejected(requested.code, requested.reason, fallbackDir(children), requested.actualPath ?? requestedPath);
    }
    if (requested !== workspace) {
      const requestedProbe = probeGitRoot(requested);
      if (requestedProbe.kind === 'git' && isImmediateChildRepo(workspace, requestedProbe.root)) {
        return resolvedGitTarget(requestedProbe.root);
      }
      const children = childRepos();
      const expectedPath = fallbackDir(children);
      const actualPath = requestedProbe.kind === 'git' ? requestedProbe.root : requested;
      if (requestedProbe.kind === 'rejected') {
        return rejected(requestedProbe.code, requestedProbe.reason, expectedPath, actualPath);
      }
      const available = children.map(repo => repo.name).join(', ') || '(none)';
      return rejected('workspace-mismatch',
        `Requested path must be an immediate child Git repository of the captured workspace; available child repositories: ${available}; fallback is ${expectedPath}`,
        expectedPath, actualPath);
    }
  }

  const children = childRepos();
  const first = children[0];
  if (first) return resolvedGitTarget(first.root);
  return { kind: 'resolved', targetDir: workspace, repoSlug: buildRepoSlug(workspace), targetType: 'greenfield' };
}
