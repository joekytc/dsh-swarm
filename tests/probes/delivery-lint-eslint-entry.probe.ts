import { describe, expect, it } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Config, type KanbanConfig } from '../../src/config.js';
import { canonicalDigest } from '../../src/domain/execution-contract.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { KanbanProvider } from '../../src/services/kanban-provider.js';
import { contractFixture } from '../helpers/contract-fixtures.js';
import { MemoryExecutionArtifacts } from '../helpers/contract-execution-fixture.js';
import { approvedPolicyAdmission, persistFixtureAcceptanceDecision } from '../helpers/v2-admission-fixture.js';

const eslintBin = process.env.DSH_R009_ESLINT_BIN;
if (!eslintBin) throw new Error('DSH_R009_ESLINT_BIN must point to a real ESLint executable');
const eslintPackageRoot = dirname(dirname(realpathSync(eslintBin)));
const eslintPackage = JSON.parse(readFileSync(join(eslintPackageRoot, 'package.json'), 'utf8')) as { version: string };

type Scenario =
  | 'clean' | 'warning' | 'error' | 'ignored' | 'missing' | 'forged' | 'truncated'
  | 'manifest-change' | 'config-change' | 'dependency-change' | 'config-forged'
  | 'large-lock' | 'large-lock-change';

describe('delivery lint entry with a real ESLint executable', () => {
  it.each<Scenario>([
    'clean', 'warning', 'error', 'ignored', 'missing', 'forged', 'truncated',
    'manifest-change', 'config-change', 'dependency-change', 'config-forged', 'large-lock', 'large-lock-change',
  ])('retains fail-closed evidence for %s', { timeout: 30_000 }, async scenario => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'delivery-eslint-entry-')));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'test');
    git('config', 'user.email', 'test@example.invalid');
    const manifest = JSON.stringify({
      private: true,
      type: 'module',
      packageManager: 'pnpm@9.15.9',
      scripts: { lint: 'eslint --max-warnings 0' },
      devDependencies: { eslint: `^${eslintPackage.version}` },
    });
    writeFileSync(join(repo, 'package.json'), manifest);
    writeFileSync(join(repo, 'pnpm-lock.yaml'), [
      'lockfileVersion: 9.0',
      'importers:',
      '  .:',
      '    devDependencies:',
      '      eslint:',
      `        specifier: ^${eslintPackage.version}`,
      `        version: ${eslintPackage.version}`,
      'packages:',
      `  eslint@${eslintPackage.version}:`,
      '    resolution: {integrity: sha512-test}',
      ...(scenario.startsWith('large-lock') ? [`# ${'x'.repeat(140_000)}`] : []),
      '',
    ].join('\n'));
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
    if (scenario === 'large-lock-change') {
      writeFileSync(join(repo, 'pnpm-lock.yaml'), 'changed lockfile\n');
    }

    const binDir = join(repo, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync(eslintPackageRoot, join(repo, 'node_modules', 'eslint'), 'dir');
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
      trustedChangedFiles: (task: unknown, context: unknown) => Promise<{ files: string[]; baseSha: string } | null>;
      verifyDeliveryLintEvidence(
        refs: readonly string[],
        task: { id: string; chainId: string; body: string },
        context: {
          taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; branch: string;
          commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref;
        },
      ): Promise<boolean>;
      evaluateDeliveryLint(
        task: { id: string; chainId: string; body: string },
        context: {
          taskId: string; taskChainId: string; sessionId: string; worktreeDir: string; branch: string;
          commitHash: string; policyRef: typeof ref; planRef: typeof fixture.plan.ref;
        },
      ): Promise<{ kind: string; reason?: string; evidenceRefs: readonly string[] }>;
    };
    lint.trustedChangedFiles = async () => ({
      files: ['first file.js', 'second.js', ...(scenario === 'config-forged' ? ['project-plugin.mjs'] : [])],
      baseSha: baselineSha,
    });
    const task = { id: `lint-${scenario}`, chainId: chain.id, body: '' };
    const context = {
      taskId: task.id, taskChainId: chain.id, sessionId: task.id,
      worktreeDir: repo, branch: 'feature/lint', commitHash, policyRef: ref, planRef: fixture.plan.ref,
    };
    const verdict = await lint.evaluateDeliveryLint(task, context);
    const passes = scenario === 'clean' || scenario === 'large-lock';
    expect(verdict.kind).toBe(passes ? 'pass' : 'fail');
    expect(verdict.evidenceRefs).toHaveLength(1);
    const evidence = artifacts.json.get(verdict.evidenceRefs[0]!.split('@')[0]!) as {
      decision: string; requestedFiles: string[];
      result?: {
        coverage: string; exitCode: number | null; outputComplete: boolean;
        stdout?: { text: string };
        files?: Array<{ path: string; errors: number; warnings: number; ignored?: boolean }>;
      };
    };
    const requestedFiles = ['first file.js', 'second.js', ...(scenario === 'config-forged' ? ['project-plugin.mjs'] : [])];
    expect(evidence).toMatchObject({ decision: passes ? 'pass' : 'fail', requestedFiles });
    if (scenario === 'manifest-change') {
      expect(verdict.reason).toContain('delivery-lint-script-changed-during-run');
      return;
    }
    if (passes || scenario === 'warning' || scenario === 'error') {
      expect(evidence.result).toMatchObject({ coverage: 'verified', outputComplete: true });
      expect(evidence.result?.files).toHaveLength(2);
      if (passes) {
        expect(evidence.result?.files?.every(row => row.errors === 0 && row.warnings === 0)).toBe(true);
        expect(await lint.verifyDeliveryLintEvidence(verdict.evidenceRefs, task, context)).toBe(true);
        writeFileSync(join(repo, 'first file.js'), 'export const first = 3;\n');
        expect(await lint.verifyDeliveryLintEvidence(verdict.evidenceRefs, task, context)).toBe(false);
        return;
      }
      expect(verdict.reason).toContain('delivery-lint-not-clean');
      return;
    }
    expect(evidence.result).toMatchObject({ coverage: 'unverified' });
    if (scenario === 'ignored') {
      expect(evidence.result?.files?.find(row => row.path === 'first file.js')?.ignored).toBe(true);
    } else {
      expect(evidence.result).not.toHaveProperty('files');
    }
    expect(verdict.reason).toContain('delivery-lint-coverage-unverified');
  });
});
