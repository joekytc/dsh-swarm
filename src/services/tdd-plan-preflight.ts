import { originTrackingRef } from '../domain/branch-name.js';
import { worktreeGitEnv } from './worktree-binding.js';
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { activeTddCommand, splitTddSource, deriveTddTestScope, type TddTestScope, validateTddPlan } from '../domain/tdd-plan.js';
import { canonicalDigest, type ArtifactRef, type ContractArtifactStore } from '../domain/execution-contract.js';
import { parseProjectMethodSourceRef, readProjectMethodArgv } from '../domain/project-method.js';

const execFileAsync = promisify(execFile);

export type TddPlanPreflightResult =
  | {
      ok: true;
      baseline: { ref: string; sha: string } | null;
      scope: TddTestScope | null;
      source: { ok: true; path: string | null; anchor: string | null };
    }
  | {
      ok: false;
      code: 'tdd-baseline-unresolved' | 'tdd-source-unverified' | 'tdd-runner-already-available' | 'tdd-plan-invalid' | 'tdd-runner-undetermined' | 'tdd-test-pattern-ambiguous' | 'tdd-scan-incomplete';
      reason: string;
      baseline?: { ref: string; sha: string } | null;
      evidence?: string[];
      scan?: RunnerScan;
      customScriptFacts?: CustomScriptFact[];
      recommendation?: { runner: string; command: string[]; source: string; testPattern: string[]; evidence: string[] };
    };

export interface RunnerScan {
  complete: boolean;
  outcomes: Array<{ path: string; status: 'observed' | 'absent' | 'unreadable' | 'unexamined' }>;
  errors: Array<{ operation: 'enumerate' | 'read'; path: string; code: string }>;
}

export interface CustomScriptFact {
  source: string;
  command: string;
  localTargets: string[];
}

export interface RunnerScanArtifactRecord {
  version: 1;
  kind: 'tdd-runner-scan';
  context: { repoDir: string; targetBranch: string | null; baseline: { ref: string; sha: string } | null };
  scan: RunnerScan;
  evidence: string[];
  customScriptFacts: CustomScriptFact[];
  recommendation: RunnerRecommendation | null;
  sourceRefs: string[];
}

export function createRunnerScanArtifactRecord(input: {
  repoDir: string;
  targetBranch: string | null;
  baseline: { ref: string; sha: string } | null;
  scan: RunnerScan;
  evidence?: readonly string[];
  customScriptFacts?: readonly CustomScriptFact[];
  recommendation?: RunnerRecommendation;
}): RunnerScanArtifactRecord | null {
  if (!input.repoDir.trim() || (input.targetBranch !== null && typeof input.targetBranch !== 'string')) return null;
  if (!validRunnerScan(input.scan) || !validBaseline(input.baseline)) return null;
  const evidence = normalizeScanRefs(input.evidence ?? []);
  const customScriptFacts = normalizeCustomScriptFacts(input.customScriptFacts ?? []);
  const recommendation = normalizeRecommendation(input.recommendation);
  if (!evidence || !customScriptFacts || (input.recommendation && !recommendation)) return null;
  const sourceRefs = normalizeScanRefs([
    ...input.scan.outcomes.map(({ path }) => path),
    ...input.scan.errors.map(({ path }) => path),
    ...evidence,
    ...customScriptFacts.flatMap(({ source, localTargets }) => [source, ...localTargets]),
    ...(recommendation ? [recommendation.source, ...recommendation.evidence, ...recommendation.testPattern] : []),
  ]);
  if (!sourceRefs) return null;
  return {
    version: 1,
    kind: 'tdd-runner-scan',
    context: { repoDir: input.repoDir, targetBranch: input.targetBranch, baseline: input.baseline ? { ...input.baseline } : null },
    scan: structuredClone(input.scan), evidence,
    customScriptFacts, recommendation,
    sourceRefs,
  };
}

export async function persistRunnerScanArtifact(
  store: ContractArtifactStore | undefined,
  record: RunnerScanArtifactRecord,
): Promise<{ ok: true; ref: ArtifactRef; record: RunnerScanArtifactRecord } | { ok: false; reason: 'store-unavailable' | 'record-invalid' | 'store-failed' }> {
  if (!store || typeof store.putJson !== 'function' || typeof store.readJson !== 'function') return { ok: false, reason: 'store-unavailable' };
  if (!isRunnerScanArtifactRecord(record)) return { ok: false, reason: 'record-invalid' };
  try {
    const rawRef = await store.putJson(record);
    const ref = normalizeRunnerScanArtifactRef(rawRef);
    if (!ref || ref.complete !== true || ref.mediaType !== 'application/json' || ref.sha256 !== canonicalDigest(record)) return { ok: false, reason: 'store-failed' };
    const readBack = await store.readJson(ref);
    if (canonicalDigest(readBack) !== canonicalDigest(record)) return { ok: false, reason: 'store-failed' };
    return { ok: true, ref, record: structuredClone(record) };
  } catch { return { ok: false, reason: 'store-failed' }; }
}

export async function readRunnerScanArtifact(
  store: ContractArtifactStore | undefined,
  rawRef: unknown,
  expected: { repoDir: string; targetBranch?: string | null; baselineSha?: string | null },
): Promise<{ ok: true; ref: ArtifactRef; record: RunnerScanArtifactRecord } | { ok: false; reason: 'store-unavailable' | 'invalid-ref' | 'artifact-unavailable' | 'artifact-invalid' | 'context-mismatch' }> {
  if (!store || typeof store.readJson !== 'function') return { ok: false, reason: 'store-unavailable' };
  const ref = normalizeRunnerScanArtifactRef(rawRef);
  if (!ref || ref.complete !== true || ref.mediaType !== 'application/json') return { ok: false, reason: 'invalid-ref' };
  let raw: unknown;
  try { raw = await store.readJson(ref); } catch { return { ok: false, reason: 'artifact-unavailable' }; }
  if (!isRunnerScanArtifactRecord(raw) || canonicalDigest(raw) !== ref.sha256) return { ok: false, reason: 'artifact-invalid' };
  if (raw.context.repoDir !== expected.repoDir
    || (expected.targetBranch !== undefined && raw.context.targetBranch !== expected.targetBranch)
    || (expected.baselineSha !== undefined && (raw.context.baseline?.sha ?? null) !== expected.baselineSha)) return { ok: false, reason: 'context-mismatch' };
  return { ok: true, ref, record: structuredClone(raw) };
}

function normalizeRunnerScanArtifactRef(raw: unknown): ArtifactRef | null {
  if (!plainRecord(raw) || Object.keys(raw).length !== 4
    || !['path', 'sha256', 'mediaType', 'complete'].every(key => Object.hasOwn(raw, key))) return null;
  if (typeof raw.path !== 'string' || !raw.path.trim() || typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256)
    || typeof raw.mediaType !== 'string' || typeof raw.complete !== 'boolean') return null;
  return raw as unknown as ArtifactRef;
}

function normalizeScanRefs(raw: readonly string[]): string[] | null {
  const values: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return null;
    const normalized = value.trim();
    const path = normalized.split('#', 1)[0]!;
    if (/^(?:[a-z]:|[\\/])/i.test(path) || path.split(/[\\/]/).includes('..')) return null;
    values.push(normalized);
  }
  return [...new Set(values)].sort();
}

function normalizeCustomScriptFacts(raw: readonly CustomScriptFact[]): CustomScriptFact[] | null {
  const output: CustomScriptFact[] = [];
  for (const fact of raw) {
    if (!plainRecord(fact) || typeof fact.source !== 'string' || !fact.source.trim()
      || typeof fact.command !== 'string' || !fact.command.trim() || !Array.isArray(fact.localTargets)) return null;
    const localTargets = normalizeScanRefs(fact.localTargets);
    if (!localTargets) return null;
    output.push({ source: fact.source.trim(), command: fact.command, localTargets });
  }
  return output.sort((a, b) => a.source.localeCompare(b.source));
}

function normalizeRecommendation(raw: RunnerRecommendation | undefined): RunnerRecommendation | null {
  if (raw === undefined) return null;
  if (!plainRecord(raw) || typeof raw.runner !== 'string' || !raw.runner.trim() || typeof raw.source !== 'string' || !raw.source.trim()
    || !Array.isArray(raw.command) || !raw.command.length || !raw.command.every(value => typeof value === 'string')
    || !Array.isArray(raw.testPattern) || !raw.testPattern.length || !raw.testPattern.every(value => typeof value === 'string')
    || !Array.isArray(raw.evidence) || !raw.evidence.every(value => typeof value === 'string')) return null;
  const evidence = normalizeScanRefs(raw.evidence);
  const testPattern = normalizeScanRefs(raw.testPattern);
  if (!evidence || !testPattern) return null;
  return { runner: raw.runner, command: [...raw.command], source: raw.source, testPattern, evidence };
}

function validRunnerScan(raw: unknown): raw is RunnerScan {
  if (!plainRecord(raw) || Object.keys(raw).length !== 3 || typeof raw.complete !== 'boolean'
    || !Array.isArray(raw.outcomes) || !Array.isArray(raw.errors)) return false;
  const seen = new Set<string>();
  for (const outcome of raw.outcomes) {
    if (!plainRecord(outcome) || Object.keys(outcome).length !== 2 || typeof outcome.path !== 'string' || !outcome.path.trim()
      || !['observed', 'absent', 'unreadable', 'unexamined'].includes(String(outcome.status)) || seen.has(outcome.path)) return false;
    seen.add(outcome.path);
  }
  for (const error of raw.errors) {
    if (!plainRecord(error) || Object.keys(error).length !== 3 || !['enumerate', 'read'].includes(String(error.operation))
      || typeof error.path !== 'string' || typeof error.code !== 'string' || !error.code.trim()) return false;
  }
  return raw.complete === (raw.errors.length === 0 && !raw.outcomes.some((item: { status: string }) => item.status === 'unexamined' || item.status === 'unreadable'));
}

function validBaseline(raw: unknown): raw is { ref: string; sha: string } | null {
  return raw === null || (plainRecord(raw) && Object.keys(raw).length === 2 && typeof raw.ref === 'string' && !!raw.ref.trim()
    && typeof raw.sha === 'string' && /^[a-f0-9]{40,64}$/.test(raw.sha));
}

function plainRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.getPrototypeOf(raw) === Object.prototype;
}

function isRunnerScanArtifactRecord(raw: unknown): raw is RunnerScanArtifactRecord {
  if (!plainRecord(raw) || Object.keys(raw).length !== 8
    || !['version', 'kind', 'context', 'scan', 'evidence', 'customScriptFacts', 'recommendation', 'sourceRefs'].every(key => Object.hasOwn(raw, key))) return false;
  const context = raw.context;
  if (!plainRecord(context) || Object.keys(context).length !== 3 || typeof context.repoDir !== 'string' || !context.repoDir.trim()
    || (context.targetBranch !== null && typeof context.targetBranch !== 'string') || !validBaseline(context.baseline)) return false;
  const normalized = createRunnerScanArtifactRecord({
    repoDir: context.repoDir, targetBranch: context.targetBranch as string | null, baseline: context.baseline,
    scan: raw.scan as RunnerScan, evidence: raw.evidence as string[],
    customScriptFacts: raw.customScriptFacts as CustomScriptFact[], recommendation: raw.recommendation as RunnerRecommendation | null ?? undefined,
  });
  return raw.version === 1 && raw.kind === 'tdd-runner-scan' && !!normalized
    && canonicalDigest(normalized) === canonicalDigest(raw);
}

const KNOWN_NODE_RUNNERS = [
  ['vitest', 'Vitest'], ['jest', 'Jest'], ['mocha', 'Mocha'], ['ava', 'AVA'], ['tap', 'node-tap'],
] as const;

/** Read-only clarification preflight. It checks the selected plan against the captured repo baseline;
 * it never installs packages, writes files, or executes the proposed test command. */
export async function preflightTddPlan(
  repoDir: string,
  baseBranch: string | null,
  rawPlan: unknown,
  baselineOverride?: { ref: string; sha: string } | null,
): Promise<TddPlanPreflightResult> {
  const checked = validateTddPlan(rawPlan);
  if (!checked.ok) return { ok: false, code: 'tdd-plan-invalid', reason: checked.errors.join('; ') };
  const plan = checked.value;
  const baseline = baselineOverride === undefined ? await resolveBaseline(repoDir, baseBranch) : baselineOverride;
  const baselineRead = (path: string) => baseline ? showAt(repoDir, baseline.sha, path) : Promise.resolve(null);

  if (plan.mode === 'unavailable') {
    const scan = await scanRunnerEvidence(repoDir, baselineRead, baseline);
    if (!scan.scan.complete) return {
      ok: false, baseline, code: 'tdd-scan-incomplete', reason: '仓库扫描不完整，请解决读取或枚举错误后重新扫描；不能据此批准 unavailable。', evidence: scan.evidence, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
    };
    const candidate = scan.recommendation;
    if (candidate) {
      return {
        ok: false,
        code: 'tdd-runner-already-available',
        baseline,
        reason: `清单声明 mode=unavailable，但仓库已声明 ${candidate.runner}（${candidate.source}）。请把证据、最小复用命令和测试范围展示给用户，轻确认后改成 existingRunner 再保存。`,
        recommendation: candidate, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
      };
    }
    return {
      ok: false, baseline, code: scan.ambiguous ? 'tdd-test-pattern-ambiguous' : 'tdd-runner-undetermined',
      reason: scan.ambiguous ? '仓库存在多种测试范围约定，请展示扫描证据并继续澄清测试范围。'
        : '扫描证据不足以确定 runner 和测试范围，请展示证据并继续澄清；不能直接接受 unavailable。',
      evidence: scan.evidence, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
    };
  }

  if (plan.docsOnly) return { ok: true, baseline, scope: null, source: { ok: true, path: null, anchor: null } };
  const active = activeTddCommand(plan)!;
  if (!plan.existingRunner && plan.plan) {
    const scan = await scanRunnerEvidence(repoDir, baselineRead, baseline);
    if (!scan.scan.complete) return {
      ok: false, baseline, code: 'tdd-scan-incomplete', reason: '仓库扫描不完整，请解决读取或枚举错误后重新扫描；不能据此接受 bootstrap plan。', evidence: scan.evidence, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
    };
    if (scan.recommendation) {
      const candidate = scan.recommendation;
      return {
        ok: false,
        code: 'tdd-runner-already-available',
        baseline,
        reason: `清单声明 bootstrap plan，但仓库已声明 ${candidate.runner}（${candidate.source}）。请把证据、最小复用命令和测试范围展示给用户，轻确认后改成 existingRunner 再保存。` ,
        recommendation: candidate, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
      };
    }
    if (scan.ambiguous) return {
      ok: false, baseline, code: 'tdd-test-pattern-ambiguous', reason: '仓库存在多种测试范围约定，请展示扫描证据并继续澄清测试范围；不能直接接受 bootstrap plan。',
      evidence: scan.evidence, scan: scan.scan, customScriptFacts: scan.customScriptFacts,
    };
    return {
      ok: true,
      baseline,
      scope: { kind: 'explicit-files', files: plan.plan.testFiles },
      source: { ok: true, path: active.source.split('#', 1)[0] ?? null, anchor: active.source.split('#').slice(1).join('#') || null },
    };
  }
  const runner = plan.existingRunner!;
  if (!baseline) {
    return {
      ok: false,
      code: 'tdd-baseline-unresolved',
      reason: 'existingRunner 需要可追溯的仓库基线；当前无法解析 Git 基线。若是绿地项目，请先完成首个基线提交或采用明确的 bootstrap plan。',
    };
  }
  const parsedSource = splitTddSource(active.source);
  if (!parsedSource) return { ok: false, code: 'tdd-source-unverified', baseline, reason: `source 格式无法核验：${runner.source}` };
  const content = await baselineRead(parsedSource.path);
  if (content === null || !sourceAnchorExists(parsedSource.path, content, parsedSource.anchor)) {
    return {
      ok: false,
      code: 'tdd-source-unverified',
      baseline,
      reason: `冻结基线 ${baseline.sha.slice(0, 12)} 中无法核实 ${runner.source}。不要先保存或建链；请展示缺失证据并让用户确认修正 source / runner。`,
    };
  }
  if (parsedSource.anchor.startsWith('methods.')) {
    const method = parseProjectMethodSourceRef(active.source);
    let declared: string[] | null = null;
    if (method?.kind === 'method') {
      try { declared = readProjectMethodArgv(JSON.parse(content), method.name); } catch { /* Invalid declaration. */ }
    }
    if (!declared || JSON.stringify(declared) !== JSON.stringify(runner.command)) {
      return { ok: false, code: 'tdd-source-unverified', baseline,
        reason: '冻结命令与基线方法声明不一致，请逐项核对 ' + active.source + ' 的完整 argv 后重新预检。' };
    }
  }
  const runnerInCommand = runnerCommandMatches(runner.runner, runner.command)
    || (parsedSource.path === 'package.json' && parsedSource.anchor.startsWith('scripts.')
      && runner.command.some((token) => token.toLowerCase() === parsedSource.anchor.slice('scripts.'.length).toLowerCase()));
  const sourceRunner = runnerFromSource(content, parsedSource.path, parsedSource.anchor);
  if (sourceRunner && !runnerInCommand) {
    return {
      ok: false,
      code: 'tdd-source-unverified',
      baseline,
      reason: `source 锚 ${runner.source} 指向 ${sourceRunner}，但冻结命令没有调用该 runner。请先核对并向用户说明最小修正方案。`,
    };
  }
  return {
    ok: true,
    baseline,
    scope: deriveTddTestScope(runner),
    source: { ok: true, path: parsedSource.path, anchor: parsedSource.anchor },
  };
}

// The requested branch is the checkout baseline, not the delivery branch.
async function resolveBaseline(repoDir: string, baseBranch: string | null): Promise<{ ref: string; sha: string } | null> {
  const dir = repoDir.trim();
  if (!dir) return null;
  const wanted = baseBranch?.trim();
  const tracking = originTrackingRef(wanted);
  const candidates = tracking ? [tracking] : wanted ? [wanted, `origin/${wanted}`] : ['origin/HEAD', 'HEAD', 'main', 'master'];
  for (const ref of candidates) {
    try {
      const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { encoding: 'utf8', timeout: 5000, env: worktreeGitEnv() });
      const sha = stdout.trim();
      if (sha) return { ref, sha };
    } catch { /* Try the next read-only baseline candidate. */ }
  }
  return null;
}

async function showAt(repoDir: string, sha: string, path: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoDir, 'show', `${sha}:${path}`], { encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    return stdout;
  } catch { return null; }
}

function sourceAnchorExists(sourcePath: string, content: string, anchor: string): boolean {
  if (anchor.startsWith('methods.')) return true; // Checked against the full command during preflight.
  if (sourcePath !== 'package.json') return content.includes(anchor);
  if (!content.trimStart().startsWith('{')) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const root = parsed as Record<string, unknown>;
  const [section, ...tail] = anchor.split('.');
  if (section === 'scripts' && tail.length > 0) {
    const scripts = root['scripts'];
    const key = tail.join('.');
    return !!scripts && typeof scripts === 'object' && !Array.isArray(scripts) && Object.hasOwn(scripts, key);
  }
  const dependency = anchor.startsWith('devDependencies.') ? anchor.slice('devDependencies.'.length)
    : anchor.startsWith('dependencies.') ? anchor.slice('dependencies.'.length)
      : anchor;
  return ['dependencies', 'devDependencies'].some((key) => {
    const values = root[key];
    return !!values && typeof values === 'object' && !Array.isArray(values) && Object.hasOwn(values, dependency);
  });
}

function runnerFromSource(content: string, sourcePath: string, anchor: string): string | null {
  if (sourcePath !== 'package.json') return null;
  let root: Record<string, unknown>;
  try { root = JSON.parse(content) as Record<string, unknown>; } catch { return null; }
  const dependency = anchor.startsWith('devDependencies.') ? anchor.slice('devDependencies.'.length)
    : anchor.startsWith('dependencies.') ? anchor.slice('dependencies.'.length) : anchor;
  const value = ['dependencies', 'devDependencies'].map((key) => {
    const section = root[key];
    return section && typeof section === 'object' && !Array.isArray(section)
      ? (section as Record<string, unknown>)[dependency] : undefined;
  }).find((item) => typeof item === 'string');
  return value === undefined ? null : KNOWN_NODE_RUNNERS.find(([name]) => name === dependency)?.[1] ?? dependency;
}

function detectNodeRunner(raw: string | null): { runner: string; command: string[]; source: string; evidence: string[] } | null {
  if (!raw) return null;
  let root: Record<string, unknown>;
  try { root = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  const packageManager = typeof root['packageManager'] === 'string' ? root['packageManager'].split('@')[0] : 'npm';
  const deps = ['dependencies', 'devDependencies'].flatMap((key) => {
    const section = root[key];
    return section && typeof section === 'object' && !Array.isArray(section)
      ? Object.keys(section as Record<string, unknown>) : [];
  });
  for (const [pkg, runner] of KNOWN_NODE_RUNNERS) {
    if (!deps.includes(pkg)) continue;
    const sourceSection = ['devDependencies', 'dependencies'].find((key) => {
      const value = root[key];
      return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, pkg);
    }) ?? 'devDependencies';
    const manager = ['pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
    const command = manager === 'pnpm' ? ['pnpm', pkg, 'run']
      : manager === 'yarn' ? ['yarn', pkg, 'run']
        : manager === 'bun' ? ['bun', 'run', pkg]
          : ['npm', 'exec', '--', pkg, 'run'];
    return { runner, command, source: `package.json#${sourceSection}.${pkg}`, evidence: [`package.json#${sourceSection}.${pkg}`] };
  }
  const scripts = root['scripts'];
  if (scripts && typeof scripts === 'object' && !Array.isArray(scripts)) {
    const testScript = Object.entries(scripts as Record<string, unknown>)
      .filter(([name, value]) => /(^|:)test($|:)/i.test(name) && typeof value === 'string')
      .find(([, value]) => KNOWN_NODE_RUNNERS.some(([pkg]) => (value as string).toLowerCase().includes(pkg)));
    if (testScript) {
      const [scriptName, scriptValue] = testScript;
      const runner = KNOWN_NODE_RUNNERS.find(([pkg]) => (scriptValue as string).toLowerCase().includes(pkg))![1];
      const manager = ['pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
      const command = manager === 'pnpm' ? ['pnpm', scriptName]
        : manager === 'yarn' ? ['yarn', scriptName]
          : manager === 'bun' ? ['bun', 'run', scriptName]
            : ['npm', 'run', scriptName];
      return { runner, command, source: `package.json#scripts.${scriptName}`, evidence: [`package.json#scripts.${scriptName}`] };
    }
  }
  return null;
}

async function detectKnownRunner(
  read: (path: string) => Promise<string | null>,
  paths: string[],
): Promise<{ runner: string; command: string[]; source: string; evidence: string[] } | null> {
  const packageText = await read('package.json');
  const nodeRunner = detectNodeRunner(packageText);
  if (nodeRunner) return nodeRunner;


  const goMod = await read('go.mod');
  if (goMod && /^\s*module\s+\S+/m.test(goMod)) {
    return { runner: 'Go test (standard library)', command: ['go', 'test', './...'], source: 'go.mod#module', evidence: ['go.mod#module'] };
  }
  const cargo = await read('Cargo.toml');
  if (cargo && /^\s*\[package\]\s*$/m.test(cargo)) {
    return { runner: 'Cargo test', command: ['cargo', 'test'], source: 'Cargo.toml#package', evidence: ['Cargo.toml#package'] };
  }
  const pyproject = await read('pyproject.toml');
  if (pyproject && /\bpytest\b/i.test(pyproject)) {
    return { runner: 'pytest', command: ['python', '-m', 'pytest'], source: 'pyproject.toml#pytest', evidence: ['pyproject.toml#pytest'] };
  }
  const requirements = await read('requirements.txt');
  if (requirements && /^\s*pytest(?:[<>=~!;\[]|\s|$)/im.test(requirements)) {
    return { runner: 'pytest', command: ['python', '-m', 'pytest'], source: 'requirements.txt#pytest', evidence: ['requirements.txt#pytest'] };
  }
  const pom = await read('pom.xml');
  if (pom && /junit|surefire/i.test(pom)) {
    return { runner: 'Maven test', command: ['mvn', 'test'], source: 'pom.xml#test', evidence: ['pom.xml#test'] };
  }
  const gradle = (await read('build.gradle')) ?? await read('build.gradle.kts');
  if (gradle && /testImplementation|useJUnitPlatform|junit/i.test(gradle)) {
    const path = await read('build.gradle') ? 'build.gradle' : 'build.gradle.kts';
    return { runner: 'Gradle test', command: ['./gradlew', 'test'], source: `${path}#testImplementation`, evidence: [`${path}#testImplementation`] };
  }
  {
    for (const path of paths.filter((item) => item.endsWith('.csproj'))) {
      const project = await read(path);
      if (!project || !/Microsoft\.NET\.Test\.Sdk/i.test(project) || !/(xunit|nunit|mstest)/i.test(project)) continue;
      const framework = /nunit/i.test(project) ? 'NUnit' : /mstest/i.test(project) ? 'MSTest' : 'xUnit';
      return {
        runner: `.NET test (${framework})`, command: ['dotnet', 'test', path],
        source: `${path}#Microsoft.NET.Test.Sdk`, evidence: [`${path}#Microsoft.NET.Test.Sdk`, `${path}#${framework}`],
      };
    }
  }
  return null;
}


const SCANNED_MANIFESTS = ['package.json', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'requirements.txt', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Makefile'];

type RunnerRecommendation = NonNullable<Extract<TddPlanPreflightResult, { ok: false }>['recommendation']>;

function scanErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'scan-failed';
}

async function scanRunnerEvidence(
  repoDir: string,
  readBaseline: (path: string) => Promise<string | null>,
  baseline: { ref: string; sha: string } | null,
): Promise<{ recommendation?: RunnerRecommendation; evidence: string[]; customScriptFacts: CustomScriptFact[]; ambiguous: boolean; scan: RunnerScan }> {
  const scan: RunnerScan = { complete: true, outcomes: [], errors: [] };
  let paths: string[] = [];
  if (baseline) {
    try { paths = await listBaselinePaths(repoDir, baseline.sha); }
    catch (error) { scan.errors.push({ operation: 'enumerate', path: '.', code: scanErrorCode(error) }); }
  } else paths = await listWorkspacePaths(repoDir, scan);
  const enumerationComplete = scan.errors.length === 0;
  const testFiles = paths.filter((path) => /(^|\/)(__tests__|tests?|specs?)(\/|\.)/i.test(path)
    || /(?:[._](?:test|spec)\.[^/]+$|(?:Test|Tests)\.[^/]+$|\.csproj$)/.test(path));
  const configFiles = paths.filter((path) => /(?:vitest|jest|mocha|pytest|testng|surefire)[^/]*|^\.github\/workflows\//i.test(path));
  const inspected = [...new Set([...SCANNED_MANIFESTS, ...configFiles,
    ...paths.filter((path) => /(^|\/)package\.json$|\.csproj$/.test(path) || path === 'build.json' || path.endsWith('.methods.json'))])];
  const contents = new Map<string, string | null>();
  const evidence = [...testFiles];
  const customScriptFacts: CustomScriptFact[] = [];
  // Inspect every declared scan target before discovery can return its first runner.
  for (const path of inspected) {
    let content: string | null = null;
    let status: RunnerScan['outcomes'][number]['status'];
    if (baseline && !paths.includes(path)) status = enumerationComplete ? 'absent' : 'unexamined';
    else {
      try {
        content = baseline ? await readBaseline(path) : await readFile(`${repoDir}/${path}`, 'utf8');
        if (content === null) throw Object.assign(new Error('baseline read failed'), { code: 'baseline-read-failed' });
        status = 'observed';
      } catch (error) {
        if (!baseline && scanErrorCode(error) === 'ENOENT') status = 'absent';
        else {
          status = 'unreadable';
          scan.errors.push({ operation: 'read', path, code: scanErrorCode(error) });
        }
      }
    }
    contents.set(path, content);
    scan.outcomes.push({ path, status });
    if (status === 'observed') evidence.push(path);
  }
  const read = async (path: string) => contents.get(path) ?? null;
  const candidate = await detectKnownRunner(read, paths);
  evidence.push(...candidate?.evidence ?? []);
  const makefile = await read('Makefile');
  const makeTarget = !!makefile && /^test\s*:/m.test(makefile);
  if (makeTarget) evidence.push('Makefile#test');
  const scripts: string[] = [];
  for (const [path, text] of contents) {
    if (!/(^|\/)package\.json$/.test(path) || !text) continue;
    try {
      const declared = (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts;
      for (const [name, value] of Object.entries(declared ?? {})) {
        if (typeof value === 'string' && /(^|:)test($|:)/i.test(name)) {
          const source = `${path}#scripts.${name}`;
          evidence.push(source);
          scripts.push(value);
          const localTargets: string[] = [];
          // Keep a simple repository-local Node script target as observed evidence.
          // Do not parse or execute arbitrary shell syntax to infer a runner.
          const directNodeScript = value.trim().match(/^(?:node|nodejs)\s+(['"]?)([^\s;&|"'<>]+)\1(?:\s|$)/);
          if (directNodeScript) {
            const target = directNodeScript[2]!.replace(/^\.\//, '');
            const packageDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
            const localTarget = packageDir + target;
            if (!target.startsWith('/') && !target.split('/').includes('..') && paths.includes(localTarget)) {
              evidence.push(localTarget);
              localTargets.push(localTarget);
            }
          }
          customScriptFacts.push({ source, command: value, localTargets });
        }
      }
    } catch { /* The observed malformed manifest remains evidence for clarification. */ }
  }
  scan.complete = scan.errors.length === 0 && !scan.outcomes.some(({ status }) => status === 'unexamined');
  const declarations: { source: string; command: string[] }[] = [];
  for (const [path, text] of contents) {
    if (!text || path.includes('/') || !path.endsWith('.json')) continue;
    let root: Record<string, unknown>;
    try { root = JSON.parse(text); } catch { continue; }
    const methods = root?.['methods'];
    if (!methods || typeof methods !== 'object' || Array.isArray(methods)) continue;
    for (const name of Object.keys(methods)) {
      const source = path + '#methods.' + name;
      const command = readProjectMethodArgv(root, name);
      if (!parseProjectMethodSourceRef(source) || !command) continue;
      declarations.push({ source, command });
      evidence.push(source);
    }
  }
  if (declarations.length && scan.complete) {
    const { command, source } = declarations[0]!;
    const testPattern = [...new Set(command.slice(1).filter(token => testFiles.includes(token)))];
    const facts = { evidence: [...new Set(evidence)], customScriptFacts, scan };
    if (candidate || declarations.length !== 1 || makeTarget || scripts.length || configFiles.length
      || !testPattern.length || command.some(token => token.startsWith('{'))) return { ...facts, ambiguous: true };
    return { ...facts, ambiguous: false, recommendation: {
      runner: command[0]!, command, source, testPattern, evidence: facts.evidence,
    } };
  }
  if (!candidate || !scan.complete) return { evidence: [...new Set(evidence)], customScriptFacts, ambiguous: false, scan };
  const patterns = new Set<string>();
  for (const path of paths) {
    let suffix: string | undefined;
    if (KNOWN_NODE_RUNNERS.some(([, runner]) => runner === candidate.runner)) suffix = path.match(/\.(?:test|spec)\.[cm]?[jt]sx?$/)?.[0];
    else if (candidate.runner.includes('Go test')) suffix = path.endsWith('_test.go') ? '_test.go' : undefined;
    else if (candidate.runner === 'pytest') suffix = /(^|\/)test_[^/]+\.py$/.test(path) ? 'test_*.py' : path.endsWith('_test.py') ? '*_test.py' : undefined;
    else if (candidate.runner.startsWith('.NET')) {
      if (path === candidate.command.at(-1)) patterns.add(path);
      continue;
    } else if (/Maven|Gradle/.test(candidate.runner)) suffix = /(?:Test|Tests)\.(java|kt)$/.exec(path)?.[0];
    else if (candidate.runner === 'Cargo test' && /^tests\/.*\.rs$/.test(path)) suffix = '.rs';
    if (!suffix) continue;
    // Retain the complete suite directory; sibling packages must never collapse.
    const root = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
    patterns.add(`${root}**/${suffix.includes('*') ? suffix : '*' + suffix}`);
    evidence.push(path);
  }
  const uniqueEvidence = [...new Set(evidence)];
  // Configuration and scoped scripts can override discovery. Their relation to
  // inferred files must be clarified rather than assuming the default scope.
  const inferredPattern = [...patterns][0];
  const uncertainScope = configFiles.some((path) => !compatibleScopeEvidence(path, contents.get(path) ?? '', inferredPattern))
    || makeTarget || scripts.some((script) => !/^(?:vitest|jest|mocha|ava|tap)(?: run)?$/.test(script.trim())) || new Set(scripts).size > 1;
  if (patterns.size !== 1 || uncertainScope) return { evidence: uniqueEvidence, customScriptFacts, ambiguous: patterns.size > 1 || uncertainScope, scan };
  return { recommendation: { ...candidate, testPattern: [...patterns], evidence: uniqueEvidence }, evidence: uniqueEvidence, customScriptFacts, ambiguous: false, scan };
}

function compatibleScopeEvidence(path: string, content: string, pattern: string | undefined): boolean {
  if (path.startsWith('.github/workflows/')) {
    // Unrelated jobs do not alter test discovery. Scoped test invocations need
    // their command/config relationship checked before a scope can be proposed.
    const lines = content.split('\n');
    return lines.every((line, index) => {
      const command = line.match(/\brun:\s*(.+)/)?.[1];
      if (command && /^[|>][+-]?\s*$/.test(command)) {
        const indent = line.match(/^\s*/)?.[0].length ?? 0;
        const block: string[] = [];
        for (const following of lines.slice(index + 1)) {
          if (following.trim() && (following.match(/^\s*/)?.[0].length ?? 0) <= indent) break;
          block.push(following);
        }
        return !/\b(?:vitest|jest|mocha|ava|tap|test)\b/.test(block.join('\n'));
      }
      if (!command || !/\b(?:vitest|jest|mocha|ava|tap)\b/.test(command)) return true;
      return /^(?:(?:pnpm|yarn|bun)\s+|npm exec --\s+)?(?:vitest|jest|mocha|ava|tap)(?: run)?\s*$/.test(command.trim());
    });
  }
  if (!isStaticConfiguration(content)) return false;
  // Match static include declarations without evaluating repository code.
  // Unknown scope controls (or computed includes) remain clarification evidence.
  if (/\b(?:projects|workspace|workspaces|testMatch|testRegex|exclude|root|roots|testDir)['"]?\s*[:=]|\.\.\./.test(content)) return false;
  const includes = [...content.matchAll(/\binclude['"]?\s*:\s*\[([^\]]*)\]/g)];
  if (/\binclude['"]?\s*:/.test(content) && includes.length === 0) return false;
  return includes.every((match) => {
    const values = [...match[1]!.matchAll(/(['"])([^'"]+)\1/g)].map((value) => value[2]);
    const residue = match[1]!.replace(/(['"])([^'"]+)\1/g, '').replace(/[\s,]/g, '');
    return !residue && values.length > 0 && values.every((value) => value === pattern);
  });
}

function isStaticConfiguration(content: string): boolean {
  // Accept a narrow literal-object subset, without importing or evaluating code.
  // This rejects imported defaults, computed values, spreads and function bodies.
  const declaration = content.match(/^\s*(?:import\s+[\s\S]*?;\s*)*export\s+default\s+([\s\S]*?)\s*;?\s*$/)?.[1];
  if (!declaration) return false;
  let literal = declaration.trim().replace(/;$/, '');
  if (/^defineConfig\s*\(/.test(literal)) {
    if (!/import\s*\{\s*defineConfig\s*\}\s*from\s*['"]vitest\/config['"]\s*;/.test(content)) return false;
    literal = literal.replace(/^defineConfig\s*\(/, '').replace(/\)\s*$/, '');
  }
  const json = literal
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '"literal"')
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    .replace(/([,{]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1');
  try {
    const parsed: unknown = JSON.parse(json);
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch { return false; }
}

async function listWorkspacePaths(repoDir: string, scan: RunnerScan, prefix = ''): Promise<string[]> {
  try {
    const entries = await readdir(`${repoDir}/${prefix}`, { withFileTypes: true });
    const paths: string[] = [];
    for (const entry of entries) {
      if (['.git', 'node_modules', 'vendor', 'target', '.venv'].includes(entry.name)) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory()) paths.push(...await listWorkspacePaths(repoDir, scan, path + '/'));
      else if (entry.isFile()) paths.push(path);
    }
    return paths.sort();
  } catch (error) {
    scan.errors.push({ operation: 'enumerate', path: prefix || '.', code: scanErrorCode(error) });
    return [];
  }
}

async function listBaselinePaths(repoDir: string, sha: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', sha], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.split('\n').filter(Boolean);
  } catch (error) { throw error; }
}

function runnerCommandMatches(runner: string, argv: string[]): boolean {
  const label = runner.toLowerCase();
  const tokens = argv.map((token) => token.toLowerCase());
  const has = (...names: string[]) => names.some((name) => tokens.includes(name));
  if (label.includes('go test')) return has('go') && has('test');
  if (label.includes('cargo')) return has('cargo') && has('test');
  if (label.includes('pytest')) return has('pytest');
  if (label.includes('maven')) return has('mvn') && has('test');
  if (label.includes('gradle')) return has('gradle', 'gradlew') && has('test');
  if (label.includes('.net') || label.includes('dotnet')) return has('dotnet') && has('test');
  const compact = label.replace(/[^a-z0-9]/g, '');
  return tokens.some((token) => token === label || token.replace(/[^a-z0-9]/g, '') === compact);
}
