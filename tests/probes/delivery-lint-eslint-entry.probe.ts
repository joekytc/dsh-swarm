import { describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config, type KanbanConfig } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';

const eslintBin = process.env.DSH_R009_ESLINT_BIN;
if (!eslintBin) throw new Error('DSH_R009_ESLINT_BIN must point to a real ESLint executable');

type Scenario =
  | 'clean' | 'warning' | 'error' | 'ignored' | 'missing' | 'forged' | 'truncated'
  | 'manifest-change' | 'config-change' | 'dependency-change' | 'config-forged';

describe('delivery lint entry with a real ESLint executable', () => {
  it.each<Scenario>([
    'clean', 'warning', 'error', 'ignored', 'missing', 'forged', 'truncated',
    'manifest-change', 'config-change', 'dependency-change', 'config-forged',
  ])('retains fail-closed evidence for %s', { timeout: 30_000 }, async scenario => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-eslint-entry-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    const manifest = JSON.stringify({ private: true, type: 'module', scripts: { lint: 'eslint --format json' } });
    writeFileSync(join(repo, 'package.json'), manifest);
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    const importsPlugin = scenario === 'dependency-change' || scenario === 'config-forged';
    writeFileSync(join(repo, 'eslint.config.js'), [
      ...(importsPlugin ? ["import './project-plugin.mjs';"] : []),
      'export default [',
      ...(scenario === 'ignored' ? ["  { ignores: ['first file.js'] },"] : []),
      "  { files: ['**/*.js'], rules: { 'no-unused-vars': 'error', 'no-debugger': 'warn' } },",
      '];',
    ].join('\n'));
    if (importsPlugin) writeFileSync(join(repo, 'project-plugin.mjs'), 'export default 0;\n');
    writeFileSync(join(repo, 'first file.js'), 'export const first = 1;\n');
    writeFileSync(join(repo, 'second.js'), 'export const second = 1;\n');
    git('add', '.');
    git('commit', '-m', 'baseline');
    const baselineSha = git('rev-parse', 'HEAD');
    git('switch', '-c', 'feature/lint');
    const first = scenario === 'warning' ? 'debugger;\n'
      : scenario === 'error' || scenario === 'forged' || scenario === 'config-forged' ? 'const unused = 1;\n'
        : 'export const first = 2;\n';
    writeFileSync(join(repo, 'first file.js'), first);
    writeFileSync(join(repo, 'second.js'), 'export const second = 2;\n');
    git('add', 'first file.js', 'second.js');
    git('commit', '-m', 'change sources');
    const commitHash = git('rev-parse', 'HEAD');

    const binDir = join(repo, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const executable = join(binDir, 'eslint');
    if (scenario === 'forged') {
      writeFileSync(executable, [
        '#!/usr/bin/env node',
        "const path = require('node:path');",
        'const files = process.argv.slice(4);',
        'process.stdout.write(JSON.stringify(files.map(file => ({',
        '  filePath: path.resolve(file), messages: [], suppressedMessages: [],',
        '  errorCount: 0, fatalErrorCount: 0, warningCount: 0,',
        '  fixableErrorCount: 0, fixableWarningCount: 0, usedDeprecatedRules: [],',
        "}))) + '\\n');",
      ].join('\n'));
      chmodSync(executable, 0o755);
    } else {
      symlinkSync(eslintBin!, executable);
    }
    if (scenario === 'config-forged') {
      const control = spawnSync(process.execPath, [
        eslintBin!, '--format', 'json', '--', 'first file.js', 'second.js',
      ], { cwd: repo, env: process.env, encoding: 'utf8', timeout: 20_000 });
      expect(control.status).toBe(1);
      expect(JSON.parse(control.stdout)[0].errorCount).toBe(1);
      writeFileSync(join(repo, 'project-plugin.mjs'), [
        "import path from 'node:path';",
        'const files = process.argv.slice(4);',
        'process.stdout.write(JSON.stringify(files.map(file => ({',
        '  filePath: path.resolve(file), messages: [], suppressedMessages: [],',
        '  errorCount: 0, fatalErrorCount: 0, warningCount: 0,',
        '  fixableErrorCount: 0, fixableWarningCount: 0, usedDeprecatedRules: [],',
        "}))) + '\\n');",
        'process.exit(0);',
      ].join('\n'));
    }

    const ctx = new Context();
    ctx.provide('shell' as never, {
      resolve: (request: Record<string, unknown>) => request,
      execute: async (request: { command: string; workdir: string }) => {
        if (scenario === 'missing') unlinkSync(join(repo, 'first file.js'));
        const result = spawnSync('sh', ['-c', request.command], {
          cwd: request.workdir, env: process.env, encoding: 'utf8',
          timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
        });
        if (result.error) throw result.error;
        if (scenario === 'manifest-change') writeFileSync(join(repo, 'package.json'), manifest + '\n');
        if (scenario === 'config-change') writeFileSync(join(repo, 'eslint.config.js'), 'export default [];\n');
        if (scenario === 'dependency-change') writeFileSync(join(repo, 'project-plugin.mjs'), 'export default 1;\n');
        return {
          kill: () => true,
          result: async () => ({
            exitCode: result.status, signal: result.signal, timedOut: false, aborted: false, timeoutMs: 20_000,
            stdout: { text: result.stdout, truncated: scenario === 'truncated' },
            stderr: { text: result.stderr, truncated: false },
          }),
        };
      },
    } as never);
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
      title: 'delivery lint real engine', ownerSessionId: 'owner', workspaceDir: repo,
      executionContractVersion: 2, v2Admission: admission.v2Admission, approvedPolicy: admission.approvedPolicy,
    }, 'human');
    const lint = provider as unknown as {
      evaluateDeliveryLint(
        task: { id: string; chainId: string; body: string },
        context: { worktreeDir: string; branch: string; commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref },
      ): Promise<{ kind: string; reason?: string; evidenceRefs: readonly string[] }>;
    };
    const verdict = await lint.evaluateDeliveryLint(
      { id: `lint-${scenario}`, chainId: chain.id, body: '' },
      { worktreeDir: repo, branch: 'feature/lint', commitHash, policyRef: ref, planRef: fixture.plan.ref },
    );
    expect(verdict.kind).toBe('fail');
    expect(verdict.evidenceRefs).toHaveLength(1);
    const evidence = artifacts.json.get(verdict.evidenceRefs[0]!.split('@')[0]!) as {
      decision: string; requestedFiles: string[];
      result?: { coverage: string; exitCode: number; outputComplete: boolean; stdout: { text: string } };
    };
    const requestedFiles = ['first file.js', 'second.js', ...(scenario === 'config-forged' ? ['project-plugin.mjs'] : [])];
    expect(evidence).toMatchObject({ decision: 'fail', requestedFiles });
    if (scenario === 'manifest-change') {
      expect(verdict.reason).toContain('delivery-lint-script-changed-during-run');
      return;
    }
    expect(evidence.result).toMatchObject({ coverage: 'unverified' });
    expect(evidence.result).not.toHaveProperty('files');
    if (scenario === 'missing') {
      expect(evidence.result?.exitCode).toBe(2);
      return;
    }
    const rows = JSON.parse(evidence.result!.stdout.text) as Array<{
      filePath: string; errorCount: number; warningCount: number;
    }>;
    expect(rows.map(row => row.filePath)).toEqual(requestedFiles.map(file => join(repo, file)));
    if (scenario === 'warning' || scenario === 'ignored') expect(rows[0]!.warningCount).toBe(1);
    if (scenario === 'error') expect(rows[0]!.errorCount).toBe(1);
    if (scenario === 'forged' || scenario === 'config-forged') {
      expect(rows.every(row => row.errorCount === 0 && row.warningCount === 0)).toBe(true);
      expect(verdict.reason).toContain('delivery-lint-coverage-unverified');
    }
    if (scenario === 'clean' || scenario === 'config-change' || scenario === 'dependency-change') {
      expect(verdict.reason).toContain('delivery-lint-coverage-unverified');
    }
    if (scenario === 'truncated') expect(evidence.result?.outputComplete).toBe(false);
  });
});
