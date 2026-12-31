import { type ContractArtifactStore, type PublicationRecord, type Ref, type RunRecord } from '../domain/execution-contract.js';
import { type GitDelivery } from '../domain/delivery-contract.js';
import type { BoardState, Task } from '../domain/types.js';
import type { KanbanService } from '../domain/kanban-service.js';
export type PublicationPhase = 'w2' | 'w3';
export interface PublicationWriter {
    readonly requireExactRequest?: boolean;
    readonly baseUrl?: string;
    write(pagePath: string, content: string): Promise<{
        path: string;
    }>;
    read(pagePath: string): Promise<{
        path: string;
        rawMd: string;
    }>;
}
export interface TrustedGitEvidence {
    delivery: GitDelivery;
    resolvedCommit: string;
    headSha: string;
    branchMatchesHead: boolean;
    commitInHead: boolean;
    targetRepo: string;
    targetBranch: string | null;
    featureBranch: string;
    targetRepoBound: boolean;
    featureBranchVerified: boolean;
    headExact: boolean;
    changeSetExact: boolean;
    remoteFeatureRef: string | null;
    remoteCommit: string | null;
    remoteFeatureExact: boolean | null;
    chainBound: boolean;
    remoteContainsCommit: boolean | null;
}
export type GitEvidenceReader = (input: {
    state: BoardState;
    chainId: string;
    finalD: Task;
    metadata: Readonly<Record<string, unknown>>;
    requiredPush: boolean;
}) => Promise<TrustedGitEvidence>;
export interface TrustedPublicationContext {
    task: Task;
    phase: PublicationPhase;
    sourceRefs: readonly Ref[];
    pagePath: string;
    contentDigest: string;
}
export interface PublicationResult {
    pagePath: string;
    kbUrl: string;
    publication: PublicationRecord;
    replayed: boolean;
}
export interface ContractPublicationDependencies {
    kanban: Pick<KanbanService, 'snapshot' | 'appendContractEvent'>;
    artifacts: ContractArtifactStore | null;
    mode: 'remote' | 'local';
    pagePrefix?: string;
    readGitEvidence?: GitEvidenceReader;
    verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}
export declare function resolveTrustedPublicationContext(input: {
    state: BoardState;
    taskId: string;
    content: string;
    mode: 'remote' | 'local';
    pagePrefix?: string;
    artifacts: ContractArtifactStore | null;
    readGitEvidence?: GitEvidenceReader;
    verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}): Promise<TrustedPublicationContext>;
/**
 * 已完成的 W3 发布需要独立复核：发布记录绑定正式 D/DT 评审来源，且发布页面当前可读、内容未变。
 * 审计与自动收尾用它证明发布事实，不再把「无法读取」当成评审缺失。
 */
export declare function verifyCompletedW3Publication(input: {
    state: BoardState;
    taskId: string;
    artifacts: ContractArtifactStore | null;
    readPage: (pagePath: string) => Promise<{
        path: string;
        rawMd: string;
    }>;
    readGitEvidence?: GitEvidenceReader;
    verifyRunInputs?: (run: RunRecord) => Promise<boolean>;
}): Promise<boolean>;
/**
 * 把被互链钩子改写的发布页还原成回执正文。
 * 还原只认摘要证明：候选正文的摘要必须等于回执 contentDigest，否则不动页面。
 */
export declare function reconcilePublishedPage(input: {
    state: BoardState;
    taskId: string;
    readPage: (pagePath: string) => Promise<{
        path: string;
        rawMd: string;
    }>;
    writePage: (pagePath: string, content: string) => Promise<unknown>;
}): Promise<'unchanged' | 'restored' | 'unrepairable'>;
/** 收尾前把链上已盖章的发布页对齐回执正文（只按摘要证明，不猜内容）。 */
export declare function reconcileChainPublications(input: {
    state: BoardState;
    chainId: string;
    readPage: (pagePath: string) => Promise<{
        path: string;
        rawMd: string;
    }>;
    writePage: (pagePath: string, content: string) => Promise<unknown>;
}): Promise<{
    restored: string[];
    unrepairable: string[];
}>;
export declare function readAuthoritativeGitDelivery(input: {
    state: BoardState;
    chainId: string;
    finalD: Task;
    metadata: Readonly<Record<string, unknown>>;
    requiredPush: boolean;
}): Promise<TrustedGitEvidence>;
export declare class ContractPublicationService {
    private readonly queues;
    private readonly deps;
    constructor(deps: ContractPublicationDependencies);
    verifyForCompletion(taskId: string, read: PublicationWriter['read']): Promise<void>;
    private verifyOrRecover;
    private verifyReadbackSources;
    publishForTask(taskId: string, content: string, writer: PublicationWriter): Promise<PublicationResult>;
    private serialized;
    private publishOnce;
    /** 把清单页链接写进待发布正文（V2 的 W:kb 任务）。其它任务原样返回。 */
    private withChecklistBackLink;
    private markUncertain;
    private requireMatchingPage;
    private observeOriginal;
}
