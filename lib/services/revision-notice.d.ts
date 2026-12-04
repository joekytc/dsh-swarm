import type { UserMessage } from '@deepseek-ai/dsh-llm';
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
export declare function revisionApprovalNoticeMessage(notice: RevisionApprovalNotice): UserMessage;
/** Queue only against the persisted owner session and the exact live Agent incarnation. */
export declare function notifyRevisionApprovalOwner(agents: {
    get(id: string): unknown;
} | undefined, ownerSessionId: string, notice: RevisionApprovalNotice): boolean;
