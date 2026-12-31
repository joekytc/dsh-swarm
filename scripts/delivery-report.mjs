// Offline only. Compare independent acceptance records, never task status or efficiency scores.
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8'));
const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const { requirements, quality, context } = input;
if (![requirements, quality].every(list => Array.isArray(list) && list.length && list.every(text))
    || !text(context)) throw Error('Freeze requirements, quality checks and comparison context before testing');
const ids = [...requirements, ...quality];
if (new Set(ids).size !== ids.length) throw Error('Duplicate acceptance criterion');

function evaluate(sample) {
  if (!sample || sample.context !== context || !text(sample.artifact) || !text(sample.reviewer)
    || !Array.isArray(sample.results)) return null;
  const outcomes = new Map();
  for (const row of sample.results) {
    if (!ids.includes(row?.id) || outcomes.has(row.id)) return null;
    const bound = row.artifact === sample.artifact && text(row.evidence);
    outcomes.set(row.id, bound && ['pass', 'fail'].includes(row.outcome) ? row.outcome : 'unknown');
  }
  const passed = ids.filter(id => outcomes.get(id) === 'pass');
  const failed = ids.filter(id => outcomes.get(id) === 'fail');
  const unknown = ids.filter(id => !passed.includes(id) && !failed.includes(id));
  const completed = requirements.filter(id => passed.includes(id)).length;
  return { completed, required: requirements.length, completion: completed / requirements.length,
    passed, failed, unknown };
}

const candidate = evaluate(input.candidate);
const direct = evaluate(input.direct);
const baseline = evaluate(input.baseline);
const lost = control => candidate && control ? control.passed.filter(id => candidate.failed.includes(id)) : null;
const verdict = !candidate ? 'unverified' : candidate.failed.length ? 'failed'
  : candidate.unknown.length ? 'incomplete'
  : !direct || !baseline || direct.unknown.length || baseline.unknown.length ? 'unverified'
  : 'passed';
console.log(JSON.stringify({ quality: verdict, candidate, direct, baseline,
  lostAgainstDirect: lost(direct), lostAgainstBaseline: lost(baseline),
  eligibleForEfficiencyComparison: verdict === 'passed' }));
