import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const labels = new Map();
const labelArg = process.argv[2] ?? '{}';
const parsedLabels = labelArg.endsWith('.json') || existsSync(labelArg)
  ? JSON.parse(readFileSync(labelArg, 'utf8'))
  : JSON.parse(labelArg);
const labelMap = parsedLabels.labels ?? parsedLabels;
for (const [category, sequences] of Object.entries(labelMap)) {
  if (!['business', 'workflow', 'overhead'].includes(category) || !Array.isArray(sequences)) throw Error('Invalid category');
  for (const seq of sequences) {
    if (!Number.isSafeInteger(seq) || labels.has(seq)) throw Error('Invalid or overlapping annotation');
    labels.set(seq, category);
  }
}
function counter() {
  return { business: 0, workflow: 0, overhead: 0, unknown: 0 };
}
function summarize(values) {
  const attributed = values.business + values.workflow + values.overhead;
  return { ...values, attributed, focus: attributed ? values.business / attributed : null,
    friction: attributed ? values.overhead / attributed : null };
}

const calls = counter();
const tokens = counter();
const modelMs = counter();
const pending = new Set();
let step;
let incomplete = 0;
let missingUsage = 0;
let sessions = 0;
function finish(complete) {
  if (!step) return;
  const label = complete && step.categories.size === 1 ? [...step.categories][0] : 'unknown';
  if (Number.isSafeInteger(step.tokens) && step.tokens >= 0) tokens[label] += step.tokens;
  else missingUsage++;
  if (complete && Number.isFinite(step.duration) && step.duration >= 0) modelMs[label] += step.duration;
  else incomplete++;
  step = undefined;
}
const input = process.argv[3] ? createReadStream(process.argv[3]) : process.stdin;
for await (const line of createInterface({ input })) {
  if (!line.trim()) continue;
  const { type, seq, time, data } = JSON.parse(line);
  if (type === 'session' && ++sessions > 1) throw Error('Supply one session per invocation');
  if (type === 'step/start') {
    finish(false);
    step = { start: time, categories: new Set() };
  } else if (type === 'assistant/message' && step) {
    const usage = data.usage;
    const count = value => Number.isSafeInteger(value) && value >= 0;
    const optionalCount = value => value === undefined || count(value);
    const usable = usage && count(usage.inputTokens) && count(usage.outputTokens)
      && optionalCount(usage.cacheReadTokens) && optionalCount(usage.cacheWriteTokens);
    step.tokens = usable
      ? usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
      : undefined;
    step.duration = time - step.start;
  } else if (type === 'tool/call') {
    const label = labels.get(seq) ?? 'unknown';
    labels.delete(seq);
    calls[label]++;
    step?.categories.add(label);
    pending.add(data.callId);
  } else if (type === 'tool/result') {
    pending.delete(data.message.toolCallId);
  } else if (type === 'step/end') finish(true);
}
finish(false);
if (labels.size) throw Error('Annotations do not match this session');
console.log(JSON.stringify({ calls: summarize(calls), tokens: summarize(tokens), modelMs: summarize(modelMs),
  unanswered: pending.size, incomplete, missingUsage }));
