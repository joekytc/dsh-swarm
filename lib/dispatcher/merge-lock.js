// src/dispatcher/merge-lock.ts
// 仓库级收尾锁：跨进程互斥与陈旧锁回收。
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { canonical, commonGitDir, realGitRun, redactGitError, safeRun } from './merge-git.js';
export const CLOSEOUT_LOCK_NAME = 'dsh-swarm-closeout.lock';
const CLOSEOUT_LOCK_OWNER = 'owner.json';
function lockOwnerAlive(owner) {
    if (owner.hostname !== hostname())
        return true;
    if (!Number.isInteger(owner.pid) || owner.pid <= 0)
        return true;
    try {
        process.kill(owner.pid, 0);
        return true;
    }
    catch (error) {
        return error.code !== 'ESRCH';
    }
}
/**
 * 仓库级收尾锁：跨进程互斥。
 * 锁目录内写持有者身份（pid/host/时间）；只有能确认持锁进程已退出时才回收。
 * 无法判断时保持停止，不删除他人锁。
 */
export function acquireCloseoutLock(repoDir, git = realGitRun) {
    const lockPath = join(commonGitDir(repoDir, git), CLOSEOUT_LOCK_NAME);
    const ownerPath = join(lockPath, CLOSEOUT_LOCK_OWNER);
    const owner = { pid: process.pid, hostname: hostname(), acquiredAt: Date.now() };
    try {
        mkdirSync(lockPath);
    }
    catch (error) {
        if (error.code !== 'EEXIST') {
            throw new Error('closeout lock could not be created: ' + redactGitError(error));
        }
        reclaimStaleCloseoutLock(lockPath, ownerPath);
    }
    const lock = lstatSync(lockPath);
    if (!lock.isDirectory())
        throw new Error('closeout lock path is not a directory');
    try {
        writeFileSync(ownerPath, JSON.stringify(owner), { flag: 'w' });
    }
    catch (error) {
        throw new Error('closeout lock owner could not be recorded: ' + redactGitError(error));
    }
    return () => {
        const current = lstatSync(lockPath);
        if (current.dev !== lock.dev || current.ino !== lock.ino || !current.isDirectory()) {
            throw new Error('closeout lock identity changed; lock was preserved');
        }
        try {
            try {
                unlinkSync(ownerPath);
            }
            catch { /* 持有者文件缺失时仍尝试删除空锁目录 */ }
            rmdirSync(lockPath);
        }
        catch (error) {
            // 释放失败：原子改名让出锁名并保留现场，避免残留锁永久阻塞该仓库的后续收尾。
            const displaced = `${lockPath}.released-${Date.now()}`;
            try {
                renameSync(lockPath, displaced);
                throw new Error('closeout lock was released by renaming it aside: ' + redactGitError(error));
            }
            catch (renameError) {
                if (renameError instanceof Error && renameError.message.startsWith('closeout lock was released by renaming')) {
                    throw renameError;
                }
                throw new Error('closeout lock could not be released: ' + redactGitError(renameError));
            }
        }
    };
}
function reclaimStaleCloseoutLock(lockPath, ownerPath) {
    const reclaimPath = `${lockPath}.reclaim`;
    try {
        mkdirSync(reclaimPath);
    }
    catch (error) {
        throw new Error('closeout lock recovery is already in progress or requires inspection: ' + redactGitError(error));
    }
    try {
        const previousOwner = readLockOwner(ownerPath);
        if (!previousOwner)
            throw new Error('closeout lock exists without a verifiable owner; manual inspection is required');
        if (lockOwnerAlive(previousOwner)) {
            throw new Error('closeout lock is held by another live closeout');
        }
        unlinkSync(ownerPath);
        rmdirSync(lockPath);
        mkdirSync(lockPath);
    }
    catch (error) {
        throw new Error('stale closeout lock could not be reclaimed: ' + redactGitError(error));
    }
    finally {
        rmdirSync(reclaimPath);
    }
}
/**
 * 收尾目标必须是 Git 仓库根。子目录或指向外部 Git 目录的路径都不能进入收尾，
 * 否则仓库级锁会落在未获授权的仓库里。
 */
export function resolveApprovedRepoRoot(repoDir, git = realGitRun) {
    if (!isAbsolute(repoDir) || !existsSync(repoDir))
        throw new Error('TARGET_REPO must be an existing absolute directory');
    const root = canonical(safeRun(git, ['rev-parse', '--show-toplevel'], repoDir));
    if (root !== canonical(repoDir))
        throw new Error('TARGET_REPO does not resolve to the Git repository root');
    return root;
}
function readLockOwner(ownerPath) {
    try {
        const parsed = JSON.parse(readFileSync(ownerPath, 'utf8'));
        if (typeof parsed?.pid !== 'number' || typeof parsed?.acquiredAt !== 'number')
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
