import { describe, expect, it } from 'vitest';
import { renderRoleContractDetailed } from '../../src/dispatcher/contract-context.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const fixture = promptFixture();

describe('prompt attention projection', () => {
  it.each(fixture.matrix)('$role / $scenario puts a traceable focus before detail', ({ role, scenario, view }) => {
    const rendered = renderRoleContractDetailed(view).text;
    const nonEmpty = rendered.split('\n').filter(line => line.trim().length > 0);
    const focusStart = nonEmpty.indexOf('### 本轮焦点');
    expect(focusStart).toBeGreaterThanOrEqual(0);
    expect(focusStart).toBeLessThanOrEqual(3);

    const focusEnd = nonEmpty.findIndex((line, index) => index > focusStart && line.startsWith('## '));
    const focusLines = nonEmpty.slice(focusStart + 1, focusStart + 5);
    const bullets = focusLines.filter(line => line.startsWith('- '));
    expect(bullets.length).toBeGreaterThanOrEqual(3);
    expect(bullets.length).toBeLessThanOrEqual(5);
    expect(nonEmpty.slice(0, 8)).toContain('### 本轮焦点');

    const currentTask = 'CURRENT_TASK_' + role + '_' + scenario;
    expect(rendered.match(new RegExp(currentTask, 'g')) ?? []).toHaveLength(1);
    expect(focusLines.join('\n')).toContain(currentTask);
    expect(focusLines.join('\n')).toContain('ref:request-current');
    expect(focusLines.join('\n')).toContain('environment=unknown');
    expect(focusLines.join('\n')).toContain(scenario === 'resume' ? 'unknown=0' : 'unknown=1');
    expect(focusLines.join('\n')).not.toContain('missing-binding 当前命中');
  });

  it.each(['p', 'pt', 'w2', 'd', 'dt', 'w3', 'v'] as const)('%s resume keeps recovery facts distinct in focus', role => {
    const view = fixture.matrix.find(item => item.role === role && item.scenario === 'resume')!.view;
    const rendered = renderRoleContractDetailed(view).text;
    const nonEmpty = rendered.split('\n').filter(line => line.trim().length > 0);
    const focusIndex = nonEmpty.indexOf('### 本轮焦点');
    const focusEnd = nonEmpty.findIndex((line, index) => index > focusIndex && line.startsWith('## '));
    const focus = nonEmpty.slice(focusIndex, focusIndex + 5);
    expect(focus.join('\n')).toContain('status=blocked');
    expect(focus.join('\n')).toContain('checkpoint=checkpoint-current');
    expect(focus.join('\n')).toContain('inspect the latest bound receipt');
    expect(focus.join('\n')).toContain('ref:user-comment-current');
    expect(rendered).toContain('USER_RECOVERY_DIRECTION_CURRENT');
  });
});
