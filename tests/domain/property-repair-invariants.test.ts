import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { claimRuntimeSlot, releaseRuntimeSlot, type DispatcherTeardown } from '../../src/dispatcher/assembly.js';
import { canonicalExecutionSourceRefs } from '../../src/domain/contract-policy.js';
import {
  sourceLikeChangedFiles,
  verifiedNoCodeChangeEvidence,
  type NoCodeChangeFacts,
} from '../../src/domain/delivery-evidence.js';
import { resolveReworkDeliverySource } from '../../src/services/delivery-worktree.js';
import {
  certifiesAssessmentCategory,
  expectedAssessmentCategories,
  type RunAssessment,
} from '../../src/domain/execution-contract.js';
import { executionArgv } from '../../src/services/contract-execution.js';
import type { Handoff } from '../../src/domain/types.js';

const ROOT = process.cwd();
const CASES = 600;
const SLOT = Symbol.for('dsh-swarm.dispatcher.runtime');

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(next: () => number, values: readonly T[]): T {
  return values[Math.floor(next() * values.length)]!;
}

function sample(next: () => number): string {
  const alphabet = 'abcXYZ019_-./#: ';
  let value = '';
  const length = Math.floor(next() * 24);
  for (let index = 0; index < length; index += 1) value += alphabet[Math.floor(next() * alphabet.length)];
  return value;
}

function handoffWithBundle(commitHash: string, scenarioRefs: string[], verificationRefs: string[]): Handoff {
  return {
    summary: 'property fixture',
    completedAt: 1,
    metadata: {
      no_code_change: {
        commit_hash: commitHash,
        scenario_refs: scenarioRefs,
        verification_refs: verificationRefs,
      },
    },
  };
}

describe('repair invariants / property checks', () => {
  it('canonicalExecutionSourceRefs never turns evidence refs or prose into file paths', () => {
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = random(seed);
      const refs: Array<string | null> = [];
      for (let index = 0; index < 12; index += 1) {
        const kind = Math.floor(next() * 7);
        if (kind === 0) refs.push(`sc_${Math.floor(next() * 1000)}:testing`);
        else if (kind === 1) refs.push(`artifact sha256:${'a'.repeat(64)}`);
        else if (kind === 2) refs.push(`src/file-${index}.ts:${1 + Math.floor(next() * 50)}`);
        else if (kind === 3) refs.push(`docs/file-${index}.md#section`);
        else if (kind === 4) refs.push(`src/file-${index}.ts ${Math.floor(next() * 50)}`);
        else if (kind === 5) refs.push(null);
        else refs.push(sample(next));
      }
      const result = canonicalExecutionSourceRefs(refs.filter((ref): ref is string => ref !== null));

      expect(new Set(result).size, `duplicate at seed ${seed}`).toBe(result.length);
      for (const path of result) {
        expect(path, `whitespace survived at seed ${seed}`).not.toMatch(/\s/);
        expect(path, `scheme survived at seed ${seed}`).not.toMatch(/^[a-zA-Z][a-zA-Z0-9+._-]*:/);
        expect(path, `fragment survived at seed ${seed}`).not.toContain('#');
        expect(path, `line suffix survived at seed ${seed}`).not.toMatch(/:\d+(?:-\d+)?$/);
        expect(path.split('/').includes('..'), `parent segment survived at seed ${seed}`).toBe(false);
      }
      if (refs.includes('src/file-2.ts')) expect(result).toContain('src/file-2.ts');
    }
  });

  it('sourceLikeChangedFiles is exactly deduplicated source-like relative paths', () => {
    const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.py', '.go', '.rs', '.vue', '.css'];
    const noise = ['README.md', 'docs/a.md', 'assets/a.png', '../evil.ts', '/abs/a.ts', 'src/a.ts.bak', ''];
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = random(seed);
      const input: string[] = [];
      for (let index = 0; index < 16; index += 1) {
        input.push(next() < 0.7
          ? `src/file-${Math.floor(next() * 8)}${pick(next, extensions)}`
          : pick(next, noise));
      }
      const result = sourceLikeChangedFiles(input);
      const expected = [...new Set(input.filter(file => {
        if (!file || file.split('/').includes('..')) return false;
        return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|dart|scala|swift|c|h|cc|cpp|cs|php|rb|sh|sql|vue|svelte|css|scss)$/i.test(file);
      }))];
      expect(result, `seed ${seed}`).toEqual(expected);
    }
  });

  it('verifiedNoCodeChangeEvidence accepts only bundles bound to persisted facts', () => {
    const categories = ['satisfied', 'command-completed', 'true-test-failure', 'expected-red', 'infrastructure', 'zero-tests', 'stale', 'unknown'] as const;
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = random(seed);
      const verificationType = pick<'test' | 'command' | undefined>(next, ['test', 'command', undefined]);
      const categoriesForType = expectedAssessmentCategories(verificationType);
      for (const category of categories) {
        expect(certifiesAssessmentCategory(verificationType, category), `seed ${seed}`)
          .toBe((categoriesForType as readonly string[]).includes(category));
      }
      expect(certifiesAssessmentCategory('test', 'command-completed')).toBe(false);
      expect(certifiesAssessmentCategory('command', 'satisfied')).toBe(false);
      expect(certifiesAssessmentCategory(undefined, 'satisfied')).toBe(true);
      expect(certifiesAssessmentCategory(undefined, 'command-completed')).toBe(true);

      const commit = `h${seed}`;
      const scenarios = [`scenario-${Math.floor(next() * 5)}`, `scenario-${Math.floor(next() * 5)}`];
      const runs = [`run-${Math.floor(next() * 5)}`];
      const bundle = handoffWithBundle(commit, scenarios, runs);
      const facts: NoCodeChangeFacts = {
        headSha: commit,
        approvedScenarioRefs: [...scenarios, `extra-${seed}`],
        verificationRunIds: [...runs],
      };
      expect(verifiedNoCodeChangeEvidence(bundle, facts), `valid bundle seed ${seed}`).not.toBeNull();
      expect(verifiedNoCodeChangeEvidence(bundle, { ...facts, headSha: null }), `null head seed ${seed}`).toBeNull();
      expect(verifiedNoCodeChangeEvidence(bundle, { ...facts, headSha: 'wrong' }), `wrong head seed ${seed}`).toBeNull();
      expect(verifiedNoCodeChangeEvidence(bundle, { ...facts, approvedScenarioRefs: [] }), `unapproved scenario seed ${seed}`).toBeNull();
      expect(verifiedNoCodeChangeEvidence(bundle, { ...facts, verificationRunIds: [] }), `unpersisted run seed ${seed}`).toBeNull();
    }
  });

  it('executionArgv prepends runner exactly once and never doubles launchers', () => {
    const launchers = ['npm', 'pnpm', 'yarn', 'bun', 'npx', 'pnpx', 'bunx', 'corepack'];
    for (let seed = 1; seed <= CASES; seed += 1) {
      const next = random(seed);
      const runner = pick(next, [null, 'pnpm', 'npm', 'yarn', 'npx', 'custom-runner']);
      const argv = Array.from({ length: 1 + Math.floor(next() * 4) }, () => sample(next).trim() || 'lint');
      const result = executionArgv(runner, argv);

      expect(result.length >= argv.length).toBe(true);
      expect(result.slice(-argv.length)).toEqual(argv);
      if (runner === null || argv.length === 0) {
        expect(result).toEqual(argv);
        continue;
      }
      if (argv[0] === runner || launchers.includes(argv[0]!) || argv[0]!.includes('/') || argv[0]!.includes('\\')) {
        expect(result).toEqual(argv);
      } else {
        expect(result).toEqual([runner, ...argv]);
      }
      expect(result.filter((token, index) => token === runner && index === 0).length).toBeLessThanOrEqual(1);
    }
  });

  it('V2 completion source has no lint adapter resurrection', () => {
    const sourcePath = join(ROOT, 'src/services/kanban-provider.ts');
    const source = readFileSync(sourcePath, 'utf8');
    const libPath = join(ROOT, 'lib/services/kanban-provider.js');
    const lib = readFileSync(libPath, 'utf8');
    const forbidden = ['delivery-lint-gate', 'evaluateDeliveryLint', 'verifyDeliveryLintEvidence'];
    for (const marker of forbidden) {
      expect(source, `${marker} in ${sourcePath}`).not.toContain(marker);
      expect(lib, `${marker} in ${libPath}`).not.toContain(marker);
    }
  });

  it('assessment certification is disjoint for declared verification types', () => {
    const categories: RunAssessment['category'][] = ['satisfied', 'command-completed', 'true-test-failure', 'expected-red', 'infrastructure', 'zero-tests', 'stale', 'unknown'];
    expect(categories.filter(category => certifiesAssessmentCategory('test', category))).toEqual(['satisfied']);
    expect(categories.filter(category => certifiesAssessmentCategory('command', category))).toEqual(['command-completed']);
    expect(categories.filter(category => certifiesAssessmentCategory(undefined, category))).toEqual(['satisfied', 'command-completed']);
  });

  it('runtime slot always owns at most one live dispatcher after arbitrary claim/release sequences', () => {
    function teardown(name: string, throwOnStop = false): DispatcherTeardown & { name: string; stops: number } {
      return {
        name,
        stops: 0,
        stop() {
          this.stops += 1;
          if (throwOnStop) throw new Error(`stop failed: ${this.name}`);
        },
      };
    }
    const log = '/dev/null';
    for (let seed = 1; seed <= CASES; seed += 1) {
      delete (globalThis as unknown as Record<symbol, unknown>)[SLOT];
      const next = random(seed);
      const instances = Array.from({ length: 8 }, (_unused, index) => teardown(`d${index}`, index % 5 === 0));
      let installed: (typeof instances)[number] | undefined;
      for (let step = 0; step < 20; step += 1) {
        const instance = pick(next, instances);
        if (next() < 0.25) {
          releaseRuntimeSlot(instance);
          if (installed === instance) installed = undefined;
        } else {
          const previous = installed;
          const stopsBefore = instance.stops;
          claimRuntimeSlot(instance, log);
          if (previous && previous !== instance) expect(previous.stops, `previous not stopped at seed ${seed}`).toBeGreaterThan(0);
          if (instance === installed) expect(instance.stops, `self reclaimed at seed ${seed}`).toBe(stopsBefore);
          installed = instance;
        }
        const slot = (globalThis as unknown as Record<symbol, unknown>)[SLOT];
        expect(slot === undefined || slot === installed, `slot mismatch at seed ${seed}`).toBe(true);
      }
      delete (globalThis as unknown as Record<symbol, unknown>)[SLOT];
    }
  });

  it('rework delivery source binds recorded directory and reported commit without accepting contradictions', () => {
    for (let seed = 1; seed <= CASES; seed += 1) {
      const directory = `/repo/.worktrees/repo-${seed}`;
      const commit = `c${seed}`.repeat(8);
      const branch = `feat/${seed}-worktree`;
      const recorded = { worktreeDir: directory, baseSha: 'baseline' };
      expect(resolveReworkDeliverySource({
        anchor: recorded,
        handoffMetadata: { worktree_dir: directory, commit_hash: commit, branch },
      })).toEqual({ directory, branch, commit });
      expect(() => resolveReworkDeliverySource({
        anchor: recorded,
        handoffMetadata: { worktree_dir: '/other', commit_hash: commit, branch },
      })).toThrow(/disagrees/);
      expect(() => resolveReworkDeliverySource({
        anchor: recorded,
        handoffMetadata: { worktree_dir: directory, commit_hash: '  ', branch },
      })).toThrow(/commit/);
      expect(() => resolveReworkDeliverySource({
        anchor: recorded,
        handoffMetadata: { worktree_dir: directory, commit_hash: commit, branch: '' },
      })).toThrow(/branch/);
    }
  });

  it('legacy-only test suites stay removed from the V2 test tree', () => {
    const removed = [
      'tests/dispatcher/legacy-delivery-contract.test.ts',
      'tests/dispatcher/legacy-delivery-contract-receiver.test.ts',
      'tests/dispatcher/legacy-delivery-contract-invariant.test.ts',
      'tests/redteam/gate-relay-contract.test.ts',
      'tests/roles/tdd-prompt-consistency.test.ts',
    ];
    for (const relativePath of removed) {
      let exists = true;
      try { readFileSync(join(ROOT, relativePath)); } catch { exists = false; }
      expect(exists, `${relativePath} was restored`).toBe(false);
    }
  });

  it('watchdog reclaim baseline uses newest host activity, not heartbeat alone', () => {
    const source = readFileSync(join(ROOT, 'src/dispatcher/watchdog.ts'), 'utf8');
    expect(source).toContain('Math.max(');
    expect(source).toContain("event.kind !== 'task/claimed' && event.kind !== 'runtime/attempt-started'");
    expect(source).toContain('this.lastActivityAt(state, t.id)');

    const domain = readFileSync(join(ROOT, 'src/domain/kanban-service.ts'), 'utf8');
    expect(domain).toContain('const STALE_RECLAIM_REASON = /^stale-reclaim:/u');
    expect(domain).toContain('blockEpoch');
  });
});
