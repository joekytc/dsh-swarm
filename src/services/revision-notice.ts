import { randomUUID } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { hostSessionId } from '../domain/session-rotation.js';

export interface RevisionApprovalNotice {
  chainId: string;
  taskId: string;
  candidateId: string;
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-swarm-revision-notice': {
      kind: 'dsh-swarm-revision-notice';
      form: 'notice';
      summary: string;
      chainId: string;
      taskId: string;
      candidateId: string;
    };
  }
}

/** Build an attributed system notice that asks the owning main session to open Ask Me. */
export function revisionApprovalNoticeMessage(notice: RevisionApprovalNotice): UserMessage {
  const summary = 'D plan change awaits user confirmation';
  return {
    id: randomUUID() as UserMessage['id'],
    role: 'user',
    content: [{
      type: 'text',
      text: [
        'DSH-SWARM SYSTEM NOTICE. This notice is not the user speaking and does not approve a change.',
        `chainId=${notice.chainId}; D taskId=${notice.taskId}; candidateId=${notice.candidateId}`,
        'The D task is blocked on a real approved-scope change. Call kanban_approve_tdd_revision with this exact candidateId now; the tool will show the old/new policy and plan through Ask Me.',
        'Do not infer approval, change the candidate, create a new chain, or resume D before the user answers Ask Me.',
      ].join('\n'),
    }],
    source: {
      kind: 'dsh-swarm-revision-notice',
      form: 'notice',
      summary,
      chainId: notice.chainId,
      taskId: notice.taskId,
      candidateId: notice.candidateId,
    },
  };
}

/** Queue only against the persisted owner session and the exact live Agent incarnation. */
export function notifyRevisionApprovalOwner(
  agents: { get(id: string): unknown } | undefined,
  ownerSessionId: string,
  notice: RevisionApprovalNotice,
): boolean {
  const expected = hostSessionId(ownerSessionId);
  if (!expected || !agents || typeof agents.get !== 'function') return false;
  let agent: unknown;
  for (const id of [...new Set([ownerSessionId.trim(), expected, `dsh:${expected}`])]) {
    try { agent = agents.get(id); }
    catch { return false; }
    if (agent) break;
  }
  if (!agent || typeof agent !== 'object') return false;
  const value = agent as Pick<Agent, 'id' | 'session' | 'followup'>;
  if (hostSessionId(value.id) !== expected || hostSessionId(value.session?.header.id) !== expected
    || typeof value.followup !== 'function') return false;
  try {
    value.followup(revisionApprovalNoticeMessage(notice));
    return true;
  } catch {
    return false;
  }
}
