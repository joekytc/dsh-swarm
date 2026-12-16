import { Context } from '@deepseek-ai/cordis';
import { expect, it } from 'vitest';
import { Config } from '../../src/config.js';
import { R20_PHASE_EXPECT } from '../../src/dispatcher/phase-model.js';
import { buildV2VContext } from '../../src/dispatcher/v-orchestrator.js';
import { ConfigProvider } from '../../src/services/config-provider.js';
import { staticViewFixture } from '../helpers/role-contract-view-fixture.js';

it.each(['p', 'pt', 'w2', 'd', 'dt', 'w3'] as const)('limits %s card instructions to task facts', async phase => {
  const fixture = staticViewFixture('v');
  try {
    const { state, view: { chainId } } = fixture;
    const workspace = state.chains.get(chainId)!.workspaceDir!;
    const prompt = buildV2VContext({
      state, chainId, phase, expect: R20_PHASE_EXPECT[phase]!, parents: [],
      orch: { chainId, phase, sessionId: null, waitingOn: null },
      configProvider: new ConfigProvider(new Context(), Config(), workspace),
      ptReason: '', ptSuggestions: [],
      specCard: {
        id: 'sc_facts', chainId, status: 'approved', attachments: [],
        sections: { problem: 'Preserve behavior', solution: 'Update docs', user_stories: [],
          impl_decisions: [], testing: 'Check links', out_of_scope: 'Code changes' },
        targetBranch: null, rawDialogueRef: null, approvedAt: 1, approvedBy: 'human',
      },
    });
    expect(prompt).toContain('only task facts: objective, scope, task-specific constraints and acceptance references');
    expect(prompt).toContain('Leave role voice, actions and permissions to the role contract');
    expect(prompt).toContain('keep unknown values explicit');
  } finally {
    await fixture.dispose();
  }
});
