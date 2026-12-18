import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PREFIX_ROUTES } from '../../src/config.js';
import { handleOpenspecRoute } from '../../src/routes/prefix-router.js';

describe('openspec recovery', () => {
  it.each([
    ['capability-required', /MCP.*恢复.*仅重试一次/],
    ['confirmation-service-unavailable', /审批.*恢复.*仅重试一次/],
    ['execution-contract-v2-closed', /管理员.*停止/],
    ['permission-denied', /原会话.*停止/],
    ['planning-evidence-changed', /证据.*重新.*确认/],
    ['store-failed', /结果未知.*核对.*停止/],
    ['write-uncertain', /结果未知.*本地清单.*原会话.*仅重试一次.*停止/],
  ] as const)('preserves %s and stops before creation', async (reason, hint) => {
    const createChain = vi.fn();
    const confirmDraft = vi.fn(async () => ({ ok: false as const, reason }));
    const result = await handleOpenspecRoute('/openspec: start', { createChain } as never, DEFAULT_PREFIX_ROUTES,
      { workspaceDir: '/ws', checklist: { status: 'draft' } as never, checklistRef: 'wiki/queries/checklists/a.md' }, 'owner', { confirmDraft });
    expect(result).toMatchObject({ approved: false, reason, guidance: expect.stringMatching(hint) });
    expect(confirmDraft).toHaveBeenCalledTimes(1);
    expect(createChain).not.toHaveBeenCalled();
  });
});
