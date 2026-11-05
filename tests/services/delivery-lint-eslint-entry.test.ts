import { describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, type KanbanConfig } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import type { Task } from '../../src/domain/types.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { prepareDeliveryWorktree } from '../../src/services/delivery-worktree.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision, seedV2TaskStateForDownstreamTest } from '../helpers/v2-admission-fixture.js';

describe('delivery lint entry without a trusted coverage runner', () => {
  it.each(['generic', 'unavailable'] as const)(
    'rejects %s and records the requested files without claiming coverage',
    { timeout: 30_000 },
    async scenario => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-lint-entry-')));
      const repo = join(root, 'repo');
      mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'test@example.invalid');
      writeFileSync(join(repo, 'package.json'), JSON.stringify({
        private: true,
        scripts: { lint: 'node -e "console.log(\'lint runner completed\')"' },
      }));
      writeFileSync(join(repo, 'first file.js'), 'export const first = 1;\n');
      writeFileSync(join(repo, 'second.js'), 'export const second = 1;\n');
      const entries = ['first file.js', 'package.json', 'second.js'].map(file =>
        `100644 blob ${git('hash-object', '-w', file)}\t${file}\n`).join('');
      const tree = execFileSync('git', ['-C', repo, 'mktree'], { input: entries, encoding: 'utf8' }).trim();
      const baselineSha = git('commit-tree', tree, '-m', 'baseline');
      git('update-ref', 'refs/heads/main', baselineSha);
      git('read-tree', baselineSha);

      const ctx = new Context();
      if (scenario === 'generic') {
        ctx.provide('shell' as never, {
          resolve: (request: Record<string, unknown>) => request,
          execute: async (request: { command: string; workdir: string }) => {
            const result = spawnSync('sh', ['-c', request.command], {
              cwd: request.workdir, env: process.env, encoding: 'utf8',
              timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
            });
            if (result.error) throw result.error;
            return {
              kill: () => true,
              result: async () => ({
                exitCode: result.status, signal: result.signal, timedOut: false, aborted: false, timeoutMs: 20_000,
                stdout: { text: result.stdout, truncated: false },
                stderr: { text: result.stderr, truncated: false },
              }),
            };
          },
        } as never);
      }
      const config = Config({ storageDir: join(root, 'storage'), contracts: { v2Admission: 'acceptance' } } as KanbanConfig);
      const provider = new KanbanProvider(ctx, config, new ConfigProvider(ctx, config, join(root, 'config')));
      const artifacts = new MemoryExecutionArtifacts();
      provider.setContractArtifactStore(artifacts);
      const fixture = contractFixture();
      const body = { ...fixture.policy.body, repo: { ...fixture.policy.body.repo, repoDir: repo, targetBranch: 'main', baselineSha } };
      const ref = { ...fixture.policy.ref, digest: canonicalDigest(body) };
      const approval = {
        ...fixture.index.approvals.get('approval-a')!, candidateDigest: ref.digest,
        context: { kind: 'planning' as const, sessionId: 'owner', repoDir: repo },
      };
      const policy = { ...fixture.policy, ref, body, sourceRefs: [approval.id] };
      const admission = approvedPolicyAdmission(policy, approval);
      await persistFixtureAcceptanceDecision(provider.service, admission.v2Admission, artifacts);
      const chain = await provider.service.createChain({
        title: 'delivery lint unverified coverage', ownerSessionId: 'owner', workspaceDir: repo,
        executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
      }, 'human');
      const spec = await provider.service.createSpecCard(chain.id, {
        problem: 'lint scope', solution: 'check delivery', user_stories: [],
        impl_decisions: [], testing: 'lint', out_of_scope: 'none',
      }, 'human');
      await provider.service.approveSpecCard(spec.id, 'human');
      // This gate fixture seeds only the D card; runtime reservation and binding use the real service.
      const task = await seedV2TaskStateForDownstreamTest(provider.service, {
        chainId: chain.id, title: 'delivery lint', assignee: 'd', mode: 'execute',
      });
      const target = { kind: 'task' as const, chainId: chain.id, taskId: task.id };
      const round = await provider.service.openRuntimeRound(target);
      const identity = await provider.service.reserveRuntimeAttempt(target, round.id);
      const anchor = await prepareDeliveryWorktree({
        chainId: chain.id, taskId: task.id, repoDir: repo, storageDir: join(root, 'delivery'),
        baseSha: baselineSha, sourceTaskId: null,
      });
      await provider.service.bindRuntimeDeliveryAnchor(identity, anchor);
      expect(provider.service.snapshotSync().runtime.adoptedChains.get(chain.id)?.deliveryAnchorVersion).toBe(1);
      expect(provider.service.snapshotSync().runtime.deliveryAnchors.get(task.id)).toMatchObject({
        ...anchor, chainId: chain.id, taskId: task.id, identity,
      });

      writeFileSync(join(anchor.worktreeDir, 'first file.js'), 'export const first = 2;\n');
      writeFileSync(join(anchor.worktreeDir, 'second.js'), 'export const second = 2;\n');
      execFileSync('git', ['-C', anchor.worktreeDir, 'commit', '-am', 'change sources'], { encoding: 'utf8' });
      const commitHash = execFileSync('git', ['-C', anchor.worktreeDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const lint = provider as unknown as {
        evaluateDeliveryLint(
          task: Task,
          context: { taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; branch: string; commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref },
        ): Promise<{ kind: string; reason?: string; evidenceRefs: readonly string[] }>;
      };
      const verdict = await lint.evaluateDeliveryLint(task, {
        taskId: task.id, taskChainId: chain.id, sessionId: task.sessionId,
        worktreeDir: anchor.worktreeDir, branch: anchor.branch, commitHash, policyRef: ref, planRef: fixture.plan.ref,
      });
      expect(verdict.kind).toBe('fail');
      expect(verdict.reason).toContain(scenario === 'generic'
        ? 'delivery-lint-coverage-unverified' : 'host shell runner is unavailable');
      expect(verdict.evidenceRefs).toHaveLength(1);
      const evidence = artifacts.json.get(verdict.evidenceRefs[0]!.split('@')[0]!) as {
        decision: string; requestedFiles: string[];
        result?: { coverage: string; exitCode: number | null; stdout?: { text: string } };
      };
      expect(evidence).toMatchObject({
        decision: 'fail',
        requestedFiles: ['first file.js', 'second.js'],
        result: { coverage: 'unverified', exitCode: scenario === 'generic' ? 0 : null },
      });
      expect(evidence.result).not.toHaveProperty('files');
      if (scenario === 'generic') {
        expect(evidence.result?.stdout?.text).toBe('lint runner completed\n');
      }
    },
  );
});
