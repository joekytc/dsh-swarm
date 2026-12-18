import { execFileSync } from 'node:child_process';
import { worktreeGitEnv } from './worktree-binding.js';
/** Save and start must compare the same paths, including whitespace and renames. */
export function planningDirtyFiles(repoDir, exclude) {
    try {
        const env = worktreeGitEnv();
        const status = execFileSync('git', ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z', '--no-renames',
            ...(exclude ? ['--', '.', `:(exclude,literal)${exclude}`] : [])], {
            cwd: repoDir, env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
        });
        return [...new Set(status.split('\0').filter(Boolean).map(line => line.slice(3)))].sort();
    }
    catch {
        return null;
    }
}
