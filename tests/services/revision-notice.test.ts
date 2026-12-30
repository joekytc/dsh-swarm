import { describe, expect, it, vi } from 'vitest';
import { notifyRevisionApprovalOwner, revisionApprovalNoticeMessage } from '../../src/services/revision-notice.js';

describe('D revision owner notice', () => {
  const notice = { chainId: 'chain-a', taskId: 'task-d', candidateId: 'candidate-a' };

  it('queues an attributed notice on the exact owning top-level Agent', () => {
    const followup = vi.fn();
    const agent = { id: 'owner-session', session: { header: { id: 'owner-session' } }, followup };
    const agents = { get: vi.fn((id: string) => id === 'owner-session' ? agent : undefined) };

    expect(notifyRevisionApprovalOwner(agents, 'owner-session', notice)).toBe(true);
    expect(agents.get).toHaveBeenCalledWith('owner-session');
    expect(followup).toHaveBeenCalledTimes(1);
    const message = followup.mock.calls[0]![0];
    expect(message.source).toMatchObject({
      kind: 'dsh-swarm-revision-notice', form: 'notice',
      chainId: notice.chainId, taskId: notice.taskId, candidateId: notice.candidateId,
    });
    expect(message.source.summary).toContain('confirmation');
    expect(message.content[0]?.text).toContain('not the user speaking');
    expect(message.content[0]?.text).toContain('does not approve');
    expect(message.content[0]?.text).toContain('kanban_approve_tdd_revision');
  });

  it('fails closed when the owner session is absent or does not match the registry identity', () => {
    expect(notifyRevisionApprovalOwner({ get: () => undefined }, 'owner-session', notice)).toBe(false);
    expect(notifyRevisionApprovalOwner({ get: () => ({
      id: 'other-session', session: { header: { id: 'owner-session' } }, followup: vi.fn(),
    }) }, 'owner-session', notice)).toBe(false);
  });

  it('finds the owner agent when Mira exposes the session as `dsh:<id>`', () => {
    const followup = vi.fn();
    const agent = { id: 'dsh:owner-session', session: { header: { id: 'dsh:owner-session' } }, followup };
    expect(notifyRevisionApprovalOwner({
      get: (id: string) => id === 'dsh:owner-session' ? agent : undefined,
    }, 'owner-session', notice)).toBe(true);
    expect(followup).toHaveBeenCalledTimes(1);

    const plain = { id: 'owner-session', session: { header: { id: 'owner-session' } }, followup: vi.fn() };
    expect(notifyRevisionApprovalOwner({
      get: (id: string) => id === 'owner-session' ? plain : undefined,
    }, 'dsh:owner-session', notice)).toBe(true);
    expect(notifyRevisionApprovalOwner({
      get: () => ({ id: 'dsh:other-session', session: { header: { id: 'dsh:other-session' } }, followup: vi.fn() }),
    }, 'owner-session', notice)).toBe(false);
  });
});
