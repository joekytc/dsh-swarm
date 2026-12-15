import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderRoleContractDetailed } from '../src/dispatcher/contract-context.js';
import { buildV2VContext } from '../src/dispatcher/v-orchestrator.js';
import { R20_PHASE_EXPECT, type ChainOrchestration, type VPhase } from '../src/dispatcher/phase-model.js';
import { installRoleTools } from '../src/roles/toolsets.js';
import { FileEventStore } from '../src/domain/event-store.js';
import { KanbanService } from '../src/domain/kanban-service.js';
import type { BoardState, Role, Task } from '../src/domain/types.js';
import {
  PROMPT_ATTENTION_ROLES,
  PROMPT_ATTENTION_SCENARIOS,
  promptAttentionCorpus,
  type PromptAttentionCell,
} from '../tests/helpers/prompt-attention-corpus.js';
import { approvedPolicyAdmission } from '../tests/helpers/v2-admission-fixture.js';
import { contractFixture } from '../tests/helpers/contract-fixtures.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_PATH = join(ROOT, 'tests/fixtures/prompt-attention-baseline.json');
const BASELINE_COMMIT = 'bcf50f0364dd6ca2f1b12c8bb21a44de53bd71c8';
const BASELINE_BRANCH = 'feat/refact-dispatcher';
const CORPUS_INPUT_PATHS = [
  'tests/helpers/contract-fixtures.ts',
  'tests/helpers/contract-prompt-fixture.ts',
  'tests/helpers/prompt-attention-corpus.ts',
  'tests/helpers/v2-admission-fixture.ts',
] as const;
const V_CASE_NAMES = [
  'phase:p', 'phase:pt', 'phase:w2', 'phase:d', 'phase:dt', 'phase:w3',
  'blocked-review', 'rework', 'resume', 'summary-no-prompt',
] as const;
const PERSONA_PATHS: Record<string, string> = {
  v: 'personas/persona-v.md',
  p: 'personas/persona-p.md',
  pt: 'personas/persona-pt.md',
  w2: 'personas/persona-w.md',
  d: 'personas/persona-d.md',
  dt: 'personas/persona-dt.md',
  w3: 'personas/persona-w.md',
};
const ROLES = [...PROMPT_ATTENTION_ROLES];
const SCENARIOS = [...PROMPT_ATTENTION_SCENARIOS];
const HASH_RE = /^[a-f0-9]{64}$/;
const COMMIT_RE = /^[a-f0-9]{40}$/i;

export interface SourceRefMetrics {
  count: number;
  kinds: string[];
}
export interface PromptCellMetrics {
  role: string;
  scenario: string;
  contractVersion: 'v2';
  chars: number;
  lines: number;
  headings: number;
  sourceRefs: SourceRefMetrics;
  sourceFields: string[];
  focusPosition: number | null;
  sourceSha256: string;
  factCoverage: { present: number; total: number };
  duplicateCount: number;
}
export interface LayerMetrics {
  chars: number;
  lines: number;
  headings: number;
}
export interface WorkerCellMetrics {
  role: string;
  scenario: string;
  contractVersion: 'v2';
  dynamic: PromptCellMetrics;
  persona: LayerMetrics;
  tools: LayerMetrics;
  layerSum: LayerMetrics;
}
export interface ManifestEntry {
  path: string;
  sha256: string;
}
export interface ToolParameterMetrics {
  name: string;
  required: boolean;
  schemaSha256: string;
  schemaChars: number;
  description: { chars: number; sha256: string } | null;
}
export interface ToolDefinitionMetrics {
  name: string;
  description: { chars: number; sha256: string };
  parameters: ToolParameterMetrics[];
}
export interface PersonaSurfaceMetrics extends LayerMetrics {
  role: string;
  path: string;
  sha256: string;
}
export interface ToolSurfaceMetrics {
  role: string;
  tools: ToolDefinitionMetrics[];
  layer: LayerMetrics;
}
export interface VPromptMetrics extends LayerMetrics {
  sourceRefs: SourceRefMetrics;
  sourceFields: string[];
  focusPosition: number | null;
  sourceSha256: string;
  factCoverage: { present: number; total: number };
  duplicateLineClusterCount: number;
}
export interface VCaseMetrics {
  name: string;
  prompt: boolean;
  metrics: VPromptMetrics | null;
}
export interface MetricBaseline {
  schemaVersion: 2;
  source: { commit: string; branch: string };
  fingerprints: {
    productionTs: ManifestEntry[];
    personas: ManifestEntry[];
    corpusInputs: ManifestEntry[];
  };
  cells: WorkerCellMetrics[];
  personaSurfaces: PersonaSurfaceMetrics[];
  toolSurfaces: ToolSurfaceMetrics[];
  vCases: VCaseMetrics[];
  snapshotSha256: string;
}
interface ValidationOptions {
  sourceCommit?: string;
  fingerprints?: Partial<MetricBaseline['fingerprints']>;
}
type MetricGroup = 'productionTs' | 'personas' | 'corpusInputs';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function assertExactKeys(value: Record<string, unknown>, expected: readonly string[], label: string): void {
  const actual = Object.keys(value);
  const extra = actual.filter(key => !expected.includes(key));
  const missing = expected.filter(key => !Object.prototype.hasOwnProperty.call(value, key));
  if (extra.length || missing.length) {
    throw new Error('Invalid prompt attention baseline unexpected field(s) [' + extra.join(', ') + '] or missing field(s) [' + missing.join(', ') + '] in ' + label);
  }
}
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Cannot canonicalize undefined metric data');
  return serialized;
}
function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}
function normalizeMetricText(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}
export function measureTextLayer(text: string): LayerMetrics {
  const normalized = normalizeMetricText(text);
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  return {
    chars: normalized.length,
    lines: lines.length,
    headings: lines.filter(line => /^#{1,6} /.test(line)).length,
  };
}
export function countRepeatedLineClusters(text: string): number {
  const counts = new Map<string, number>();
  for (const line of normalizeMetricText(text).split('\n')) {
    if (line.trim().length > 0) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return [...counts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
}
function renderedMetrics(text: string, sourceSha256: string, expectedFacts: readonly string[] = []): VPromptMetrics {
  const normalized = normalizeMetricText(text);
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  // Provenance evidence is either an inline locator (`sourceField=`) or a
  // reference token. Once facts carry ` <prov refs="N" />` instead of a locator
  // per fact, the marker itself is the evidence: it states how many source refs
  // back the fact, so a prompt that lost all provenance still measures zero.
  const provMarkers = [...normalized.matchAll(/<prov refs="(\d+)" \/>/g)].map(match => 'prov:' + match[1]!);
  const references = sortedUnique([
    ...(normalized.match(/(?:ref|task|event|chain|orchestration|spec|phase|policy|plan|review):[A-Za-z0-9_.:/-]+/g) ?? []),
    ...provMarkers,
  ]);
  const fields = sortedUnique([...normalized.matchAll(/sourceField=([^\s]+)/g)].map(match => match[1]!));
  const focusLine = lines.findIndex(line => line.trim() === '### 本轮焦点');
  const focusPosition = focusLine < 0 ? null : lines.slice(0, focusLine + 1).filter(line => line.trim().length > 0).length;
  return {
    ...measureTextLayer(text),
    sourceRefs: { count: references.length, kinds: sortedUnique(references.map(item => item.slice(0, item.indexOf(':')))) },
    sourceFields: fields,
    focusPosition,
    sourceSha256,
    factCoverage: { present: expectedFacts.filter(fact => normalized.includes(fact)).length, total: expectedFacts.length },
    duplicateLineClusterCount: countRepeatedLineClusters(normalized),
  };
}
/**
 * Render the production followup context from one persisted snapshot so tests can
 * compare the intercepted boundary payload against the same report-measured builder.
 * Returns raw text only to the caller; the report never prints or stores it.
 */
export function renderProductionFollowup(input: Parameters<typeof buildV2VContext>[0]): { text: string; metrics: VPromptMetrics } {
  const text = buildV2VContext(input);
  const sourceSha256 = sha256(stableJson(currentFingerprints().productionTs));
  return { text, metrics: renderedMetrics(text, sourceSha256, []) };
}

export function measurePromptMetrics(
  cell: PromptAttentionCell,
  rendered = renderRoleContractDetailed(cell.view),
  sourceSha256 = sha256(stableJson(currentFingerprints().productionTs)),
): PromptCellMetrics {
  const { duplicateLineClusterCount: _lineDuplicates, factCoverage: _renderedFactCoverage, ...metrics } = renderedMetrics(rendered.text, sourceSha256);
  return {
    role: cell.role,
    scenario: cell.scenario,
    contractVersion: 'v2',
    ...metrics,
    factCoverage: {
      present: cell.facts.filter(fact => rendered.text.includes(fact.marker)).length,
      total: cell.facts.length,
    },
    duplicateCount: rendered.duplicates.length,
  };
}
function asTextMetric(value: VPromptMetrics): Omit<VPromptMetrics, 'sourceRefs' | 'sourceFields' | 'focusPosition' | 'sourceSha256' | 'factCoverage' | 'duplicateLineClusterCount'> {
  return { chars: value.chars, lines: value.lines, headings: value.headings };
}
function addMetrics(left: LayerMetrics, right: LayerMetrics): LayerMetrics {
  return { chars: left.chars + right.chars, lines: left.lines + right.lines, headings: left.headings + right.headings };
}
function listFiles(directory: string, accept: (path: string) => boolean): string[] {
  const output: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        const path = relative(ROOT, absolute).split(sep).join('/');
        if (accept(path)) output.push(path);
      }
    }
  };
  walk(join(ROOT, directory));
  return output.sort();
}
function manifest(paths: readonly string[], root = ROOT): ManifestEntry[] {
  return [...paths].sort().map(path => ({ path, sha256: sha256(readFileSync(resolve(root, path))) }));
}
export function currentFingerprints(): MetricBaseline['fingerprints'] {
  const productionTs = listFiles('src', path => /\.(?:ts|tsx|mts|cts)$/.test(path));
  const personas = listFiles('personas', () => true);
  return {
    productionTs: manifest(productionTs),
    personas: manifest(personas),
    corpusInputs: manifest(CORPUS_INPUT_PATHS),
  };
}
function sourceIdentity(): MetricBaseline['source'] {
  return {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    branch: execFileSync('git', ['branch', '--show-current'], { cwd: ROOT, encoding: 'utf8' }).trim(),
  };
}
export function canonicalSnapshotDigest(value: unknown): string {
  if (!isRecord(value)) throw new Error('Cannot digest a non-object metric snapshot');
  const { snapshotSha256: _ignored, ...payload } = value;
  return sha256(stableJson(payload));
}
function trackedPathsAtCommit(commit: string): { productionTs: string[]; personas: string[] } {
  if (!COMMIT_RE.test(commit)) throw new Error('Invalid prompt attention baseline source commit');
  const output = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, '--', 'src', 'personas'], { cwd: ROOT, encoding: 'utf8' });
  const paths = output.split('\n').filter(Boolean);
  return {
    productionTs: paths.filter(path => path.startsWith('src/') && /\.(?:ts|tsx|mts|cts)$/.test(path)).sort(),
    personas: paths.filter(path => path.startsWith('personas/')).sort(),
  };
}
// Candidate snapshots are measured from the working tree, which may contain source files
// added after the frozen baseline commit; require every tracked baseline path but allow
// extra working-tree paths. The frozen baseline itself contains exactly the tracked set.
function assertManifestCoversTracked(actual: unknown, expected: readonly string[], label: string): asserts actual is string[] {
  if (!Array.isArray(actual) || actual.some(item => typeof item !== 'string')) {
    throw new Error('Invalid prompt attention baseline complete manifest for ' + label);
  }
  const paths = actual as string[];
  if (paths.some((item, index) => index > 0 && paths[index - 1]! >= item)) {
    throw new Error('Invalid prompt attention baseline complete manifest for ' + label);
  }
  if (expected.some(path => !paths.includes(path))) {
    throw new Error('Invalid prompt attention baseline complete manifest for ' + label);
  }
}
function assertStringArrayEqual(actual: unknown, expected: readonly string[], label: string): asserts actual is string[] {
  if (!Array.isArray(actual) || actual.some(item => typeof item !== 'string')
    || actual.length !== expected.length || actual.some((item, index) => item !== expected[index])) {
    throw new Error('Invalid prompt attention baseline complete manifest for ' + label);
  }
}
function validateManifest(value: unknown, label: string): asserts value is ManifestEntry[] {
  if (!Array.isArray(value)) throw new Error('Invalid prompt attention manifest ' + label);
  let previous = '';
  const seen = new Set<string>();
  value.forEach((item, index) => {
    if (!isRecord(item)) throw new Error('Invalid prompt attention manifest entry ' + label + '[' + index + ']');
    assertExactKeys(item, ['path', 'sha256'], label + '[' + index + ']');
    if (typeof item.path !== 'string' || item.path.length === 0 || item.path.startsWith('/') || item.path.includes('..')
      || typeof item.sha256 !== 'string' || !HASH_RE.test(item.sha256)) {
      throw new Error('Invalid prompt attention manifest entry ' + label + '[' + index + ']');
    }
    if (seen.has(item.path) || (previous && previous.localeCompare(item.path) >= 0)) {
      throw new Error('Invalid prompt attention manifest order or duplicate path in ' + label);
    }
    seen.add(item.path);
    previous = item.path;
  });
}
function safeRetainedPath(root: string, path: string): string {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(absoluteRoot, path);
  const rel = relative(absoluteRoot, absolutePath);
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || resolve(rel) === rel && rel.startsWith('/')) {
    throw new Error('Invalid retained input path ' + path);
  }
  return absolutePath;
}
function historicalBlobs(manifestEntries: readonly ManifestEntry[], sourceCommit: string): Map<string, Buffer> {
  const paths = manifestEntries.map(item => item.path);
  const refs = paths.map(path => sourceCommit + ':' + path);
  if (refs.length === 0) return new Map();
  const output = execFileSync('git', ['cat-file', '--batch'], {
    cwd: ROOT,
    input: Buffer.from(refs.join('\n') + '\n'),
    maxBuffer: 128 * 1024 * 1024,
  });
  const blobs = new Map<string, Buffer>();
  let cursor = 0;
  for (const ref of refs) {
    const lineEnd = output.indexOf(10, cursor);
    if (lineEnd < 0) throw new Error('Could not read retained input metadata for ' + ref);
    const header = output.toString('utf8', cursor, lineEnd);
    cursor = lineEnd + 1;
    if (header.endsWith(' missing')) continue;
    const fields = header.split(' ');
    const length = Number(fields[2]);
    if (fields.length !== 3 || fields[1] !== 'blob' || !Number.isSafeInteger(length) || length < 0 || cursor + length > output.length) {
      throw new Error('Invalid retained Git blob response for ' + ref);
    }
    blobs.set(ref.slice(sourceCommit.length + 1), output.subarray(cursor, cursor + length));
    cursor += length;
    if (output[cursor] === 10) cursor += 1;
  }
  return blobs;
}
export function verifyManifestFiles(entries: readonly ManifestEntry[], root: string, sourceCommit?: string): void {
  if (!Array.isArray(entries)) throw new Error('Invalid retained input manifest');
  if (sourceCommit && !COMMIT_RE.test(sourceCommit)) throw new Error('Invalid retained input source commit');
  const blobs = sourceCommit ? historicalBlobs(entries, sourceCommit) : new Map<string, Buffer>();
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || typeof entry.sha256 !== 'string' || !HASH_RE.test(entry.sha256)) {
      throw new Error('Invalid retained input manifest entry');
    }
    const path = safeRetainedPath(root, entry.path);
    const historical = blobs.get(entry.path);
    if (!historical && !existsSync(path)) throw new Error('Missing retained input: ' + entry.path);
    const retained = historical ?? readFileSync(path);
    if (sha256(retained) !== entry.sha256) throw new Error('Retained input hash mismatch: ' + entry.path);
  }
}
export function assertProductionSourcesClean(statusText: string): void {
  for (const line of statusText.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const file = line.slice(3).split(' -> ').at(-1)!.replace(/^"|"$/g, '');
    if (file.startsWith('src/') || file.startsWith('personas/')) {
      throw new Error('Refusing to freeze baseline with dirty production source: ' + file);
    }
  }
}
function assertWorkspaceProductionSourcesClean(): void {
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  assertProductionSourcesClean(status);
}
function personaSurface(role: string): PersonaSurfaceMetrics {
  const path = PERSONA_PATHS[role];
  if (!path) throw new Error('No persona mapping for role ' + role);
  const text = readFileSync(join(ROOT, path), 'utf8');
  return { role, path, ...measureTextLayer(text), sha256: sha256(text) };
}
function roleForTools(role: string): Role {
  return role === 'w2' || role === 'w3' ? 'w' : role as Role;
}
async function toolSurface(role: string): Promise<ToolSurfaceMetrics> {
  const definitions: unknown[] = [];
  const chainId = 'metric-contract-v2';
  const state = { tasks: new Map(), chains: new Map([[chainId, { id: chainId, executionContractVersion: 2 }]]) };
  const context = { tools: { register(definition: unknown) { definitions.push(definition); } } };
  await installRoleTools(context as never, roleForTools(role), {
    kanban: { snapshot: async () => state } as never,
    wiki: {} as never,
    chainId,
    kbMode: 'remote',
    getPagePrefix: () => 'projects/',
  });
  const byName = new Map<string, ToolDefinitionMetrics>();
  const layerParts: string[] = [];
  for (const raw of definitions) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.description !== 'string') {
      throw new Error('Role tool registration returned an incomplete definition for ' + role);
    }
    const parameterSchema = isRecord(raw.parameters) ? raw.parameters : {};
    const properties = isRecord(parameterSchema['properties']) ? parameterSchema['properties'] : {};
    const requiredNames = new Set(Array.isArray(parameterSchema['required']) ? parameterSchema['required'].filter((item): item is string => typeof item === 'string') : []);
    const entries = Object.entries(properties).sort(([a], [b]) => a.localeCompare(b));
    layerParts.push(stableJson(parameterSchema));
    const parameterMetrics = entries.map(([name, schema]) => {
      const schemaText = stableJson(schema);
      const parameterDescription = isRecord(schema) && typeof schema['description'] === 'string' ? schema['description'] : null;
      return {
        name,
        required: requiredNames.has(name) || (isRecord(schema) && schema['required'] === true),
        schemaSha256: sha256(schemaText),
        schemaChars: schemaText.length,
        description: parameterDescription === null ? null : {
          chars: parameterDescription.length,
          sha256: sha256(parameterDescription),
        },
      };
    });
    const metric: ToolDefinitionMetrics = {
      name: raw.name,
      description: { chars: raw.description.length, sha256: sha256(raw.description) },
      parameters: parameterMetrics,
    };
    if (byName.has(metric.name)) throw new Error('Duplicate registered role tool ' + role + '/' + metric.name);
    byName.set(metric.name, metric);
    layerParts.push(raw.description);
  }
  const tools = [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
  if (tools.length === 0) throw new Error('Role has no registered tools: ' + role);
  return { role, tools, layer: measureTextLayer(layerParts.join('\n')) };
}
function fileTask(chainId: string, id: string, status: 'blocked' | 'todo', rework: boolean): Task {
  return {
    id,
    chainId,
    title: 'Synthetic V task',
    body: 'Synthetic V task body',
    assignee: 'd',
    status,
    mode: 'execute',
    priority: 1,
    parents: [],
    children: [],
    createdBy: 'v',
    attempts: 0,
    heartbeats: [],
    sessionId: 'synthetic-session',
    reworkOfTaskId: rework ? 'source-task' : null,
    resumeSessionId: null,
    reviewAttempt: 0,
    reviewStatus: 'not-required',
  };
}
async function buildVCase(name: string, phase: VPhase, variant: 'phase' | 'blocked-review' | 'rework' | 'resume', sourceSha256: string): Promise<VCaseMetrics> {
  const fixture = contractFixture();
  const storageDir = mkdtempSync(join(tmpdir(), 'prompt-attention-v-'));
  try {
    const service = new KanbanService(new FileEventStore(storageDir), undefined, undefined, undefined, () => 'open');
    const approval = fixture.index.approvals.get('approval-a');
    if (!approval) throw new Error('V prompt fixture approval missing');
    const admission = approvedPolicyAdmission(fixture.policy, {
      ...approval,
      context: { kind: 'planning', sessionId: 'owner', repoDir: fixture.tempDir },
    }, 'open');
    const chain = await service.createChain({
      title: 'V prompt metric chain',
      ownerSessionId: 'owner',
      workspaceDir: fixture.tempDir,
      v2Admission: admission.v2Admission,
      approvedPolicy: admission.approvedPolicy,
    }, 'human');
    const card = await service.createSpecCard(chain.id, {
      problem: 'Measure the approved production V prompt',
      solution: 'Use deterministic synthetic contract state',
      user_stories: [],
      impl_decisions: [],
      testing: 'Render the V2 context through the production builder',
      out_of_scope: 'Persist prompt text in the snapshot',
    }, 'human');
    await service.approveSpecCard(card.id, 'human');
    const state = await service.snapshot() as BoardState;
    const active = new Map(fixture.index.active);
    const plans = new Map(fixture.index.plans);
    const planProposals = new Map(fixture.index.planProposals);
    const parents: string[] = [];
    if (phase === 'pt' && variant === 'phase') {
      const producer: Task = {
        ...fileTask(chain.id, 'synthetic-p-producer', 'todo', false),
        title: 'Synthetic completed P plan producer',
        assignee: 'p',
        status: 'done',
        mode: 'openspec',
      };
      state.tasks.set(producer.id, producer);
      parents.push(producer.id);
      const proposalKey = `${fixture.plan.ref.id}:${fixture.plan.ref.revision}`;
      plans.set(proposalKey, fixture.plan);
      planProposals.set(proposalKey, {
        type: 'contract/plan-proposed',
        chainId: chain.id,
        plan: fixture.plan,
        producerTaskId: producer.id,
      });
    }
    active.set(chain.id, {
      policyRef: fixture.policy.ref,
      planRef: phase === 'p' || phase === 'pt' ? null : fixture.plan.ref,
    });
    state.contracts = { ...fixture.index, active, plans, planProposals };
    let blockedTasks: Task[] | undefined;
    let orch: ChainOrchestration = { chainId: chain.id, phase, sessionId: null, waitingOn: null };
    if (variant === 'blocked-review' || variant === 'rework') {
      const task = fileTask(chain.id, 'synthetic-v-task', variant === 'blocked-review' ? 'blocked' : 'todo', variant === 'rework');
      state.tasks.set(task.id, task);
      if (variant === 'blocked-review') {
        blockedTasks = [task];
        const nextSeq = Math.max(0, ...state.events.map(event => event.seq)) + 1;
        state.events.push({ seq: nextSeq, chainId: chain.id, taskId: task.id, kind: 'task/blocked', payload: { reason: 'Synthetic blocked review state' }, author: 'system', at: nextSeq });
        state.events.push({ seq: nextSeq + 1, chainId: chain.id, taskId: task.id, kind: 'task/commented', payload: { body: 'Use the current approved V2 plan.' }, author: 'system', at: nextSeq + 1 });
      } else {
        parents.push(task.id);
      }
    }
    if (variant === 'resume') {
      const seq = Math.max(0, ...state.events.map(event => event.seq)) + 1;
      state.events.push({ seq, chainId: chain.id, taskId: null, kind: 'chain/reopened', payload: { reason: 'Synthetic human resume state' }, author: 'human', at: seq });
      orch = { ...orch, waitingOn: 'chain/reopened', reopenConsumedSeq: seq };
    }
    const expected = R20_PHASE_EXPECT[phase];
    if (!expected) throw new Error('V phase has no prompt expectation: ' + phase);
    const text = buildV2VContext({
      state,
      chainId: chain.id,
      phase,
      expect: expected,
      parents,
      specCard: state.specCards.get(card.id) ?? null,
      orch,
      configProvider: { mode: 'remote', getEffective: () => ({}) } as never,
      ptReason: '',
      ptSuggestions: [],
      ...(blockedTasks ? { blockedTasks } : {}),
    });
    const chainState = state.chains.get(chain.id);
    if (!chainState) throw new Error('V prompt fixture chain state missing');
    const policyRef = `${fixture.policy.ref.id}@${fixture.policy.ref.revision}:${fixture.policy.ref.digest}`;
    const planRef = `${fixture.plan.ref.id}@${fixture.plan.ref.revision}:${fixture.plan.ref.digest}`;
    const expectedFacts = [
      `chain.status=${chainState.status}`,
      `spec.specCard=${card.id}`,
      `repoDir=${fixture.policy.body.repo.repoDir}`,
      `targetBranch=${fixture.policy.body.repo.targetBranch}`,
      `current stage=${phase}`,
      variant === 'blocked-review' ? 'action=review blocked task(s);' : 'action=create exactly one task;',
      ...(variant === 'blocked-review' || variant === 'resume' ? [] : [
        `active policy ref=${policyRef}`,
        phase === 'p' ? 'plan.disposition=not-required' : phase === 'pt' ? `current unadopted P proposal ref=${planRef}` : `active adopted plan ref=${planRef}`,
      ]),
    ];
    return { name, prompt: true, metrics: renderedMetrics(text, sourceSha256, expectedFacts) };
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
    await fixture.dispose();
  }
}
async function vCases(sourceSha256: string): Promise<VCaseMetrics[]> {
  const phases: VPhase[] = ['p', 'pt', 'w2', 'd', 'dt', 'w3'];
  const output: VCaseMetrics[] = [];
  for (const phase of phases) output.push(await buildVCase('phase:' + phase, phase, 'phase', sourceSha256));
  output.push(await buildVCase('blocked-review', 'w2', 'blocked-review', sourceSha256));
  output.push(await buildVCase('rework', 'w2', 'rework', sourceSha256));
  output.push(await buildVCase('resume', 'w2', 'resume', sourceSha256));
  if (R20_PHASE_EXPECT.summary !== null) throw new Error('V summary unexpectedly declares a prompt phase');
  output.push({ name: 'summary-no-prompt', prompt: false, metrics: null });
  return output;
}
function expectedCellPairs(): Array<{ role: string; scenario: string }> {
  return ROLES.flatMap(role => SCENARIOS.map(scenario => ({ role, scenario })));
}
export async function buildMetricBaseline(): Promise<MetricBaseline> {
  const fingerprints = currentFingerprints();
  const sourceSha256 = sha256(stableJson(fingerprints.productionTs));
  const personaSurfaces = ROLES.map(role => personaSurface(role));
  const toolSurfaces: ToolSurfaceMetrics[] = [];
  for (const role of ROLES) toolSurfaces.push(await toolSurface(role));
  const cells = promptAttentionCorpus.map(cell => {
    const dynamic = measurePromptMetrics(cell, undefined, sourceSha256);
    const personaSurfaceMetric = personaSurfaces.find(surface => surface.role === cell.role)!;
    const toolSurfaceMetric = toolSurfaces.find(surface => surface.role === cell.role)!;
    return {
      role: cell.role,
      scenario: cell.scenario,
      contractVersion: 'v2' as const,
      dynamic,
      persona: { chars: personaSurfaceMetric.chars, lines: personaSurfaceMetric.lines, headings: personaSurfaceMetric.headings },
      tools: toolSurfaceMetric.layer,
      layerSum: addMetrics(addMetrics(dynamic, personaSurfaceMetric), toolSurfaceMetric.layer),
    };
  });
  const payload: Omit<MetricBaseline, 'snapshotSha256'> = {
    schemaVersion: 2,
    source: sourceIdentity(),
    fingerprints,
    cells,
    personaSurfaces,
    toolSurfaces,
    vCases: await vCases(sourceSha256),
  };
  return { ...payload, snapshotSha256: canonicalSnapshotDigest(payload) };
}
function validateCount(value: unknown, label: string, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) throw new Error('Invalid metric count ' + label);
}
function validateHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) throw new Error('Invalid metric SHA-256 ' + label);
}
function validateLayer(value: unknown, label: string): asserts value is LayerMetrics {
  if (!isRecord(value)) throw new Error('Invalid metric layer ' + label);
  assertExactKeys(value, ['chars', 'lines', 'headings'], label);
  validateCount(value.chars, label + '.chars');
  validateCount(value.lines, label + '.lines', 1);
  validateCount(value.headings, label + '.headings');
}
function validateSourceRefMetrics(value: unknown, label: string): asserts value is SourceRefMetrics {
  if (!isRecord(value)) throw new Error('Invalid source reference metrics ' + label);
  assertExactKeys(value, ['count', 'kinds'], label);
  validateCount(value.count, label + '.count');
  if (!Array.isArray(value.kinds) || value.kinds.some(item => typeof item !== 'string')) {
    throw new Error('Invalid source reference kinds ' + label);
  }
  const kinds = value.kinds as string[];
  if (kinds.some((item, index) => index > 0 && kinds[index - 1]! >= item)) {
    throw new Error('Invalid source reference kinds ' + label);
  }
}
function validateStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')
    || value.some((item, index) => index > 0 && String(value[index - 1]) >= item)) {
    throw new Error('Invalid sorted string metric ' + label);
  }
}
function validateDynamic(value: unknown, expected: { role: string; scenario: string }, index: number, sourceSha256: string): asserts value is PromptCellMetrics {
  const label = 'cells[' + index + '].dynamic';
  if (!isRecord(value)) throw new Error('Invalid dynamic metric ' + label);
  assertExactKeys(value, ['role', 'scenario', 'contractVersion', 'chars', 'lines', 'headings', 'sourceRefs', 'sourceFields', 'focusPosition', 'sourceSha256', 'factCoverage', 'duplicateCount'], label);
  if (value.role !== expected.role || value.scenario !== expected.scenario || value.contractVersion !== 'v2') {
    throw new Error('Invalid metric cell identity at index ' + index);
  }
  validateCount(value.chars, label + '.chars');
  validateCount(value.lines, label + '.lines', 1);
  validateCount(value.headings, label + '.headings');
  validateCount(value.duplicateCount, label + '.duplicateCount');
  validateHash(value.sourceSha256, label + '.sourceSha256');
  if (value.sourceSha256 !== sourceSha256) throw new Error('Source SHA mismatch ' + label);
  if (value.focusPosition === null) throw new Error('Incomplete focus metric ' + label);
  validateCount(value.focusPosition, label + '.focusPosition', 1);
  if (value.focusPosition > 8) throw new Error('Focus metric exceeds first 8 non-empty lines ' + label);
  validateSourceRefMetrics(value.sourceRefs, label + '.sourceRefs');
  validateStringArray(value.sourceFields, label + '.sourceFields');
  if (value.sourceRefs.count === 0 || value.sourceFields.length === 0) throw new Error('Incomplete provenance metric ' + label);
  if (!isRecord(value.factCoverage)) throw new Error('Invalid fact coverage ' + label);
  assertExactKeys(value.factCoverage, ['present', 'total'], label + '.factCoverage');
  validateCount(value.factCoverage.present, label + '.factCoverage.present');
  validateCount(value.factCoverage.total, label + '.factCoverage.total');
  const corpusCell = promptAttentionCorpus.find(cell => cell.role === expected.role && cell.scenario === expected.scenario);
  if (!corpusCell || value.factCoverage.total !== corpusCell.facts.length || value.factCoverage.present !== corpusCell.facts.length) {
    throw new Error('Incomplete fact coverage ' + label);
  }
}
function validateVPromptMetrics(value: unknown, label: string, sourceSha256: string, caseName: string): asserts value is VPromptMetrics {
  if (!isRecord(value)) throw new Error('Invalid V prompt metrics ' + label);
  assertExactKeys(value, ['chars', 'lines', 'headings', 'sourceRefs', 'sourceFields', 'focusPosition', 'sourceSha256', 'factCoverage', 'duplicateLineClusterCount'], label);
  validateCount(value.chars, label + '.chars', 1);
  validateCount(value.lines, label + '.lines', 1);
  validateCount(value.headings, label + '.headings');
  validateCount(value.duplicateLineClusterCount, label + '.duplicateLineClusterCount');
  validateHash(value.sourceSha256, label + '.sourceSha256');
  if (value.sourceSha256 !== sourceSha256) throw new Error('Source SHA mismatch ' + label);
  if (value.focusPosition === null) throw new Error('Incomplete V focus metric ' + label);
  validateCount(value.focusPosition, label + '.focusPosition', 1);
  if (value.focusPosition > 8) throw new Error('V focus metric exceeds first 8 non-empty lines ' + label);
  validateSourceRefMetrics(value.sourceRefs, label + '.sourceRefs');
  validateStringArray(value.sourceFields, label + '.sourceFields');
  if (value.sourceRefs.count === 0 && value.sourceFields.length === 0) throw new Error('Incomplete V provenance metric ' + label);
  if (!isRecord(value.factCoverage)) throw new Error('Invalid V fact coverage ' + label);
  assertExactKeys(value.factCoverage, ['present', 'total'], label + '.factCoverage');
  validateCount(value.factCoverage.present, label + '.factCoverage.present');
  validateCount(value.factCoverage.total, label + '.factCoverage.total');
  const expectedFactCount = caseName === 'blocked-review' || caseName === 'resume' ? 6 : 8;
  if (value.factCoverage.present !== expectedFactCount || value.factCoverage.total !== expectedFactCount) {
    throw new Error('Incomplete V fact coverage ' + label);
  }
}
function validatePersonaSurfaces(value: unknown): asserts value is PersonaSurfaceMetrics[] {
  if (!Array.isArray(value) || value.length !== ROLES.length) throw new Error('Invalid persona surface count');
  value.forEach((surface, index) => {
    const role = ROLES[index]!;
    if (!isRecord(surface)) throw new Error('Invalid persona surface at index ' + index);
    assertExactKeys(surface, ['role', 'path', 'chars', 'lines', 'headings', 'sha256'], 'personaSurfaces[' + index + ']');
    if (surface.role !== role || surface.path !== PERSONA_PATHS[role]) throw new Error('Invalid persona surface mapping at index ' + index);
    validateLayer({ chars: surface.chars, lines: surface.lines, headings: surface.headings }, 'personaSurfaces[' + index + ']');
    validateHash(surface.sha256, 'personaSurfaces[' + index + '].sha256');
  });
}
function validateToolSurfaces(value: unknown): asserts value is ToolSurfaceMetrics[] {
  if (!Array.isArray(value) || value.length !== ROLES.length) throw new Error('Invalid tool surface count');
  value.forEach((surface, surfaceIndex) => {
    const role = ROLES[surfaceIndex]!;
    const label = 'toolSurfaces[' + surfaceIndex + ']';
    if (!isRecord(surface)) throw new Error('Invalid tool surface ' + label);
    assertExactKeys(surface, ['role', 'tools', 'layer'], label);
    if (surface.role !== role || !Array.isArray(surface.tools) || surface.tools.length === 0) throw new Error('Invalid tool surface identity ' + label);
    validateLayer(surface.layer, label + '.layer');
    let priorName = '';
    for (const [toolIndex, tool] of surface.tools.entries()) {
      const toolLabel = label + '.tools[' + toolIndex + ']';
      if (!isRecord(tool)) throw new Error('Invalid role tool ' + toolLabel);
      assertExactKeys(tool, ['name', 'description', 'parameters'], toolLabel);
      if (typeof tool.name !== 'string' || tool.name.length === 0 || (priorName && priorName.localeCompare(tool.name) >= 0)) throw new Error('Invalid role tool ordering ' + toolLabel);
      priorName = tool.name;
      if (!isRecord(tool.description)) throw new Error('Invalid role tool description ' + toolLabel);
      assertExactKeys(tool.description, ['chars', 'sha256'], toolLabel + '.description');
      validateCount(tool.description.chars, toolLabel + '.description.chars', 1);
      validateHash(tool.description.sha256, toolLabel + '.description.sha256');
      if (!Array.isArray(tool.parameters)) throw new Error('Invalid role tool parameters ' + toolLabel);
      let priorParameter = '';
      for (const [parameterIndex, parameter] of tool.parameters.entries()) {
        const parameterLabel = toolLabel + '.parameters[' + parameterIndex + ']';
        if (!isRecord(parameter)) throw new Error('Invalid role tool parameter ' + parameterLabel);
        assertExactKeys(parameter, ['name', 'required', 'schemaSha256', 'schemaChars', 'description'], parameterLabel);
        if (typeof parameter.name !== 'string' || parameter.name.length === 0 || (priorParameter && priorParameter.localeCompare(parameter.name) >= 0)) throw new Error('Invalid role tool parameter ordering ' + parameterLabel);
        priorParameter = parameter.name;
        if (typeof parameter.required !== 'boolean') throw new Error('Invalid role tool parameter required flag ' + parameterLabel);
        validateHash(parameter.schemaSha256, parameterLabel + '.schemaSha256');
        validateCount(parameter.schemaChars, parameterLabel + '.schemaChars');
        if (parameter.description !== null) {
          if (!isRecord(parameter.description)) throw new Error('Invalid role parameter description ' + parameterLabel);
          assertExactKeys(parameter.description, ['chars', 'sha256'], parameterLabel + '.description');
          validateCount(parameter.description.chars, parameterLabel + '.description.chars', 1);
          validateHash(parameter.description.sha256, parameterLabel + '.description.sha256');
        }
      }
    }
  });
}
function validateCells(value: unknown, sourceSha256: string): asserts value is WorkerCellMetrics[] {
  const pairs = expectedCellPairs();
  if (!Array.isArray(value) || value.length !== pairs.length) throw new Error('Invalid prompt attention baseline: expected 21 layered metric cells');
  value.forEach((cell, index) => {
    const expected = pairs[index]!;
    const label = 'cells[' + index + ']';
    if (!isRecord(cell)) throw new Error('Invalid metric cell at index ' + index);
    assertExactKeys(cell, ['role', 'scenario', 'contractVersion', 'dynamic', 'persona', 'tools', 'layerSum'], label);
    if (cell.role !== expected.role || cell.scenario !== expected.scenario || cell.contractVersion !== 'v2') throw new Error('Invalid metric cell identity at index ' + index);
    validateDynamic(cell.dynamic, expected, index, sourceSha256);
    validateLayer(cell.persona, label + '.persona');
    validateLayer(cell.tools, label + '.tools');
    validateLayer(cell.layerSum, label + '.layerSum');
    const sum = addMetrics(addMetrics(cell.dynamic, cell.persona), cell.tools);
    if (stableJson(sum) !== stableJson(cell.layerSum)) throw new Error('Invalid paired layer sum at index ' + index);
  });
}
function validateVCases(value: unknown, sourceSha256: string): asserts value is VCaseMetrics[] {
  if (!Array.isArray(value) || value.length !== V_CASE_NAMES.length) throw new Error('Invalid V production case count');
  value.forEach((item, index) => {
    const label = 'vCases[' + index + ']';
    if (!isRecord(item)) throw new Error('Invalid V production case ' + label);
    assertExactKeys(item, ['name', 'prompt', 'metrics'], label);
    if (typeof item.name !== 'string' || item.name !== V_CASE_NAMES[index] || typeof item.prompt !== 'boolean') throw new Error('Invalid V production case identity ' + label);
    if (index === V_CASE_NAMES.length - 1) {
      if (item.prompt !== false || item.metrics !== null) throw new Error('V summary case must not contain a prompt');
    } else {
      if (item.prompt !== true) throw new Error('V production prompt case is missing at ' + label);
      validateVPromptMetrics(item.metrics, label + '.metrics', sourceSha256, item.name);
    }
  });
}
function validateNoRawPromptData(value: unknown): void {
  const forbiddenKeys = new Set(['prompttext', 'promptbody', 'taskid', 'chainid', 'sessionid', 'body', 'content', 'credential', 'token']);
  const forbiddenValue = /TASK_TITLE_|TASK_BODY_|OBJECTIVE_|synthetic-chain-id|synthetic-task-id-/;
  const visit = (item: unknown, path: string): void => {
    if (typeof item === 'string' && forbiddenValue.test(item)) throw new Error('Metric-only baseline contains raw prompt marker at ' + path);
    if (Array.isArray(item)) return item.forEach((child, index) => visit(child, path + '[' + index + ']'));
    if (!isRecord(item)) return;
    for (const [key, child] of Object.entries(item)) {
      if (forbiddenKeys.has(key.toLowerCase())) throw new Error('Metric-only baseline contains forbidden field ' + key);
      visit(child, path + '.' + key);
    }
  };
  visit(value, 'snapshot');
}
export function validateMetricBaseline(input: unknown, requested: ValidationOptions = {}): MetricBaseline {
  if (isRecord(input) && input.schemaVersion === 1) throw new Error('Incomplete renderer-only baseline; full layered baseline required');
  if (!isRecord(input) || input.schemaVersion !== 2) throw new Error('Invalid prompt attention baseline schemaVersion');
  assertExactKeys(input, ['schemaVersion', 'source', 'fingerprints', 'cells', 'personaSurfaces', 'toolSurfaces', 'vCases', 'snapshotSha256'], 'snapshot');
  if (!isRecord(input.source)) throw new Error('Invalid prompt attention baseline source identity');
  assertExactKeys(input.source, ['commit', 'branch'], 'source');
  if (typeof input.source.commit !== 'string' || !COMMIT_RE.test(input.source.commit)
    || typeof input.source.branch !== 'string' || input.source.branch.length === 0) throw new Error('Invalid prompt attention baseline source identity');
  if (!isRecord(input.fingerprints)) throw new Error('Invalid prompt attention baseline fingerprints');
  assertExactKeys(input.fingerprints, ['productionTs', 'personas', 'corpusInputs'], 'fingerprints');
  validateManifest(input.fingerprints.productionTs, 'fingerprints.productionTs');
  validateManifest(input.fingerprints.personas, 'fingerprints.personas');
  validateManifest(input.fingerprints.corpusInputs, 'fingerprints.corpusInputs');
  const tracked = trackedPathsAtCommit(input.source.commit);
  assertManifestCoversTracked(input.fingerprints.productionTs.map((entry: ManifestEntry) => entry.path), tracked.productionTs, 'productionTs');
  assertManifestCoversTracked(input.fingerprints.personas.map((entry: ManifestEntry) => entry.path), tracked.personas, 'personas');
  assertStringArrayEqual(input.fingerprints.corpusInputs.map((entry: ManifestEntry) => entry.path), [...CORPUS_INPUT_PATHS], 'corpusInputs');
  const sourceSha256 = sha256(stableJson(input.fingerprints.productionTs as ManifestEntry[]));
  validateCells(input.cells, sourceSha256);
  validatePersonaSurfaces(input.personaSurfaces);
  validateToolSurfaces(input.toolSurfaces);
  validateVCases(input.vCases, sourceSha256);
  validateNoRawPromptData(input);
  const actualDigest = canonicalSnapshotDigest(input);
  if (typeof input.snapshotSha256 !== 'string' || !HASH_RE.test(input.snapshotSha256) || actualDigest !== input.snapshotSha256) {
    throw new Error('Invalid prompt attention baseline snapshot fingerprint');
  }
  if (requested.sourceCommit && input.source.commit !== requested.sourceCommit) throw new Error('Requested source commit does not match frozen baseline source commit');
  for (const group of ['productionTs', 'personas', 'corpusInputs'] as const) {
    const expected = requested.fingerprints?.[group] ?? [];
    const manifest = input.fingerprints[group] as ManifestEntry[];
    for (const item of expected) {
      if (!manifest.some(entry => entry.path === item.path && entry.sha256 === item.sha256)) {
        throw new Error('Requested fingerprint mismatch for ' + group + ':' + item.path);
      }
    }
  }
  return input as unknown as MetricBaseline;
}
function verifyBaselineRetainedInputs(baseline: MetricBaseline): void {
  for (const group of ['productionTs', 'personas', 'corpusInputs'] as const) {
    verifyManifestFiles(baseline.fingerprints[group], ROOT, baseline.source.commit);
  }
}
function metricDelta(before: LayerMetrics, after: LayerMetrics): LayerMetrics {
  return { chars: after.chars - before.chars, lines: after.lines - before.lines, headings: after.headings - before.headings };
}
export async function reportCandidate(baselineInput: MetricBaseline | unknown) {
  const baseline = validateMetricBaseline(baselineInput);
  verifyBaselineRetainedInputs(baseline);
  const candidate = await buildMetricBaseline();
  const cells = baseline.cells.map((before, index) => {
    const after = candidate.cells[index]!;
    return {
      role: before.role,
      scenario: before.scenario,
      before,
      after,
      delta: {
        dynamic: metricDelta(before.dynamic, after.dynamic),
        persona: metricDelta(before.persona, after.persona),
        tools: metricDelta(before.tools, after.tools),
        layerSum: metricDelta(before.layerSum, after.layerSum),
      },
    };
  });
  const personaSurfaces = baseline.personaSurfaces.map((before, index) => ({
    role: before.role,
    before,
    after: candidate.personaSurfaces[index],
    delta: metricDelta(before, candidate.personaSurfaces[index]!),
  }));
  const toolSurfaces = baseline.toolSurfaces.map((before, index) => ({
    role: before.role,
    before,
    after: candidate.toolSurfaces[index],
    delta: metricDelta(before.layer, candidate.toolSurfaces[index]!.layer),
  }));
  const vCases = baseline.vCases.map((before, index) => ({
    name: before.name,
    before,
    after: candidate.vCases[index],
    delta: before.metrics && candidate.vCases[index]!.metrics
      ? metricDelta(before.metrics, candidate.vCases[index]!.metrics!)
      : null,
  }));
  return {
    mode: 'candidate-report' as const,
    baseline: { source: baseline.source, fingerprints: baseline.fingerprints, snapshotSha256: baseline.snapshotSha256 },
    candidate: { source: candidate.source, fingerprints: candidate.fingerprints, snapshotSha256: candidate.snapshotSha256 },
    cells,
    personaSurfaces,
    toolSurfaces,
    vCases,
    totals: {
      cells: cells.length,
      beforeChars: baseline.cells.reduce((sum, cell) => sum + cell.layerSum.chars, 0),
      afterChars: candidate.cells.reduce((sum, cell) => sum + cell.layerSum.chars, 0),
    },
  };
}
export function writeSnapshotCreateOnly(path: string, snapshot: MetricBaseline): void {
  const validated = validateMetricBaseline(snapshot);
  assertWorkspaceProductionSourcesClean();
  verifyManifestFiles([
    ...validated.fingerprints.productionTs,
    ...validated.fingerprints.personas,
    ...validated.fingerprints.corpusInputs,
  ], ROOT);
  try {
    writeFileSync(path, JSON.stringify(validated, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    if (isRecord(error) && error.code === 'EEXIST') throw new Error('Refusing to overwrite immutable baseline: ' + path);
    throw error;
  }
}
function sourceIdentityMatches(): void {
  const identity = sourceIdentity();
  if (identity.commit !== BASELINE_COMMIT || identity.branch !== BASELINE_BRANCH) {
    throw new Error('Refusing to freeze baseline: expected ' + BASELINE_BRANCH + '@' + BASELINE_COMMIT + ', found ' + identity.branch + '@' + identity.commit);
  }
}
function parseArgs(args: string[]): { freeze: boolean; baselinePath: string; requested: ValidationOptions } {
  let freeze = false;
  let baselinePath = BASELINE_PATH;
  const requested: ValidationOptions = { fingerprints: { productionTs: [], personas: [], corpusInputs: [] } };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--freeze-baseline') freeze = true;
    else if (arg === '--baseline') {
      const value = args[++index];
      if (!value) throw new Error('--baseline requires a path');
      baselinePath = resolve(ROOT, value);
    } else if (arg === '--baseline-source') {
      const value = args[++index];
      if (!value) throw new Error('--baseline-source requires a commit SHA');
      requested.sourceCommit = value;
    } else if (arg === '--baseline-fingerprint') {
      const value = args[++index];
      if (!value) throw new Error('--baseline-fingerprint requires group:path=sha256');
      const separator = value.indexOf(':');
      const equals = value.lastIndexOf('=');
      const group = value.slice(0, separator) as MetricGroup;
      const path = value.slice(separator + 1, equals);
      const digest = value.slice(equals + 1);
      if (separator < 1 || equals <= separator + 1 || !['productionTs', 'personas', 'corpusInputs'].includes(group) || !HASH_RE.test(digest)) {
        throw new Error('Invalid --baseline-fingerprint; expected productionTs:path=sha256, personas:path=sha256, or corpusInputs:path=sha256');
      }
      requested.fingerprints![group]!.push({ path, sha256: digest });
    } else {
      throw new Error('Unknown argument ' + arg);
    }
  }
  return { freeze, baselinePath, requested };
}
async function run(): Promise<void> {
  const { freeze, baselinePath, requested } = parseArgs(process.argv.slice(2));
  if (freeze) {
    if (baselinePath !== BASELINE_PATH) throw new Error('--freeze-baseline writes only the checked-in frozen baseline path');
    sourceIdentityMatches();
    assertWorkspaceProductionSourcesClean();
    const snapshot = await buildMetricBaseline();
    writeSnapshotCreateOnly(BASELINE_PATH, snapshot);
    process.stdout.write(JSON.stringify({ mode: 'freeze', source: snapshot.source, cells: snapshot.cells.length, snapshotSha256: snapshot.snapshotSha256 }, null, 2) + '\n');
    return;
  }
  if (!existsSync(baselinePath)) throw new Error('Frozen baseline not found: ' + baselinePath + '; freeze the reviewed source snapshot first');
  const baseline = validateMetricBaseline(JSON.parse(readFileSync(baselinePath, 'utf8')), requested);
  process.stdout.write(JSON.stringify(await reportCandidate(baseline), null, 2) + '\n');
}
const scriptPath = fileURLToPath(import.meta.url);
const invokedDirectly = process.argv.slice(1).some(argument => resolve(argument) === scriptPath);
if (invokedDirectly) {
  void run().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write('prompt-attention-report: ' + message + '\n');
    process.exitCode = 1;
  });
}
