import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const roles = ['kanban-p', 'kanban-d', 'kanban-w', 'kanban-dt', 'kanban-v', 'kanban-pt'];

describe('gate rejection relay contract', () => {
  it.each(roles)('%s relays gate rejections and blocked-task actions to the human', (role) => {
    const persona = readFileSync(new URL(`../../personas/${role}/agent.cordis.yml`, import.meta.url), 'utf8');
    expect(persona).toContain('When a gate rejects or your task is blocked');
    expect(persona).toContain('relay the full reason and the required user action to the human');
    expect(persona).toContain('do not silently retry');
  });
});
