import { createHash } from 'node:crypto';
import { promptFixture } from '../tests/helpers/contract-prompt-fixture.js';
import { renderRoleContract } from '../src/dispatcher/contract-context.js';

const NEWLINE = String.fromCharCode(10);
const fixture = promptFixture();
const cells = fixture.matrix.map(row => {
  const text = renderRoleContract(row.view as never);
  const lines = text.split(NEWLINE);
  const marker = lines.indexOf('有效引用（去重）：');
  let referenceLines = 0;
  if (marker >= 0) {
    for (let i = marker + 1; i < lines.length && lines[i].startsWith('- '); i += 1) referenceLines += 1;
  }
  return {
    role: row.role,
    scenario: row.scenario,
    chars: text.length,
    lines: lines.length,
    referenceLines,
    headings: lines.filter(line => line.startsWith('## ')).length,
    sha256: createHash('sha256').update(text).digest('hex'),
  };
});
process.stdout.write(JSON.stringify({ source: 'fixture-render', cells }, null, 2) + NEWLINE);
