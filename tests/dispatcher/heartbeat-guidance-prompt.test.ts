import { describe, expect, it } from 'vitest';
import { renderRoleContract } from '../../src/dispatcher/contract-context.js';
import { legacyDInstructions, legacyRoleInstructions } from '../../src/dispatcher/legacy-role-instructions.js';
import type { RoleContractView } from '../../src/domain/role-contract.js';
import { promptFixture } from '../helpers/contract-prompt-fixture.js';

const HEARTBEAT_MARK = '### 长任务心跳';
const asView = (view: unknown): RoleContractView => view as RoleContractView;

describe('heartbeat guidance in role prompts', () => {
  const fixture = promptFixture();

  it('renders the heartbeat guidance on the v2 contract path for every task role', () => {
    const renderedByRole = new Map<string, string>();
    for (const entry of fixture.matrix) {
      const rendered = renderRoleContract(asView(entry.view));
      renderedByRole.set(entry.role, rendered);
    }

    for (const role of ['p', 'pt', 'w2', 'd', 'dt', 'w3']) {
      const rendered = renderedByRole.get(role)!;
      expect(rendered, role).toContain(HEARTBEAT_MARK);
      expect(rendered, role).toContain('心跳是幂等的保活动作');
      expect(rendered, role).toContain('不要用反复发心跳来重试失败操作');
    }

    // V is a session, not a task, and it never renders a task contract.
    expect(renderedByRole.get('v')).not.toContain(HEARTBEAT_MARK);
  });

  it('renders the heartbeat guidance on the legacy path for the task roles', () => {
    for (const role of ['p', 'pt', 'w', 'dt'] as const) {
      const rendered = legacyRoleInstructions({ assignee: role }, 'remote');
      expect(rendered, role).toContain(HEARTBEAT_MARK);
      expect(rendered, role).toContain('心跳是幂等的保活动作');
    }

    const dInstructions = legacyDInstructions(null);
    expect(dInstructions).toContain(HEARTBEAT_MARK);
    expect(dInstructions).toContain('心跳是幂等的保活动作');
  });

  it('keeps hard call limits out of the prompt so the runtime stays the single authority', () => {
    const rendered = renderRoleContract(asView(fixture.matrix.find(entry => entry.role === 'd')!.view));
    const legacy = legacyDInstructions(null);

    for (const text of [rendered, legacy]) {
      expect(text).not.toMatch(/最多\s*\d+\s*次/);
      expect(text).not.toMatch(/上限\s*\d+\s*次/);
    }
  });

  it('describes the heartbeat action without promising a specific frequency', () => {
    const rendered = renderRoleContract(asView(fixture.matrix.find(entry => entry.role === 'd')!.view));
    const line = rendered.split('\n').find(value => value.startsWith('- 长任务'));
    expect(line).toBeDefined();
    expect(line).toContain('心跳保活');
    expect(line).not.toMatch(/\d+\s*(秒|分钟|小时)/);
  });
});
