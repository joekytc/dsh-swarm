import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type {
  ArtifactRef, CodeState, ContractArtifactStore, ContractEvent, ContractExecution,
  ContractIndex, OperationResult, PlanBody, PolicyBody, Ref, ResolvedRunRequest, RunAssessment,
  PendingRunRecord, RunRecord, RunRequest, VerificationItem, VerificationScope,
} from '../domain/execution-contract.js';
import { canonicalDigest, certifiesAssessmentCategory } from '../domain/execution-contract.js';
import { approvedRepoBindings, canonicalExecutionSourceRefs, commandSelectionFiles, executionSourceIssue, greenSelectionIssue, greenSelectionMode, resolveContract, planExecutionArgv, verifiedItemScope } from '../domain/contract-policy.js';
import { countTrueGreenFailures, greenBudgetDecision } from '../domain/contract-budget.js';
import { RUN_ENV_MARK_RE } from '../domain/run-verdict.js';
import { decideVerificationVerdict, parseRunnerSummary } from '../domain/verification-verdict.js';
import { hasTapEnvelope, parseStructuredReport } from '../domain/verification-verdict.js';
import type { ShellRunExec } from './shell-runner.js';
import type { RuntimeIdentity } from '../domain/runtime-execution.js';
import { validateRuntimeIdentity } from '../domain/runtime-execution.js';
import { parseProjectMethodSourceRef, readProjectMethodArgv, validProjectMethodSourceRef } from '../domain/project-method.js';
import { codeStateInputDigest } from '../domain/code-state.js';
import { scopeReport } from './verification-scope-report.js';

export { codeStateInputDigest };

export interface ContractExecutionCaller {
  taskId: string;
  sessionId: string;
  role: 'd' | 'dt' | 'system';
  runtimeIdentity?: RuntimeIdentity;
}

export interface ContractExecutionEntry {
  action: RunRequest['origin'];
  caller: ContractExecutionCaller;
}

export interface ContractExecutionCommitGuard {
  chainId: string;
  taskId: string;
  requestId: string;
  policyRef: Ref;
  planRef: Ref;
  /** When present, run-requested must compare this admission snapshot atomically. */
  budgetSnapshot?: readonly { obligationId: string; limit: number; count: number; reservedCount: number }[];
  /** Attempt that owns this run; late results may settle only its persisted run binding. */
  runtimeIdentity?: RuntimeIdentity;
}

export interface ContractExecutionDependencies {
  getIndex(): Promise<ContractIndex>;
  /** Must append atomically with active refs and any supplied budget snapshot; false means CAS failed. */
  commit(event: ContractEvent, guard: ContractExecutionCommitGuard): Promise<boolean>;
  /** Authenticated action and actor from host invocation context; receives no request/body arguments. */
  trustedEntry(): Promise<ContractExecutionEntry | null>;
  /** Resolve the approved repository selected by the request's plan item and its canonical task worktree. */
  resolveWorktree(request: RunRequest, item?: VerificationItem): Promise<ResolvedWorktree | string | null>;
  /** Verify repository, branch and worktree ownership against the actual task binding. */
  verifyWorktree(input: { request: RunRequest; item?: VerificationItem; repo: CodeState['repo']; worktreeDir: string }): Promise<boolean>;
  /** Resolve patterns/discovery and reject paths that fail the worktree boundary checks. */
  resolveSelection(item: VerificationItem, requested: readonly string[]): Promise<readonly string[]>;
  /** Resolve every immutable plan source to the exact content-addressed artifact. */
  resolveSources(refs: readonly string[], item?: VerificationItem, issue?: (ref: string, stage: string) => void): Promise<ReadonlyMap<string, ArtifactRef>>;
  /** Read-only input manifest snapshot; must include selected/new tests and declared source/config/lock inputs. */
  snapshot(input: {
    phase: 'before' | 'after'; request: RunRequest; policy: PolicyBody;
    plan: PlanBody; item: VerificationItem; selectedFiles: readonly string[];
    sourceArtifacts: readonly ArtifactRef[]; worktreeDir: string;
    repo: CodeState['repo']; branch: string;
  }): Promise<CodeState>;
  exec: ShellRunExec | null;
  artifacts: ContractArtifactStore;
  timeoutMs(item: VerificationItem): Promise<number>;
  resolveRuntimeGreenBudget?(request: RunRequest, identity: RuntimeIdentity, obligationId: string): Promise<{ count: number; limit: number; reservedCount: number } | null>;
  resolveReconciliationWindowIds?(request: RunRequest, identity: RuntimeIdentity): Promise<readonly string[] | null>;
  /** Resolve the original persisted binding identity for an interrupted run owned by the same task. */
  resolveReconciliationIdentity?(request: RunRequest, callerIdentity: RuntimeIdentity): Promise<RuntimeIdentity | null>;
  now(): number;
  createId(): string;
}

export interface ResolvedWorktree {
  worktreeDir: string;
  repo: CodeState['repo'];
  branch: string;
}

export interface ManagedContractExecution extends ContractExecution {
  /** Abort only executions owned by this service and await their result projections. */
  cancelTask(taskId: string): Promise<void>;
  dispose(): Promise<void>;
  /** Settle a persisted interrupted pending run from trusted host result facts. */
  reconcileInterruptedRun(request: RunRequest, observation: {
    requestId: string; runId: string; source: 'host-result'; observedAt: number;
    process: RunRecord['process'];
    stdout: { text: string; truncated: boolean; spillPath?: string };
    stderr: { text: string; truncated: boolean; spillPath?: string };
  }): Promise<OperationResult<RunRecord>>;
  /** Settle a persisted request from its recorded run, or close it as unknown when the host observation is unavailable. */
  closeInterruptedRun(request: RunRequest): Promise<OperationResult<RunRecord>>;
}

function fail<T = never>(
  kind: Extract<OperationResult<T>, { ok: false }>['kind'], code: string,
  paths: readonly string[], nextAction: string,
): OperationResult<T> {
  return { ok: false, kind, code, paths, evidenceRefs: [], nextAction };
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) return false;
    return ownKeys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !!descriptor && 'value' in descriptor && descriptor.enumerable;
    });
  } catch { return false; }
}

function validRequest(request: unknown): request is RunRequest {
  try {
    const keys = ['requestId', 'chainId', 'taskId', 'itemId', 'origin', 'expectedPolicyRef', 'expectedPlanRef', 'selectedFiles'];
    if (request && typeof request === 'object' && Object.hasOwn(request, 'methodSourceRef')) keys.push('methodSourceRef');
    if (!exactObject(request, keys)) return false;
    canonicalDigest(request);
    const value = request as unknown as RunRequest;
    const ref = (input: Ref) => exactObject(input, ['id', 'revision', 'digest'])
      && typeof input.id === 'string' && input.id.trim().length > 0
      && Number.isSafeInteger(input.revision) && input.revision > 0
      && /^[a-f0-9]{64}$/.test(input.digest);
    return [value.requestId, value.chainId, value.taskId, value.itemId].every(text)
      && ['d-gate', 'red-capture', 'dt-recheck'].includes(value.origin)
      && ref(value.expectedPolicyRef) && ref(value.expectedPlanRef)
      && Array.isArray(value.selectedFiles) && value.selectedFiles.every(validRelativePath)
      && (value.methodSourceRef === undefined || validProjectMethodSourceRef(value.methodSourceRef))
      && new Set(value.selectedFiles).size === value.selectedFiles.length;
  } catch { return false; }
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && 'value' in descriptor) deepFreeze(descriptor.value, seen);
  }
  return Object.freeze(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function validRelativePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.trim() !== path || path.includes('\0') || path.includes('\\') || isAbsolute(path)) return false;
  if (/^[a-zA-Z]:/.test(path)) return false;
  const parts = path.split('/');
  return parts.every(part => part !== '' && part !== '.' && part !== '..');
}

function safeInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function resolveProjectScriptMethod(
  worktreeDir: string,
  sourceRef: string,
  selectedFiles: readonly string[],
  approvedCwd: string,
  policy: PolicyBody,
): Promise<{ ok: true; argv: string[]; runner: string; sourcePath: string; sourcePaths: string[]; cwd: string }
  | { ok: false; code: 'project-method-source-invalid' | 'project-method-source-unreadable' | 'project-method-source-unbound'
    | 'project-method-script-missing' | 'project-method-script-unsafe' | 'project-method-runner-unsupported'
    | 'project-method-package-manager-unsupported' | 'project-method-selection-outside-package' }> {
  const parsed = parseProjectMethodSourceRef(sourceRef);
  if (!parsed) return { ok: false, code: 'project-method-source-invalid' };
  const target = resolve(worktreeDir, parsed.path);
  if (!safeInside(worktreeDir, target)) return { ok: false, code: 'project-method-source-invalid' };
  let manifest: unknown;
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || !safeInside(worktreeDir, await realpath(target))) {
      return { ok: false, code: 'project-method-source-invalid' };
    }
    manifest = JSON.parse(await readFile(target, 'utf8')) as unknown;
  } catch {
    return { ok: false, code: 'project-method-source-unreadable' };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { ok: false, code: 'project-method-source-invalid' };
  const record = manifest as Record<string, unknown>;
  const packageDir = resolve(dirname(target));
  if (!safeInside(approvedCwd, packageDir)) return { ok: false, code: 'project-method-source-invalid' };
  const selectedFromPackage = selectedFiles.map(file => relative(packageDir, resolve(worktreeDir, file)));
  if (selectedFromPackage.some(file => file === '..' || file.startsWith(`..${sep}`) || isAbsolute(file))) {
    return { ok: false, code: 'project-method-selection-outside-package' };
  }
  if (parsed.kind === 'method') {
    const declared = readProjectMethodArgv(record, parsed.name);
    if (!declared) return { ok: false, code: 'project-method-script-unsafe' };
    const binding = '; source=' + sourceRef + '; command=' + JSON.stringify(declared);
    if (!policy.runnerConstraints.some((rule, i) => policy.runnerConstraintKinds?.[i] === 'project-recommendation'
      && rule.startsWith('runner=') && rule.endsWith(binding))) return { ok: false, code: 'project-method-source-unbound' };
    const argv = expandArgv({ argv: declared }, selectedFromPackage);
    if (!argv || selectedFromPackage.some(file => file.startsWith('-'))) return { ok: false, code: 'project-method-selection-outside-package' };
    const runner = argv[0]!.replace(/^.*[\\/]/, '');
    return { ok: true, argv, runner, sourcePath: parsed.path, sourcePaths: [parsed.path], cwd: packageDir };
  }
  const scripts = record['scripts'];
  const scriptName = parsed.name;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)
    || typeof (scripts as Record<string, unknown>)[scriptName] !== 'string') {
    return { ok: false, code: 'project-method-script-missing' };
  }
  const script = ((scripts as Record<string, string>)[scriptName] ?? '').trim();
  // Execute only a direct project test-runner script. Shell chains, substitutions,
  // redirections, lifecycle hooks and setup commands need a separately approved execution path.
  const scriptMap = scripts as Record<string, unknown>;
  if (!script || /[\0\n\r;&|<>`$"'\\]/.test(script)
    || Object.hasOwn(scriptMap, `pre${scriptName}`) || Object.hasOwn(scriptMap, `post${scriptName}`)) {
    return { ok: false, code: 'project-method-script-unsafe' };
  }
  const words = script.split(/\s+/);
  if (words.some(word => /^(--watch|watch|serve|dev)$/i.test(word))) {
    return { ok: false, code: 'project-method-script-unsafe' };
  }
  let runner: string | null = null;
  if (['vitest', 'jest', 'mocha', 'ava', 'tap'].includes(words[0] ?? '')) runner = words[0]!;
  else if (words[0] === 'node' && words[1] === '--test') runner = 'node:test';
  else if (words[0] === 'pytest' || (words[0] === 'python' && words[1] === '-m' && words[2] === 'pytest')) runner = 'pytest';
  if (!runner) return { ok: false, code: 'project-method-runner-unsupported' };
  const packageManager = typeof record['packageManager'] === 'string'
    ? record['packageManager'].split('@')[0] : 'npm';
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager)) {
    return { ok: false, code: 'project-method-package-manager-unsupported' };
  }
  // npm consumes the separator. Other managers can forward it to the
  // runner, turning an explicit Vitest file selection into a repository run.
  if (selectedFromPackage.some(file => !file || file.startsWith('-')) || words.includes('--')) {
    return { ok: false, code: 'project-method-selection-outside-package' };
  }
  const separator = packageManager === 'npm' ? ['--'] : [];
  const argv = [packageManager, 'run', scriptName, ...separator, ...selectedFromPackage];
  return { ok: true, argv, runner, sourcePath: parsed.path, sourcePaths: [parsed.path], cwd: packageDir };
}
function validArtifact(value: unknown): value is ArtifactRef {
  try {
    return exactObject(value, ['path', 'sha256', 'mediaType', 'complete'])
      && text((value as ArtifactRef).path)
      && /^[a-f0-9]{64}$/.test((value as ArtifactRef).sha256)
      && text((value as ArtifactRef).mediaType)
      && typeof (value as ArtifactRef).complete === 'boolean';
  } catch { return false; }
}

function validCodeState(value: unknown, repo: CodeState['repo'], worktreeDir: string): value is CodeState {
  try {
    if (!exactObject(value, ['repo', 'worktreeDir', 'branch', 'headSha', 'inputDigest', 'inputs', 'inputCoverage'])) return false;
    const state = value as unknown as CodeState;
    if (canonicalDigest(state.repo) !== canonicalDigest(repo) || state.worktreeDir !== worktreeDir
      || !text(state.branch) || !(state.headSha === null || text(state.headSha))
      || !/^[a-f0-9]{64}$/.test(state.inputDigest) || !Array.isArray(state.inputs)
      || state.inputs.length === 0 || !state.inputs.every(validArtifact)
      || !['complete', 'partial'].includes(state.inputCoverage)) return false;
    if (state.inputCoverage === 'complete' && state.inputs.some(input => !input.complete)) return false;
    return state.inputDigest === codeStateInputDigest(state);
  } catch { return false; }
}

function codeStateChanged(before: CodeState, after: CodeState): boolean {
  return before.worktreeDir !== after.worktreeDir || before.branch !== after.branch
    || before.headSha !== after.headSha
    || canonicalDigest(before.repo) !== canonicalDigest(after.repo)
    || before.inputDigest !== after.inputDigest
    || canonicalDigest(before.inputs) !== canonicalDigest(after.inputs);
}

function expandArgv(item: Pick<VerificationItem, 'argv'>, selectedFiles: readonly string[]): string[] | null {
  const argv: string[] = [];
  for (const token of item.argv) {
    if (token.includes('\0')) return null;
    if (token === '{testFile}') {
      if (selectedFiles.length !== 1) return null;
      argv.push(selectedFiles[0]);
    } else if (token === '{testFiles}') {
      if (!selectedFiles.length) return null;
      argv.push(...selectedFiles);
    } else if (token.includes('{testFile}') || token.includes('{testFiles}')) return null;
    else argv.push(token);
  }
  if (!argv.length || !argv[0].trim()) return null;
  return argv;
}

export { executionArgv } from '../domain/contract-policy.js';

function quoteShellToken(token: string): string {
  return `'${token.replaceAll("'", "'\\''")}'`;
}

/** Serialize argv to the host's documented bash command string without exposing shell metacharacters. */
export function quoteShellArgv(argv: readonly string[]): string {
  let command = '';
  argv.forEach((token, index) => {
    if (index) command += ' ';
    command += quoteShellToken(token);
  });
  return command;
}

function executionCwd(worktreeDir: string, cwd: string): string | null {
  if (!text(cwd) || cwd.includes('\\') || isAbsolute(cwd) || /^[a-zA-Z]:/.test(cwd)) return null;
  if (cwd.split('/').some(part => part === '..' || part === '')) return null;
  const root = resolve(worktreeDir);
  const target = resolve(root, cwd);
  const fromRoot = relative(root, target);
  return fromRoot === '' || (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)) ? target : null;
}

function sameRef(left: Ref, right: Ref): boolean {
  return canonicalDigest(left) === canonicalDigest(right);
}

function originRole(origin: RunRequest['origin']): ContractExecutionCaller['role'] {
  if (origin === 'dt-recheck') return 'dt';
  if (origin === 'red-capture') return 'system';
  return 'd';
}

function validTrustedEntry(value: unknown): value is ContractExecutionEntry {
  try {
    if (!exactObject(value, ['action', 'caller']) || !value.caller || typeof value.caller !== 'object' || Array.isArray(value.caller)) return false;
    const caller = value.caller as Record<string, unknown>;
    const baseKeys = ['taskId', 'sessionId', 'role'];
    if (!exactObject(caller, baseKeys) && !exactObject(caller, [...baseKeys, 'runtimeIdentity'])) return false;
    if (Object.hasOwn(caller, 'runtimeIdentity')) validateRuntimeIdentity(caller['runtimeIdentity']);
    const entry = value as unknown as ContractExecutionEntry;
    return ['d-gate', 'red-capture', 'dt-recheck'].includes(entry.action)
      && text(entry.caller.taskId) && text(entry.caller.sessionId)
      && ['d', 'dt', 'system'].includes(entry.caller.role)
      && (!entry.caller.runtimeIdentity || (entry.caller.runtimeIdentity.sessionId === entry.caller.sessionId
        && entry.caller.runtimeIdentity.target.kind === 'task'
        && entry.caller.runtimeIdentity.target.taskId === entry.caller.taskId));
  } catch { return false; }
}

function trustedEntryFailure(request: RunRequest, entry: ContractExecutionEntry | null): OperationResult<RunRecord> | null {
  if (!entry || entry.action !== request.origin || entry.caller.role !== originRole(entry.action)) {
    return fail('needs-evidence', 'execution-origin-untrusted', ['origin'], 'Start from a verified host entry action for this execution origin');
  }
  if (entry.caller.taskId !== request.taskId || !text(entry.caller.sessionId)) {
    return fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the actual session and task binding for the trusted entry action');
  }
  if (entry.caller.runtimeIdentity && (entry.caller.runtimeIdentity.target.kind !== 'task'
    || entry.caller.runtimeIdentity.target.chainId !== request.chainId
    || entry.caller.runtimeIdentity.target.taskId !== request.taskId
    || entry.caller.runtimeIdentity.sessionId !== entry.caller.sessionId)) {
    return fail('needs-evidence', 'runtime-execution-identity-unbound', ['taskId', 'sessionId'], 'Bind the contract run to the current V2 runtime attempt');
  }
  return null;
}

function bindRequestOrigin(request: RunRequest, entry: ContractExecutionEntry): RunRequest {
  return deepFreeze({ ...request, origin: entry.action });
}

function explicitCaseCount(output: string): number | null {
  const matches = [
    /^\s*Tests?:\s*(\d+)\s+(?:passed|failed|skipped|todo|total)\b/im,
    /^\s*Tests?\s+(\d+)\s+(?:passed|failed|skipped|todo|total)\b/im,
  ];
  for (const expression of matches) {
    const match = expression.exec(output);
    // The structured summary wins: a run that states how many cases it ran
    // is not a zero-test run, even when the output also mentions that no
    // tests were found somewhere else.
    if (match) return Number(match[1]);
  }
  if (/^\s*(?:no tests found|no tests ran|0 tests? (?:found|ran))\s*$/im.test(output)) return 0;
  return null;
}

function explicitAssertionFailure(output: string): boolean {
  if (RUN_ENV_MARK_RE.test(output)) return false;
  return /\bAssertionError\b/.test(output);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
}

/**
 * Pick the structured report protocol for a declared runner.
 *
 * The runner name comes from the approved plan, not from model text. A runner
 * without a known structured protocol falls back to its summary line.
 */
function structuredProtocolOf(runner: string | null): 'vitest-json' | 'jest-json' | 'tap' | null {
  if (!runner) return null;
  const name = runner.toLowerCase();
  if (name.includes('vitest')) return 'vitest-json';
  if (name.includes('jest')) return 'jest-json';
  if (name.includes('tap')) return 'tap';
  return null;
}

/**
 * Detect the report format from the output content itself, so a project method
 * whose runner label is arbitrary is judged by the report it actually printed.
 */
function detectedProtocol(output: string): 'vitest-json' | 'jest-json' | 'tap' | 'junit-xml' | null {
  const trimmed = output.trim();
  if (trimmed.includes('<testsuites') || trimmed.includes('<testsuite')) {
    if (/<testsuites\b|<testsuite\b/.test(trimmed)) return 'junit-xml';
  }
  if (hasTapEnvelope(output)) return 'tap';
  if (trimmed.startsWith('{') || trimmed.includes('{"numTotalTests"')) {
    if (/"testResults"\s*:/.test(trimmed) || /"numTotalTests"\s*:/.test(trimmed)) {
      if (/"assertionResults"\s*:/.test(trimmed)) return trimmed.includes('"numTotalTests"') ? 'vitest-json' : 'jest-json';
    }
  }
  return null;
}

function validHostResult(value: unknown): value is Awaited<ReturnType<ShellRunExec>> {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const result = value as Awaited<ReturnType<ShellRunExec>>;
    return (result.exitCode === null || Number.isSafeInteger(result.exitCode))
      && (result.signal === null || text(result.signal))
      && typeof result.timedOut === 'boolean'
      && (result.aborted === undefined || typeof result.aborted === 'boolean')
      && typeof result.output === 'string' && Number.isFinite(result.durationMs) && result.durationMs >= 0
      && (result.infrastructureError === undefined || result.infrastructureError === null || text(result.infrastructureError))
      && (result.stdout === undefined || (typeof result.stdout.text === 'string' && typeof result.stdout.truncated === 'boolean'
        && (result.stdout.spillPath === undefined || text(result.stdout.spillPath))))
      && (result.stderr === undefined || (typeof result.stderr.text === 'string' && typeof result.stderr.truncated === 'boolean'
        && (result.stderr.spillPath === undefined || text(result.stderr.spillPath))));
  } catch { return false; }
}

/** Requests whose host execution is still live in this process; a live run must never be closed as lost. */
const activeRunRequests = new Set<string>();

class ContractExecutionService implements ManagedContractExecution {
  private closed = false;
  private readonly inFlight = new Map<string, {
    digest: string; taskId: string; entry: Promise<ContractExecutionEntry | null>;
    promise: Promise<OperationResult<RunRecord>>;
  }>();
  private readonly worktreeTails = new Map<string, Promise<void>>();
  private readonly controllers = new Map<AbortController, { taskId: string; requestId: string }>();
  private readonly handles = new Map<string, { kill(): boolean }>();
  private readonly canceledRequests = new Set<string>();

  private readonly deps: ContractExecutionDependencies;

  constructor(deps: ContractExecutionDependencies) {
    this.deps = deps;
  }

  /** `ok` means the raw run and assessment were persisted; it does not certify target acceptance. */
  run(request: RunRequest, signal?: AbortSignal): Promise<OperationResult<RunRecord>> {
    if (this.closed) return Promise.resolve(fail('technical-fault', 'execution-service-closed', [], 'Recreate the service before starting a new execution'));
    if (!validRequest(request)) return Promise.resolve(fail('correctable', 'invalid-run-request', ['request'], 'Correct the frozen run request'));
    let frozenRequest: RunRequest;
    try { frozenRequest = deepFreeze(structuredClone(request)); }
    catch { return Promise.resolve(fail('correctable', 'invalid-run-request', ['request'], 'Provide a cloneable frozen run request')); }
    const fingerprint = canonicalDigest(frozenRequest);
    const prior = this.inFlight.get(frozenRequest.requestId);
    if (prior) {
      if (prior.digest !== fingerprint || prior.taskId !== frozenRequest.taskId) {
        return Promise.resolve(fail('correctable', 'request-id-conflict', ['requestId'], 'Use the same authorized session or a new request ID'));
      }
      return this.resolveTrustedEntry().then(entry => {
        const failure = trustedEntryFailure(frozenRequest, entry);
        if (failure) return failure;
        return prior.entry.then(owner => {
          if (!owner || canonicalDigest(owner) !== canonicalDigest(entry)) {
            return fail('correctable', 'request-id-conflict', ['requestId'], 'Use the same authorized session or a new request ID');
          }
          return prior.promise;
        });
      }).then(result => result).catch(() => fail('needs-evidence', 'execution-origin-untrusted', ['origin'], 'Start from a verified host entry action for this execution origin'));
    }
    if (frozenRequest.origin === 'd-gate' && activeRunRequests.has(frozenRequest.requestId)) {
      return this.resolveTrustedEntry().then(entry => trustedEntryFailure(frozenRequest, entry)
        ?? fail('correctable', 'run-request-active', ['requestId'], 'Wait for the existing host execution to settle before retrying this request'));
    }
    const entry = this.resolveTrustedEntry();
    const promise = entry.then(actualEntry => {
      const failure = trustedEntryFailure(frozenRequest, actualEntry);
      if (failure || !actualEntry) return failure ?? fail('needs-evidence', 'execution-origin-untrusted', ['origin'], 'Start from a verified host entry action for this execution origin');
      const authorizedRequest = bindRequestOrigin(frozenRequest, actualEntry);
      return this.runNew(authorizedRequest, signal, actualEntry);
    }).then(result => result).catch(error => fail('technical-fault', 'execution-core-error', [], `Execution core stopped fail-closed: ${errorText(error)}`));
    this.inFlight.set(frozenRequest.requestId, { digest: fingerprint, taskId: frozenRequest.taskId, entry, promise });
    activeRunRequests.add(frozenRequest.requestId);
    void promise.finally(() => {
      if (this.inFlight.get(frozenRequest.requestId)?.promise === promise) this.inFlight.delete(frozenRequest.requestId);
      activeRunRequests.delete(frozenRequest.requestId);
    }).catch(() => undefined);
    return promise;
  }

  private async resolveTrustedEntry(): Promise<ContractExecutionEntry | null> {
    try {
      const entry: unknown = await this.deps.trustedEntry();
      if (!validTrustedEntry(entry)) return null;
      return deepFreeze(structuredClone(entry));
    } catch { return null; }
  }

  async cancelTask(taskId: string): Promise<void> {
    const ownedRequests = [...this.inFlight.entries()].filter(([, value]) => value.taskId === taskId);
    for (const [requestId] of ownedRequests) this.canceledRequests.add(requestId);
    const active = [...this.controllers.entries()].filter(([, value]) => value.taskId === taskId);
    for (const [controller, value] of active) {
      controller.abort(new Error('Task execution canceled'));
      try { this.handles.get(value.requestId)?.kill(); } catch { /* preserve the abort and await the public result path */ }
    }
    await Promise.allSettled(ownedRequests.map(([, value]) => value.promise));
  }

  async dispose(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      for (const [controller, value] of this.controllers) {
        controller.abort(new Error('Execution service disposed'));
        try { this.handles.get(value.requestId)?.kill(); } catch { /* still await the public result path */ }
      }
    }
    await Promise.allSettled([...this.inFlight.values()].map(value => value.promise));
  }

  private async withWorktreeLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.worktreeTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    const tail = previous.then(() => gate);
    this.worktreeTails.set(key, tail);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.worktreeTails.get(key) === tail) this.worktreeTails.delete(key);
    }
  }

  private async replayRequest(
    request: RunRequest, index: ContractIndex, caller: ContractExecutionCaller,
  ): Promise<OperationResult<RunRecord> | null> {
    const pending = index.pendingRuns.get(request.requestId);
    const run = [...index.runs.values()].find(value => value.requestId === request.requestId);
    if (!run && !pending) return null;
    if (!pending || canonicalDigest(pending.request.request) !== canonicalDigest(request)
      || (run && (run.sessionId !== caller.sessionId || !sameRef(run.policyRef, request.expectedPolicyRef)
        || !sameRef(run.planRef, request.expectedPlanRef)))) {
      return fail('correctable', 'request-id-conflict', ['requestId'], 'Use the original authorized session and frozen inputs');
    }
    if (!run) return this.interruptOrRejectExisting(request, pending,
      request.origin === 'dt-recheck' ? caller.runtimeIdentity : undefined);
    const recovered = await this.recoverAssessment(run, index, caller);
    if (recovered && !recovered.ok) return recovered;
    const current = recovered ? await this.deps.getIndex() : index;
    const assessments = [...current.assessments.values()].filter(value => value.runId === run.id);
    const assessment = assessments[0];
    if (!assessment) {
      return fail('technical-fault', 'run-assessment-missing', ['requestId'], 'The run exists without its required assessment; reconcile it before returning evidence');
    }
    if (assessments.some(value => value.category === 'stale')) {
      return fail('needs-evidence', 'existing-run-requires-new-request', ['requestId', 'assessment'], 'Create a new request generation after correcting the changed inputs; stale evidence cannot be reused');
    }
    const item = current.plans.get(`${run.planRef.id}:${run.planRef.revision}`)?.body.items.find(value => value.id === run.itemId);
    if (assessment.category === 'unknown' || certifiesAssessmentCategory(item?.verificationType, assessment.category)) {
      return { ok: true, value: run };
    }
    return fail('needs-evidence', 'existing-run-requires-new-request', ['requestId', 'assessment'],
      'Create a new request generation after correcting the execution precondition; this completed run is not reusable evidence');
  }

  private async runNew(
    request: RunRequest, signal: AbortSignal | undefined, initialEntry: ContractExecutionEntry,
  ): Promise<OperationResult<RunRecord>> {
    const initialCaller = initialEntry.caller;
    try {
      const existingIndex = await this.deps.getIndex();
      const replay = await this.replayRequest(request, existingIndex, initialCaller);
      if (replay) return replay;
      if (this.canceledRequests.has(request.requestId)) {
        return fail('technical-fault', 'execution-canceled-before-start', ['requestId'], 'Create a fresh authorized request after task recovery');
      }

      const expectedPlan = existingIndex.plans.get(`${request.expectedPlanRef.id}:${request.expectedPlanRef.revision}`);
      const initialItem = expectedPlan?.body.items.find(value => value.id === request.itemId);
      if (!initialItem || initialItem.method !== 'automated') {
        return fail('correctable', 'verification-item-not-executable', ['itemId'], 'Select an active automated verification item');
      }
      const worktreeTarget = await this.deps.resolveWorktree(request, initialItem);
      const worktreeDir = typeof worktreeTarget === 'string' ? worktreeTarget : worktreeTarget?.worktreeDir;
      if (!text(worktreeDir) || !isAbsolute(worktreeDir) || resolve(worktreeDir) !== worktreeDir || worktreeDir === resolve('/')) {
        return fail('needs-evidence', 'worktree-unavailable', ['taskId'], 'Resolve the canonical task worktree before execution');
      }
      const resolvedTarget = typeof worktreeTarget === 'object' && worktreeTarget !== null ? worktreeTarget : null;
      return await this.withWorktreeLock(worktreeDir, async () => {
        if (this.closed) return fail('technical-fault', 'execution-service-closed', [], 'Wait for owned executions to settle');
        if (this.canceledRequests.has(request.requestId)) return fail('technical-fault', 'execution-canceled-before-start', ['requestId'], 'Create a fresh authorized request after task recovery');
        const latestIndex = await this.deps.getIndex();
        const entry = await this.resolveTrustedEntry();
        const entryFailure = trustedEntryFailure(request, entry);
        if (entryFailure || !entry || canonicalDigest(entry) !== canonicalDigest(initialEntry)) {
          return entryFailure ?? fail('needs-evidence', 'execution-caller-unbound', ['taskId'], 'Resolve the same authenticated host action and caller session through execution');
        }
        const raced = await this.replayRequest(request, latestIndex, entry.caller);
        if (raced) return raced;
        const resolvedContract = resolveContract(latestIndex, request.chainId);
        if (!resolvedContract.ok || !resolvedContract.value.plan) {
          return fail('needs-evidence', 'active-contract-unavailable', ['chainId'], 'Restore the approved active policy and plan');
        }
        const { policy, plan } = resolvedContract.value;
        if (!sameRef(policy.ref, request.expectedPolicyRef) || !sameRef(plan.ref, request.expectedPlanRef)) {
          return fail('correctable', 'active-contract-changed', ['expectedPolicyRef', 'expectedPlanRef'], 'Refresh the run request against the current approved contract');
        }
        const item = plan.body.items.find(value => value.id === request.itemId);
        if (!item || item.method !== 'automated' || !item.runner || !item.argv.length) {
          return fail('correctable', 'verification-item-not-executable', ['itemId'], 'Select an active automated verification item');
        }
        const scope = verifiedItemScope(item, policy.body);
        if (scope && request.methodSourceRef) return fail('correctable', 'verification-scope-mismatch', ['methodSourceRef'],
          'Run the bound plan item. Request an approved revision if its method must change.');
        const issue = greenSelectionIssue(plan.body.items, policy.body, request.origin === 'd-gate' ? undefined : item.id);
        if (issue) {
          if (request.origin === 'dt-recheck' && issue.field === 'selection') {
            return fail('needs-evidence', 'selected-files-unverified', ['selectedFiles'], issue.nextAction);
          }
          return fail('correctable', issue.code, [`${issue.id}.${issue.field}`], issue.nextAction);
        }
        if (greenSelectionMode(item) === 'command'
          && canonicalDigest(request.selectedFiles) !== canonicalDigest(commandSelectionFiles(plan.body.items, item.repoIndex))) {
          return fail('correctable', 'selected-files-unverified', ['selectedFiles'],
            'Use the sorted, unique automated file selections from the same approved repository for this independent command.');
        }
        if (!this.deps.exec) return fail('needs-evidence', 'execution-capability-unavailable', ['shell'], 'Restore the host shell capability; v2 must not skip execution');
        const budgetSnapshot = await this.greenBudgetSnapshot(latestIndex, request, item, initialCaller);
        if (!budgetSnapshot.ok) return budgetSnapshot;


        const selectedFiles = await this.deps.resolveSelection(item, request.selectedFiles);
        if (!Array.isArray(selectedFiles) || selectedFiles.some(path => !validRelativePath(path))
          || new Set(selectedFiles).size !== selectedFiles.length
          || canonicalDigest(selectedFiles) !== canonicalDigest(request.selectedFiles)
          || (item.selection.kind === 'files' && canonicalDigest(selectedFiles) !== canonicalDigest(item.selection.values))) {
          return fail('needs-evidence', 'selected-files-unverified', ['selectedFiles'], 'Resolve the frozen plan selection and verify paths inside the task worktree');
        }
        const planCwd = executionCwd(worktreeDir, item.cwd);
        if (!planCwd) return fail('correctable', 'invalid-plan-cwd', ['cwd'], 'Use a worktree-relative directory inside the approved task workspace');
        if (scope && !await Promise.all([realpath(worktreeDir), realpath(planCwd)])
          .then(([root, directory]) => directory === resolve(root, scope.cwd), () => false)) {
          return fail('needs-evidence', 'verification-scope-directory-unavailable', ['cwd'],
            'Restore the approved verification directory inside the delivery checkout.');
        }
        let actualRunner = item.runner;
        let methodSourcePaths: string[] = [];
        let cwd = planCwd;
        let argv = request.methodSourceRef ? null : expandArgv(item, selectedFiles);
        if (request.methodSourceRef) {
          if (item.verificationType === 'command') {
            return fail('correctable', 'project-method-type-mismatch', ['methodSourceRef'], 'Project test-script selection is available only for test verification items');
          }
          const hasProjectRecommendation = policy.body.runnerConstraints.some((_, index) =>
            policy.body.runnerConstraintKinds?.[index] === 'project-recommendation');
          const hasUserRequirement = policy.body.runnerConstraintKinds?.some(kind => kind === 'user-requirement') ?? false;
          if (!hasProjectRecommendation || hasUserRequirement) {
            return fail('needs-approval', 'project-method-not-approved', ['methodSourceRef'],
              'Use the approved user-required method; project-method selection is unavailable while any runner constraint is a user requirement.');
          }
          if (!policy.sourceRefs.includes(request.methodSourceRef)) {
            return fail('needs-evidence', 'project-method-source-unbound', ['methodSourceRef'],
              'Select an existing project test script whose source was included in the approved RunnerScan evidence.');
          }
          const method = await resolveProjectScriptMethod(worktreeDir, request.methodSourceRef, selectedFiles, planCwd, policy.body);
          if (!method.ok) {
            return fail('needs-evidence', method.code, ['methodSourceRef'],
              'The project source is unreadable, missing, or outside the supported direct test-script form; preserve the source and task for runtime handoff.');
          }
          argv = method.argv;
          actualRunner = method.runner;
          methodSourcePaths = method.sourcePaths;
          cwd = method.cwd;
        }
        if (!argv) return fail('correctable', 'invalid-plan-argv', ['argv'], 'Use the plan argv tokens and valid complete file-selection placeholders');

        const repo = approvedRepoBindings(policy.body)[item.repoIndex ?? 0];
        if (!repo) return fail('correctable', 'verification-repo-index-invalid', ['repoIndex'], 'Select an approved repository index for this verification item');
        const repoDirs = approvedRepoBindings(policy.body).map(binding => binding.repoDir);
        for (const [index, ref] of item.sourceRefs.entries()) {
          const issue = executionSourceIssue(ref, repoDirs, item.repoIndex ?? 0);
          if (issue) return fail('needs-evidence', 'plan-source-unavailable', ['sourceRefs[' + index + ']'],
            issue + ': refresh the approved source binding for repoIndex=' + (item.repoIndex ?? 0));
        }
        const executionSourceRefs = canonicalExecutionSourceRefs(item.sourceRefs, repo.repoDir);
        const issues = new Map<string, string>();
        const sources = await this.deps.resolveSources(executionSourceRefs, item, (ref, stage) => issues.set(ref, stage));
        const sourceArtifacts = executionSourceRefs.map(ref => sources.get(ref));
        if (sourceArtifacts.length !== executionSourceRefs.length
          || sourceArtifacts.some(artifact => !artifact || !validArtifact(artifact) || !artifact.complete)) {
          const missing = executionSourceRefs.flatMap((ref, i) => {
            if (issues.size && !issues.has(ref)) return [];
            const artifact = sourceArtifacts[i];
            return artifact && validArtifact(artifact) && artifact.complete ? []
              : [ref + ' (' + (issues.get(ref) ?? (artifact ? 'invalid-artifact' : 'unavailable')) + ')'];
          });
          return fail('needs-evidence', 'plan-source-unavailable', ['sourceRefs'],
            'repoIndex=' + (item.repoIndex ?? 0) + ': ' + missing.join(', ')
            + (request.origin === 'dt-recheck'
              ? '. Report missing sources to D or storage faults to the host. Preserve the reviewed worktree and refresh the delivery before retrying.'
              : '. D must verify declared bootstrap outputs and restore missing approved sources. The host must repair artifact storage or digest faults. Retry only after verification.'));
        }
        const typedSourceArtifacts = sourceArtifacts.filter((artifact): artifact is ArtifactRef => !!artifact);
        const goScope = scope?.kind === 'go-packages'
          || (scope?.kind === 'repository' && item.argv[0] === 'go' && item.argv[1] === 'test');
        const environment = goScope ? { ...VERIFICATION_ENV, GOENV: 'off', GOWORK: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local' } : VERIFICATION_ENV;
        const environmentRef = await this.deps.artifacts.putJson({
          platform: process.platform, nodeVersion: process.versions.node, runner: actualRunner,
          ...(goScope ? { goWorkspace: 'off', goFlags: '', goToolchain: 'local' } : {}),
        });
        if (!validArtifact(environmentRef) || !environmentRef.complete || environmentRef.mediaType !== 'application/json') {
          return fail('technical-fault', 'environment-evidence-unavailable', ['environmentRef'], 'Persist a complete non-sensitive runner environment note');
        }
        const verifiedRepo = repo;
        const branch = resolvedTarget?.branch ?? '';
        if (!await this.deps.verifyWorktree({ request, item, repo: verifiedRepo, worktreeDir })) {
          return fail('needs-evidence', 'worktree-binding-unverified', ['worktreeDir'], 'Verify the actual repository, branch and task worktree binding');
        }
        const before = await this.deps.snapshot({
          phase: 'before', request, policy: policy.body, plan: plan.body, item,
          selectedFiles: methodSourcePaths.length ? [...selectedFiles, ...methodSourcePaths] : selectedFiles,
          sourceArtifacts: typedSourceArtifacts, worktreeDir, repo, branch,
        });
        if (!validCodeState(before, repo, worktreeDir)) {
          return fail('needs-evidence', 'input-snapshot-incomplete', ['before'], 'Produce a verified read-only manifest for the declared execution inputs');
        }
        const timeoutMs = await this.deps.timeoutMs(item);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return fail('needs-evidence', 'execution-timeout-unavailable', ['timeoutMs'], 'Resolve the configured bounded host timeout');
        let executedArgv = request.methodSourceRef ? [...argv] : planExecutionArgv(item, policy.body, argv);
        if (scope?.kind === 'files' || (scope?.kind === 'repository' && item.runner === 'vitest' && item.verificationType === 'test')) {
          const runnerEntry = resolveVitestEntry(cwd);
          if (!runnerEntry) return fail('needs-evidence', 'verification-runner-unavailable', ['runner'],
            'Restore the approved checkout’s installed Vitest runner and retry the same verification item.');
          executedArgv = [process.execPath, runnerEntry, ...executedArgv.slice(1),
            '--allowOnly=false', '--reporter', verificationReporterPath()];
        }
        if (needsProjectFileReport(request, item, actualRunner, executedArgv)) {
          executedArgv.push('--allowOnly=false', '--reporter', verificationReporterPath());
        }
        if (!executedArgv.length || !executedArgv[0].trim()) {
          return fail('correctable', 'invalid-plan-argv', ['argv'], 'Use the plan argv tokens and valid complete file-selection placeholders');
        }
        const resolved: ResolvedRunRequest = {
          request, argv: executedArgv, cwd, command: quoteShellArgv(executedArgv),
          sourceArtifacts: typedSourceArtifacts, selectedFiles, environmentRef,
          ...(request.methodSourceRef && actualRunner ? { runner: actualRunner } : {}),
        };
        const requestedAt = this.deps.now();
        if (!Number.isFinite(requestedAt) || requestedAt < 0) return fail('technical-fault', 'invalid-clock', [], 'Restore a monotonic event clock');

        const controller = new AbortController();
        const relayAbort = () => controller.abort(signal?.reason);
        if (signal?.aborted) controller.abort(signal.reason);
        else signal?.addEventListener('abort', relayAbort, { once: true });
        this.controllers.set(controller, { taskId: entry.caller.taskId, requestId: request.requestId });
        const guard: ContractExecutionCommitGuard = {
          chainId: request.chainId, taskId: request.taskId, requestId: request.requestId,
          policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef,
          ...(budgetSnapshot.value.length ? { budgetSnapshot: budgetSnapshot.value } : {}),
          ...(initialCaller.runtimeIdentity ? { runtimeIdentity: initialCaller.runtimeIdentity } : {}),
        };
        const pending = { request: resolved, before, requestedAt, effectiveTimeoutMs: timeoutMs };
        let state: 'requested' | 'running' | 'interrupted' = 'requested';
        const hasRunningCheckpoint = (): boolean => state === 'running';
        const persistCheckpoint = async (nextState: typeof state): Promise<boolean> => {
          const event: ContractEvent = {
            type: 'contract/run-checkpoint', chainId: request.chainId,
            pending: { ...pending, state: nextState },
          };
          const committed = await this.commit(event, guard);
          if (committed) state = nextState;
          return committed;
        };
        const markInterrupted = async (): Promise<void> => {
          if (state !== 'interrupted') await persistCheckpoint('interrupted').catch(() => false);
        };

        try {
          if (controller.signal.aborted) return fail('technical-fault', 'execution-aborted-before-request', [], 'Retry only after the caller has a fresh execution scope');
          const requested: ContractEvent = {
            type: 'contract/run-requested', chainId: request.chainId, request: resolved,
            before, requestedAt, effectiveTimeoutMs: timeoutMs,
          };
          const requestGuard = { ...guard, budgetSnapshot: budgetSnapshot.value };
          if (!await this.commit(requested, requestGuard)) {
            if (request.origin === 'd-gate' && initialCaller.runtimeIdentity) {
              for (const snapshot of budgetSnapshot.value) {
                const current = await this.deps.resolveRuntimeGreenBudget?.(
                  request, initialCaller.runtimeIdentity, snapshot.obligationId,
                ).catch(() => null);
                if (!current || !Number.isSafeInteger(current.count) || !Number.isSafeInteger(current.limit)
                  || !Number.isSafeInteger(current.reservedCount)) continue;
                if (current.count >= current.limit) {
                  return fail('needs-approval', 'green-failure-budget-exhausted', [snapshot.obligationId], 'Obtain an explicit human decision before another D GREEN execution');
                }
                if (current.count + current.reservedCount >= current.limit) {
                  return fail('needs-evidence', 'runtime-green-run-slots-reserved', [snapshot.obligationId], 'Wait for or reconcile the already reserved GREEN run before starting another run for this obligation');
                }
              }
            }
            return fail('needs-evidence', 'run-request-cas-failed', ['activeContract', 'failureLedger'], 'Refresh the approved contract and failure budget before starting execution');
          }
          const startedAt = this.deps.now();
          let hostResult;
          try {
            hostResult = await this.deps.exec({
              command: resolved.command, workdir: resolved.cwd, timeoutMs,
              env: environment,
              signal: controller.signal,
              onStarted: async execution => {
                this.handles.set(request.requestId, execution);
                if (!await persistCheckpoint('running')) throw new Error('run checkpoint CAS failed after host handle publication');
              },
            });
          } catch (error) {
            await markInterrupted();
            return fail('technical-fault', 'host-execution-uncertain', ['run'], `Host execution did not produce a trusted result: ${errorText(error)}`);
          }
          if (!validHostResult(hostResult)) {
            await markInterrupted();
            return fail('needs-evidence', 'host-result-invalid', ['run'], 'Preserve the pending execution until the host returns validated process facts');
          }
          if (!hasRunningCheckpoint()) {
            await markInterrupted();
            return fail('technical-fault', 'host-handle-unrecorded', ['run'], 'The host handle was not durably bound before its result was read');
          }
          if (!hostResult.stdout || !hostResult.stderr) {
            await markInterrupted();
            return fail('needs-evidence', 'raw-streams-unavailable', ['stdout', 'stderr'], 'Use the host ShellExecutor raw stream result; a merged tail is not evidence');
          }
          let endedAt: number;
          let after: CodeState;
          try {
            endedAt = this.deps.now();
            after = await this.deps.snapshot({
              phase: 'after', request, policy: policy.body, plan: plan.body, item,
              selectedFiles: methodSourcePaths.length ? [...selectedFiles, ...methodSourcePaths] : selectedFiles,
              sourceArtifacts: typedSourceArtifacts, worktreeDir, repo, branch,
            });
            if (!validCodeState(after, repo, worktreeDir)
              || !await this.deps.verifyWorktree({ request, item, repo, worktreeDir })) {
              await markInterrupted();
              return fail('needs-evidence', 'post-run-binding-unverified', ['after'], 'Preserve the execution as interrupted until its post-run input and worktree binding can be verified');
            }
          } catch (error) {
            await markInterrupted();
            return fail('needs-evidence', 'post-run-snapshot-failed', ['after'], `Preserve the execution as interrupted: ${errorText(error)}`);
          }
          let runId: string;
          let stdout: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
          let stderr: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
          try {
            runId = this.deps.createId();
            stdout = await this.archiveOutput(runId, 'stdout', hostResult.stdout);
            stderr = await this.archiveOutput(runId, 'stderr', hostResult.stderr);
          } catch (error) {
            await markInterrupted();
            return fail('technical-fault', 'run-output-unavailable', ['stdout', 'stderr'], `Raw output could not be durably archived: ${errorText(error)}`);
          }
          const infrastructureError = [hostResult.infrastructureError, stdout.error, stderr.error].filter(text).join('; ') || null;
          const run: RunRecord = {
            id: runId, requestId: request.requestId, chainId: request.chainId, taskId: request.taskId,
            sessionId: entry.caller.sessionId, policyRef: policy.ref, planRef: plan.ref, itemId: item.id,
            obligationIds: item.obligationIds, origin: request.origin, argv: resolved.argv, cwd,
            before, after, startedAt, endedAt,
            process: {
              exitCode: hostResult.exitCode, signal: hostResult.signal, timedOut: hostResult.timedOut,
              aborted: hostResult.aborted ?? false, infrastructureError,
            },
            stdout: stdout.ref, stderr: stderr.ref,
          };
          let assessment: RunAssessment;
          try {
            assessment = await this.assessArchivedRun(run, 'running', item, resolved.runner ?? item.runner, scope, request);
          } catch (error) {
            await markInterrupted();
            return fail('technical-fault', 'run-assessment-unavailable', ['assessment'], `The run was not committed because its assessment could not be constructed: ${errorText(error)}`);
          }
          const recorded: ContractEvent = { type: 'contract/run-recorded', chainId: request.chainId, run };
          if (!await this.commit(recorded, guard)) {
            await markInterrupted();
            return fail('technical-fault', 'run-record-cas-failed', ['activeContract'], 'Keep this run unresolved; do not repeat execution until its durable event state is reconciled');
          }
          const assessed: ContractEvent = { type: 'contract/run-assessed', chainId: request.chainId, assessment };
          if (!await this.commit(assessed, guard)) {
            return fail('technical-fault', 'run-assessment-cas-failed', ['assessment'], 'The run is recorded but requires a controlled assessment retry');
          }
          return { ok: true, value: run };
        } finally {
          signal?.removeEventListener('abort', relayAbort);
          this.controllers.delete(controller);
          this.handles.delete(request.requestId);
        }
      });
    } catch (error) {
      return fail('technical-fault', 'execution-core-error', [], `Execution core stopped fail-closed: ${errorText(error)}`);
    }
  }

  private async interruptOrRejectExisting(
    request: RunRequest, pending: ContractIndex['pendingRuns'] extends Map<string, infer V> ? V : never,
    runtimeIdentity?: RuntimeIdentity,
  ): Promise<OperationResult<RunRecord>> {
    const guard: ContractExecutionCommitGuard = {
      chainId: request.chainId, taskId: request.taskId, requestId: request.requestId,
      policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef,
      ...(runtimeIdentity ? { runtimeIdentity } : {}),
    };
    if (pending.state !== 'interrupted') {
      await this.commit({
        type: 'contract/run-checkpoint', chainId: request.chainId,
        pending: { ...pending, state: 'interrupted' },
      }, guard).catch(() => false);
    }
    return fail('technical-fault', 'run-interrupted', ['requestId'], 'Reconcile the previous host execution through its public handle before another run');
  }

  /**
   * Rebuild a missing assessment from the persisted run and its bound output.
   *
   * The command already ran and its raw streams were archived; losing only the
   * assessment event must not force a second host execution. When an
   * assessment already exists this returns null and the caller keeps its
   * normal idempotency rules.
   */
  private async recoverAssessment(
    run: RunRecord,
    index: ContractIndex,
    caller: ContractExecutionCaller,
  ): Promise<OperationResult<RunAssessment> | null> {
    if ([...index.assessments.values()].some(assessment => assessment.runId === run.id)) return null;
    const pending = index.pendingRuns.get(run.requestId);
    const item = index.plans.get(`${run.planRef.id}:${run.planRef.revision}`)
      ?.body.items.find(value => value.id === run.itemId);
    const unavailable = (detail: string): OperationResult<RunAssessment> =>
      fail('technical-fault', 'run-assessment-missing', ['requestId'], detail);
    if (!pending || !item) {
      return unavailable('The run exists without its frozen request or plan item; restore both before assessing it');
    }
    let assessment: RunAssessment;
    try {
      const policy = index.policies.get(`${run.policyRef.id}:${run.policyRef.revision}`);
      assessment = await this.assessArchivedRun(run, pending.state, item, pending.request.runner ?? item.runner,
        policy ? verifiedItemScope(item, policy.body) : undefined, pending.request.request);
    } catch (error) {
      return fail('technical-fault', 'run-assessment-unavailable', ['assessment'],
        `The run exists but its assessment could not be constructed: ${errorText(error)}`);
    }
    const identity = caller.runtimeIdentity
      ? this.deps.resolveReconciliationIdentity
        ? await this.deps.resolveReconciliationIdentity(pending.request.request, caller.runtimeIdentity)
        : caller.runtimeIdentity
      : undefined;
    if (caller.runtimeIdentity && !identity) {
      return unavailable('The original runtime binding is unavailable; restore it before assessing the run');
    }
    const guard: ContractExecutionCommitGuard = {
      chainId: run.chainId, taskId: run.taskId, requestId: run.requestId,
      policyRef: run.policyRef, planRef: run.planRef,
      ...(identity ? { runtimeIdentity: identity } : {}),
    };
    if (!await this.commit({ type: 'contract/run-assessed', chainId: run.chainId, assessment }, guard)) {
      return fail('technical-fault', 'run-assessment-cas-failed', ['assessment'],
        'The run is recorded but its missing assessment could not be committed; retry only the assessment');
    }
    return { ok: true, value: assessment };
  }

  private async commit(event: ContractEvent, guard: ContractExecutionCommitGuard): Promise<boolean> {
    try { return await this.deps.commit(event, guard); }
    catch { return false; }
  }

  async reconcileInterruptedRun(
    request: RunRequest,
    observation: Parameters<ManagedContractExecution['reconcileInterruptedRun']>[1],
  ): Promise<OperationResult<RunRecord>> {
    if (this.closed) return fail('technical-fault', 'execution-service-closed', [], 'Recreate the service before reconciling an execution');
    if (!validRequest(request)) return fail('correctable', 'invalid-run-request', ['request'], 'Provide the exact frozen interrupted request');
    if (observation.requestId !== request.requestId || observation.source !== 'host-result'
      || !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0) {
      return fail('correctable', 'invalid-reconciliation', ['reconciliation'], 'Provide trusted host facts for the exact original request');
    }
    const entry = await this.resolveTrustedEntry();
    const failure = trustedEntryFailure(request, entry);
    if (failure || !entry) return failure ?? fail('needs-evidence', 'execution-origin-untrusted', ['origin'], 'Reconcile only from the original trusted host execution identity');
    const index = await this.deps.getIndex();
    const pending = index.pendingRuns.get(request.requestId);
    const item = index.plans.get(`${request.expectedPlanRef.id}:${request.expectedPlanRef.revision}`)?.body.items
      .find(value => value.id === request.itemId && value.method === 'automated');
    if (!pending || pending.state !== 'interrupted' || !item
      || canonicalDigest(pending.request.request) !== canonicalDigest(request)) {
      return fail('correctable', 'reconciliation-target-unavailable', ['requestId'], 'Only an exact interrupted pending run may be reconciled');
    }
    const policy = index.policies.get(`${request.expectedPolicyRef.id}:${request.expectedPolicyRef.revision}`);
    const plan = index.plans.get(`${request.expectedPlanRef.id}:${request.expectedPlanRef.revision}`);
    if (!policy || !plan) return fail('needs-evidence', 'contract-unavailable', ['policyRef', 'planRef'], 'Restore the original contract before reconciliation');
    const worktreeDir = pending.request.cwd;
    let runId = observation.runId;
    let stdout: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
    let stderr: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
    try {
      stdout = await this.archiveOutput(runId, 'stdout', observation.stdout);
      stderr = await this.archiveOutput(runId, 'stderr', observation.stderr);
    } catch (error) {
      return fail('technical-fault', 'reconciliation-output-unavailable', ['stdout', 'stderr'], `Host facts could not be durably archived: ${errorText(error)}`);
    }
    const infrastructureError = [observation.process.infrastructureError, stdout.error, stderr.error].filter(text).join('; ') || null;
    const after = pending.before;
    const run: RunRecord = {
      id: runId, requestId: request.requestId, chainId: request.chainId, taskId: request.taskId,
      sessionId: entry.caller.sessionId,
      policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef, itemId: item.id,
      obligationIds: item.obligationIds, origin: request.origin, argv: pending.request.argv,
      cwd: worktreeDir, before: pending.before, after, startedAt: observation.observedAt - 1,
      endedAt: observation.observedAt, process: { ...observation.process, infrastructureError },
      stdout: stdout.ref, stderr: stderr.ref,
    };
    let assessment: RunAssessment;
    try { assessment = this.assess(run, pending.state, observation.stdout, observation.stderr,
      pending.request.runner ?? item.runner, item.verificationType, item.argv); }
    catch (error) {
      return fail('technical-fault', 'reconciliation-assessment-unavailable', ['assessment'], `Host facts could not be assessed: ${errorText(error)}`);
    }
    const callerIdentity = entry.caller.runtimeIdentity;
    if (!callerIdentity) {
      return fail('needs-evidence', 'reconciliation-runtime-identity-unavailable', ['runtimeIdentity'],
        'An adopted V2 interrupted run can be reconciled only through its original persisted runtime identity');
    }
    const identity = await this.deps.resolveReconciliationIdentity?.(request, callerIdentity) ?? callerIdentity;
    const windowIds = await this.deps.resolveReconciliationWindowIds?.(request, identity) ?? null;
    if (!windowIds || (request.origin !== 'dt-recheck' && windowIds.length === 0)) {
      return fail('needs-evidence', 'reconciliation-runtime-binding-unavailable', ['runtimeIdentity'],
        'Restore the persisted quality run binding before reconciling the interrupted execution');
    }
    const guard: ContractExecutionCommitGuard = {
      chainId: request.chainId, taskId: request.taskId, requestId: request.requestId,
      policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef,
      runtimeIdentity: identity,
    };
    if (!await this.commit({
      type: 'contract/run-reconciled', chainId: request.chainId, run,
      reconciliation: {
        requestId: request.requestId,
        runtimeIdentity: identity,
        windowIds, runId, source: 'host-result',
        evidence: [
          { id: `${runId}:stdout`, kind: 'stdout', artifact: stdout.ref },
          { id: `${runId}:stderr`, kind: 'stderr', artifact: stderr.ref },
        ],
        observedAt: observation.observedAt,
      },
    } as never, guard)) {
      return fail('correctable', 'reconciliation-conflict', ['reconciliation'], 'Do not rewrite an existing reconciliation with different host facts');
    }
    const assessed: ContractEvent = { type: 'contract/run-assessed', chainId: request.chainId, assessment };
    if (!await this.commit(assessed, guard)) {
      return fail('technical-fault', 'run-assessment-cas-failed', ['assessment'], 'The reconciled run is recorded but requires a controlled assessment retry');
    }
    return { ok: true, value: run };
  }

  async closeInterruptedRun(request: RunRequest): Promise<OperationResult<RunRecord>> {
    if (this.closed) return fail('technical-fault', 'execution-service-closed', [], 'Recreate the service before settling an interrupted execution');
    if (!validRequest(request)) return fail('correctable', 'invalid-run-request', ['request'], 'Provide the exact frozen interrupted request');
    if (activeRunRequests.has(request.requestId)) {
      return fail('correctable', 'reconciliation-target-active', ['requestId'], 'Wait for the active host execution to settle before closing its request');
    }
    const entry = await this.resolveTrustedEntry();
    const failure = trustedEntryFailure(request, entry);
    if (failure || !entry) return failure ?? fail('needs-evidence', 'execution-origin-untrusted', ['origin'], 'Settle only from the original trusted host execution identity');
    const index = await this.deps.getIndex();
    const pending = index.pendingRuns.get(request.requestId);
    const item = index.plans.get(`${request.expectedPlanRef.id}:${request.expectedPlanRef.revision}`)?.body.items
      .find(value => value.id === request.itemId && value.method === 'automated');
    if (!pending || !item || canonicalDigest(pending.request.request) !== canonicalDigest(request)) {
      return fail('correctable', 'reconciliation-target-unavailable', ['requestId'], 'Only an exact unresolved pending run may be closed');
    }
    const recorded = [...index.runs.values()].find(value => value.requestId === request.requestId);
    if (recorded) {
      const recovered = await this.recoverAssessment(recorded, index, entry.caller);
      return recovered
        ? recovered.ok ? { ok: true, value: recorded } : recovered
        : fail('correctable', 'reconciliation-target-unavailable', ['requestId'], 'Only an exact unresolved pending run may be closed');
    }
    const callerIdentity = entry.caller.runtimeIdentity;
    if (!callerIdentity) {
      return fail('needs-evidence', 'reconciliation-runtime-identity-unavailable', ['runtimeIdentity'],
        'An adopted V2 interrupted run can be closed only through its original persisted runtime identity');
    }
    const identity = await this.deps.resolveReconciliationIdentity?.(request, callerIdentity) ?? callerIdentity;
    const windowIds = await this.deps.resolveReconciliationWindowIds?.(request, identity) ?? null;
    if (!windowIds || (request.origin !== 'dt-recheck' && windowIds.length === 0)) {
      return fail('needs-evidence', 'reconciliation-runtime-binding-unavailable', ['runtimeIdentity'],
        'Restore the persisted quality run binding before closing the interrupted execution');
    }
    const guard: ContractExecutionCommitGuard = {
      chainId: request.chainId, taskId: request.taskId, requestId: request.requestId,
      policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef,
      runtimeIdentity: identity,
    };
    if (pending.state !== 'interrupted') {
      if (!await this.commit({
        type: 'contract/run-checkpoint', chainId: request.chainId,
        pending: { ...pending, state: 'interrupted' },
      }, guard)) {
        return fail('technical-fault', 'run-checkpoint-cas-failed', ['requestId'], 'Preserve the pending run until its interrupted checkpoint can be recorded');
      }
    }
    const runId = this.deps.createId();
    let stdout: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
    let stderr: Awaited<ReturnType<ContractExecutionService['archiveOutput']>>;
    try {
      stdout = await this.archiveOutput(runId, 'stdout', { text: '', truncated: true });
      stderr = await this.archiveOutput(runId, 'stderr', { text: '', truncated: true });
    } catch (error) {
      return fail('technical-fault', 'reconciliation-output-unavailable', ['stdout', 'stderr'], `Host-observation gap could not be durably archived: ${errorText(error)}`);
    }
    const now = this.deps.now();
    const startedAt = Math.max(pending.requestedAt, now - 1);
    const endedAt = Math.max(now, startedAt);
    const observedAt = endedAt;
    const run: RunRecord = {
      id: runId, requestId: request.requestId, chainId: request.chainId, taskId: request.taskId,
      sessionId: entry.caller.sessionId,
      policyRef: request.expectedPolicyRef, planRef: request.expectedPlanRef, itemId: item.id,
      obligationIds: item.obligationIds, origin: request.origin, argv: pending.request.argv,
      cwd: pending.request.cwd, before: pending.before, after: pending.before,
      startedAt, endedAt,
      process: {
        exitCode: null, signal: null, timedOut: false, aborted: false,
        infrastructureError: 'host result observation is unavailable after the execution was interrupted',
      },
      stdout: stdout.ref, stderr: stderr.ref,
    };
    let assessment: RunAssessment;
    try {
      assessment = this.assess(run, 'interrupted', { text: '', truncated: true }, { text: '', truncated: true },
        pending.request.runner ?? item.runner, item.verificationType, item.argv);
    } catch (error) {
      return fail('technical-fault', 'reconciliation-assessment-unavailable', ['assessment'], `Host-observation gap could not be assessed: ${errorText(error)}`);
    }
    if (!await this.commit({
      type: 'contract/run-reconciled', chainId: request.chainId, run,
      reconciliation: {
        requestId: request.requestId, runtimeIdentity: identity, windowIds, runId,
        source: 'host-observation-lost',
        evidence: [
          { id: `${runId}:stdout`, kind: 'stdout', artifact: stdout.ref },
          { id: `${runId}:stderr`, kind: 'stderr', artifact: stderr.ref },
        ],
        observedAt,
      },
    } as never, guard)) {
      return fail('correctable', 'reconciliation-conflict', ['reconciliation'], 'Do not rewrite an existing reconciliation with different facts');
    }
    if (!await this.commit({ type: 'contract/run-assessed', chainId: request.chainId, assessment }, guard)) {
      return fail('technical-fault', 'run-assessment-cas-failed', ['assessment'], 'The closed run is recorded but requires a controlled assessment retry');
    }
    return { ok: true, value: run };
  }

  private async greenBudgetSnapshot(
    index: ContractIndex, request: RunRequest, item: VerificationItem, caller: ContractExecutionCaller,
  ): Promise<OperationResult<readonly { obligationId: string; limit: number; count: number; reservedCount: number }[]>> {
    if (request.origin !== 'd-gate') return { ok: true, value: [] };
    const snapshot: { obligationId: string; limit: number; count: number; reservedCount: number }[] = [];
    for (const obligationId of item.obligationIds) {
      const limit = index.budgetLimits.get(`${request.chainId}:${obligationId}`);
      if (limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) {
        return fail('needs-evidence', 'green-failure-budget-unavailable', ['budgetLimits'], 'Restore the adopted per-obligation GREEN failure limit');
      }
      let count: number;
      let effectiveLimit = limit;
      let reservedCount = 0;
      if (caller.runtimeIdentity) {
        const runtimeBudget = await this.deps.resolveRuntimeGreenBudget?.(request, caller.runtimeIdentity, obligationId);
        if (!runtimeBudget || !Number.isSafeInteger(runtimeBudget.count) || runtimeBudget.count < 0
          || !Number.isSafeInteger(runtimeBudget.limit) || runtimeBudget.limit <= 0
          || !Number.isSafeInteger(runtimeBudget.reservedCount) || runtimeBudget.reservedCount < 0) {
          return fail('needs-evidence', 'runtime-quality-window-unavailable', [obligationId], 'Restore the active V2 quality window bound to this runtime attempt');
        }
        count = runtimeBudget.count;
        effectiveLimit = runtimeBudget.limit;
        reservedCount = runtimeBudget.reservedCount;
      } else {
        count = countTrueGreenFailures([...index.failureLedger.values()], request.chainId, obligationId);
      }
      if (greenBudgetDecision(count, effectiveLimit) === 'human-decision-required') {
        return fail('needs-approval', 'green-failure-budget-exhausted', [obligationId], 'Obtain an explicit human decision before another D GREEN execution');
      }
      if (count + reservedCount >= effectiveLimit) {
        return fail('needs-evidence', 'runtime-green-run-slots-reserved', [obligationId], 'Wait for or reconcile the already reserved GREEN run before starting another run for this obligation');
      }
      snapshot.push({ obligationId, limit: effectiveLimit, count, reservedCount });
    }
    return { ok: true, value: snapshot };
  }

  private async archiveOutput(
    runId: string, stream: 'stdout' | 'stderr', output: { text: string; truncated: boolean; spillPath?: string },
  ): Promise<{ ref: ArtifactRef; error: string | null }> {
    if (typeof output.text !== 'string' || typeof output.truncated !== 'boolean') throw new Error(`Invalid ${stream} output facts`);
    const fullInput = {
      text: output.text, truncated: output.truncated,
      ...(output.spillPath ? { spillPath: output.spillPath } : {}),
    };
    try {
      const ref = await this.deps.artifacts.putOutput(runId, stream, fullInput);
      if (!validArtifact(ref) || ref.mediaType !== 'text/plain' || (output.truncated && !output.spillPath && ref.complete)) {
        throw new Error(`Invalid ${stream} artifact completeness`);
      }
      return { ref, error: null };
    } catch (error) {
      if (!output.spillPath) throw error;
      const ref = await this.deps.artifacts.putOutput(runId, stream, { text: output.text, truncated: true });
      if (!validArtifact(ref) || ref.mediaType !== 'text/plain' || ref.complete) throw new Error(`Invalid fallback ${stream} artifact`);
      return { ref, error: `spill archive failed: ${errorText(error)}` };
    }
  }

  private async assessArchivedRun(
    run: RunRecord, checkpoint: PendingRunRecord['state'], item: VerificationItem, runner: string | null, scope: VerificationScope | undefined, request: RunRequest,
  ): Promise<RunAssessment> {
    const unavailable = { text: '', truncated: true };
    if (checkpoint === 'running' && run.stdout.complete && run.stderr.complete && this.deps.artifacts.readOutput) {
      let streams: [string, string];
      try {
        streams = await Promise.all([
          this.deps.artifacts.readOutput(run.id, 'stdout', run.stdout),
          this.deps.artifacts.readOutput(run.id, 'stderr', run.stderr),
        ]);
      } catch {
        // A missing, oversized or corrupt report cannot certify or debit a run.
        const assessment = this.assess(run, checkpoint, unavailable, unavailable, runner, item.verificationType, item.argv);
        return assessment.category === 'unknown' ? { ...assessment,
          explanation: 'The archived report could not be read and verified. Restore the report or use an approved method that produces a bounded equivalent report.',
        } : assessment;
      }
      if (scope && item.verificationType === 'test') return this.assessScope(run, checkpoint, scope, streams[0], streams[1], item);
      if (needsProjectFileReport(request, item, runner, run.argv)) {
        const files = request.selectedFiles;
        const scope: VerificationScope = { kind: 'files', files, cwd: item.cwd, repoIndex: item.repoIndex ?? 0 };
        return this.assessScope(run, checkpoint, scope, streams[0], streams[1], item, true);
      }
      return this.assess(run, checkpoint, { text: streams[0], truncated: false },
        { text: streams[1], truncated: false }, runner, item.verificationType, item.argv);
    }
    return this.assess(run, checkpoint, unavailable, unavailable, runner, item.verificationType, item.argv);
  }

  private async assessScope(
    run: RunRecord, checkpoint: PendingRunRecord['state'], scope: VerificationScope,
    stdout: string, stderr: string, item: VerificationItem, requireExactFiles = false,
  ): Promise<RunAssessment> {
    const base = this.assess(run, checkpoint, { text: '', truncated: true }, { text: '', truncated: true },
      item.runner, item.verificationType, item.argv);
    if (base.category !== 'unknown' || run.before.inputCoverage !== 'complete' || run.after.inputCoverage !== 'complete') return base;
    const modulePath = scope.kind === 'go-packages' ? await this.archivedGoModule(run, scope.cwd) : undefined;
    // pnpm emits its command and lifecycle exit notice on stderr even for a
    // pure assertion failure. Never ignore additional diagnostics.
    const diagnostics = requireExactFiles && run.argv[0] === 'pnpm'
      ? stderr.split(/\r?\n/).filter(line => !/^\$ vitest run [^\r\n]+$/.test(line)
        && line !== '[ELIFECYCLE] Command failed with exit code 1.').join('\n')
      : stderr;
    const verdict = !diagnostics.trim() || run.process.exitCode === 0
      ? scopeReport(scope, run, stdout, modulePath, requireExactFiles) : { status: 'unknown' as const, count: 0 };
    if (verdict.status === 'unknown') return { ...base,
      explanation: 'The report does not establish complete results for the approved scope. Check the runner and its reported files or packages. Obtain a complete report for the same scope or request an approved method revision.' };
    const category = verdict.status === 'pass'
      ? run.origin === 'red-capture' ? 'unknown' : 'satisfied'
      : run.origin === 'red-capture' ? 'expected-red' : 'true-test-failure';
    const notices = verdict.outside?.slice(0, 6) ?? [];
    return { ...base, category, caseCount: verdict.count, observedFiles: verdict.observedFiles ?? null,
      failureObligationIds: category === 'true-test-failure' ? run.obligationIds : [],
      explanation: `${verdict.count} cases executed in the approved scope. Result: ${verdict.status}.`
        + (notices.length ? ` Outside-scope assertion failures for final summary: ${notices.join(', ')}.` : '') };
  }

  private async archivedGoModule(run: RunRecord, cwd: string): Promise<string | undefined> {
    const expected = cwd === '.' ? 'go.mod' : cwd + '/go.mod';
    for (const ref of run.before.inputs) {
      if (ref.mediaType !== 'application/json') continue;
      const value = await this.deps.artifacts.readJson(ref).catch(() => null) as { sourceRef?: unknown; base64?: unknown } | null;
      if (value?.sourceRef !== expected || typeof value.base64 !== 'string' || canonicalDigest(value) !== ref.sha256) continue;
      const manifest = Buffer.from(value.base64, 'base64').toString('utf8');
      const declarations = [...manifest.matchAll(/^\s*module[ \t]+([\w./@+-]+)[ \t]*(?:\/\/[^\n]*)?$/gm)];
      if (declarations.length === 1) return declarations[0]![1];
    }
    return undefined;
  }

  private assess(
    run: RunRecord, checkpoint: PendingRunRecord['state'],
    rawStdout: { text: string; truncated: boolean }, rawStderr: { text: string; truncated: boolean },
    runner: string | null = null,
    verificationType?: VerificationItem['verificationType'],
    declaredArgv: readonly string[] = [],
  ): RunAssessment {
    const { sessionId, stdout, stderr } = run;
    const stale = codeStateChanged(run.before, run.after);
    const completeOutput = stdout.complete && stderr.complete;
    const caseCount = completeOutput && !rawStdout.truncated && !rawStderr.truncated
      ? explicitCaseCount(rawStdout.text + '\n' + rawStderr.text)
      : null;
    const completeText = completeOutput && !rawStdout.truncated && !rawStderr.truncated;
    // The runner's own protocol decides how its report is read. A runner that
    // emits a structured report is read through that protocol; a runner that
    // only prints a summary line is read through the summary parser. The
    // summary is always read from stdout alone, so a "Tests ..." line that a
    // tool wrote to stderr can never be counted as test cases.
    const detected = completeText ? detectedProtocol(rawStdout.text) : null;
    const protocol = detected ?? structuredProtocolOf(runner);
    const structured = completeText && protocol
      ? parseStructuredReport(rawStdout.text, protocol)
      : null;
    const summary = completeText
      ? (structured && (detected || structured.parsed) ? structured : parseRunnerSummary(rawStdout.text))
      : { parsed: false, parseError: 'the runner output was not completely archived', cases: null };
    const verdict = decideVerificationVerdict({
      ...summary,
      cases: summary.cases ? { ...summary.cases, requested: run.obligationIds } : null,
    });
    const process = run.process;
    let category: RunAssessment['category'] = 'unknown';
    let explanation = 'Execution facts were recorded, but the runner produced no report that shows which cases ran. '
      + 'Next step: run the verification again with a runner whose report names the executed cases.';
    if (checkpoint !== 'running') {
      explanation = 'The post-execution input snapshot was not observed. Inspect the archived output and obtain a fresh verified run before certification.';
    } else if (stale) {
      category = 'stale';
      explanation = 'Controlled inputs changed during execution; this run does not certify the current code.';
    } else if (process.infrastructureError !== null || process.exitCode === null || process.exitCode === 127
      || process.signal !== null || process.timedOut || process.aborted) {
      category = 'infrastructure';
      explanation = 'The host execution was interrupted or failed before test assertions could be trusted.';
    } else if (run.origin === 'd-gate' && (run.before.inputCoverage !== 'complete' || run.after.inputCoverage !== 'complete')) {
      explanation = 'The controlled input snapshot is incomplete. Complete the input manifest and obtain a fresh verification run.';
    } else if (verificationType === 'command') {
      if (run.origin !== 'red-capture' && process.exitCode === 0 && completeText
        && run.before.inputCoverage === 'complete' && run.after.inputCoverage === 'complete') {
        category = 'command-completed';
        explanation = 'The declared command exited zero with complete output and unchanged declared inputs; this does not prove the actual scope or semantic assertions. DT must independently review both.';
      } else {
        category = 'unknown';
        explanation = 'Command completion is not established: inspect the process result, output completeness and input snapshot.';
      }
    } else if (detected && !summary.parsed) {
      category = 'unknown';
      explanation = 'The structured report is incomplete or inconsistent. Inspect the archived output and repair the report before retrying.';
    } else if (caseCount === 0) {
      category = 'zero-tests';
      explanation = 'A complete output stream explicitly reported zero test cases.';
    } else if (!summary.parsed && process.exitCode !== 0
      && explicitAssertionFailure(rawStdout.text + '\n' + rawStderr.text)) {
      // A nonzero run that produced an explicit assertion failure is a real
      // failure even when the runner printed no parseable summary. This is the
      // trusted RED capture path and the custom-runner failure path.
      category = run.origin === 'red-capture' ? 'expected-red' : 'true-test-failure';
      explanation = run.origin === 'red-capture'
        ? 'The trusted RED action produced an explicit assertion failure; its order relative to implementation is not proven.'
        : 'A completed automated run produced an explicit assertion failure without an infrastructure or zero-test category.';
    } else if (verdict.kind === 'fail' && process.exitCode === 0) {
      category = 'unknown';
      explanation = 'The runner reported failing cases but the process exited zero; the results conflict. '
        + 'Next step: inspect the complete runner output and rerun the verification.';
    } else if (verdict.kind === 'fail') {
      category = run.origin === 'red-capture' ? 'expected-red' : 'true-test-failure';
      explanation = run.origin === 'red-capture'
        ? 'The trusted RED action produced an explicit assertion failure; its order relative to implementation is not proven.'
        : verdict.reason;
    } else if (verdict.kind === 'unknown' && !summary.parsed && verificationType === undefined
      && run.origin !== 'red-capture' && !expectsCaseReport(declaredArgv, runner) && detected === null
      && process.exitCode === 0 && completeText && caseCount === null
      && run.before.inputCoverage === 'complete' && run.after.inputCoverage === 'complete') {
      // An item that declares no verification type is ambiguous: its run may
      // print a case report (a test) or only process facts (a lint gate, an
      // assertion script). `expectsCaseReport` removes the ambiguity for this
      // run: when the approved argv carries no test-file placeholder and the
      // runner is not a known report protocol, no case report can be expected,
      // so a zero exit with complete output over an unchanged, fully covered
      // input snapshot proves exactly what a `command` item proves — and no
      // more. Certifying that as `command-completed` keeps the evidence honest
      // and leaves the scope and assertion review to DT.
      category = 'command-completed';
      explanation = 'The declared command exited zero with complete output and unchanged declared inputs; this does not prove the actual scope or semantic assertions. DT must independently review both. '
        + 'The plan item declares no verificationType, so this run is certified as command completion only.';
    } else if (verdict.kind === 'unknown') {
      // Zero relevant tests, an entirely skipped suite and a contradictory
      // report are all "cannot confirm" outcomes, not failures and not passes.
      category = 'unknown';
      explanation = `${verdict.reason} Next step: ${verdict.nextAction}`;
    } else if (verdict.kind === 'pass') {
      if (process.exitCode !== 0) {
        category = 'unknown';
        explanation = 'The runner reported passing cases but the process exited nonzero; the results conflict. '
          + 'Next step: inspect the complete runner output and rerun the verification.';
      } else if (verificationType !== 'test' && !expectsCaseReport(declaredArgv, runner) && detected === null) {
        // A run whose approved argv promises no case report cannot be certified
        // as a passing test suite, whatever its output claims: a lint gate or an
        // assertion script has no cases to report, so a summary line in its
        // output is not evidence of executed cases. Certify the process facts
        // only and leave scope and assertion review to DT.
        const inputsComplete = run.before.inputCoverage === 'complete' && run.after.inputCoverage === 'complete';
        category = inputsComplete ? 'command-completed' : 'unknown';
        explanation = inputsComplete
          ? 'The declared command exited zero with complete output over unchanged declared inputs, so its process facts are certified. Its output claimed executed cases, but the approved argv declares no test scope, so the run is not certified as a passing suite. DT must review the actual scope and assertions.'
          : `${verdict.reason} The controlled inputs were not fully covered, so this run cannot certify the current code. Next step: complete the input manifest and run the verification again.`;
      } else {
        // The runner's own report shows executed cases that passed. This is the
        // only outcome that becomes a satisfied GREEN — and only when the
        // controlled inputs were fully covered. A partial input snapshot cannot
        // certify the current code.
        category = run.before.inputCoverage === 'complete' && run.after.inputCoverage === 'complete'
          ? 'satisfied'
          : 'unknown';
        explanation = category === 'satisfied'
          ? verdict.reason
          : `${verdict.reason} The controlled inputs were not fully covered, so this run cannot certify the current code. Next step: complete the input manifest and run the verification again.`;
      }
    }
    return {
      id: this.deps.createId(), runId: run.id, category, producer: 'system-adapter',
      failureObligationIds: category === 'true-test-failure' ? run.obligationIds : [],
      authorTaskId: null, authorSessionId: sessionId,
      // A command assessment certifies process facts only, so it never carries
      // a case count — including when an untyped item is certified as a command.
      caseCount: checkpoint !== 'running' || category === 'command-completed' ? null : caseCount, observedFiles: null,
      evidenceRefs: [
        { id: `${run.id}:stdout`, artifact: stdout },
        { id: `${run.id}:stderr`, artifact: stderr },
      ],
      explanation,
    };
  }

}

// Older V2 plans have no approved structured scope. The selected test files
// still constrain a project-script override. Never infer a narrower success
// from a broad run or debit unrelated failures when recovering its report.
function needsProjectFileReport(request: RunRequest, item: VerificationItem, runner: string | null, argv: readonly string[]) {
  return item.verificationType === 'test' && runner === 'vitest' && argv[0] === 'pnpm'
    && !!request.methodSourceRef && parseProjectMethodSourceRef(request.methodSourceRef)?.kind === 'script'
    && request.selectedFiles.length > 0;
}

function verificationReporterPath(): string {
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return fileURLToPath(new URL('./verification-vitest-reporter' + extension, import.meta.url));
}

function resolveVitestEntry(cwd: string): string | null {
  try {
    const manifest = createRequire(resolve(cwd, 'package.json')).resolve('vitest/package.json');
    return resolve(dirname(manifest), 'vitest.mjs');
  } catch { return null; }
}

/**
 * Environment every verification run inherits.
 *
 * A package-manager script can rewrite a tracked lockfile before it runs the
 * declared command (`pnpm` installs when its dependency check disagrees with
 * the installed tree). That write is not part of the verified change: it makes
 * the delivery worktree dirty and changes tracked bytes behind the reviewed
 * diff, so the run would be disqualified by its own side effect. These entries
 * turn that implicit install off, leaving the command's declared effects only.
 */
const VERIFICATION_ENV: Readonly<Record<string, string>> = Object.freeze({
  pnpm_config_verify_deps_before_run: 'false',
  npm_config_verify_deps_before_run: 'false',
});

/** Whether the approved argv promises a case report, so a silent report is a real gap. */
function expectsCaseReport(declaredArgv: readonly string[], runner: string | null): boolean {
  if (structuredProtocolOf(runner) !== null) return true;
  if (declaredArgv.some(value => /\{testFiles?\}/.test(value))) return true;
  // An item may name a test script or a test file without a placeholder
  // (`pnpm test:run tests/x.test.js`). Such a run promises a case report, so a
  // silent report stays an unknown result instead of passing as a command.
  return declaredArgv.some(value => /(^|[/\\])tests?([/\\.]|$)|\btest(:|$)/i.test(value));
}

export function createContractExecution(dependencies: ContractExecutionDependencies): ManagedContractExecution {
  return new ContractExecutionService(dependencies);
}
