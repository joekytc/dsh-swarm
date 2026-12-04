import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('../../client/kanban.css', import.meta.url), 'utf8');
const toastRule = stylesheet.match(/\.dsh-kb-toast\s*\{([^}]+)\}/)?.[1] ?? '';

describe('Kanban session toast position', () => {
  it('places feedback at the upper center of the viewport', () => {
    expect(toastRule).toContain('top: 72px;');
    expect(toastRule).toContain('left: 50%;');
    expect(toastRule).toContain('transform: translateX(-50%);');
    expect(toastRule).not.toContain('bottom:');
  });
});
