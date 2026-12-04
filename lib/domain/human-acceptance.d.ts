/**
 * Chain-level human acceptance for the V2 flow.
 *
 * The approved rules (unified-rules R15-R18) require that:
 * - waiting for a human is a planned chain state, not a second "interrupted"
 *   state and not a blocked task;
 * - a draft or a chat message never advances the state — only an explicit
 *   submission with a trusted human actor does;
 * - a submitted issue batch creates exactly one rework D card and one DT
 *   re-review, idempotently per batch id;
 * - an acceptance is bound to a candidate version, so a changed candidate
 *   invalidates it;
 * - W3 is only admitted after every mandatory scenario passed on the current
 *   candidate.
 *
 * This module is pure: it holds the record shapes, the validation rules and
 * the projection helpers. All writes go through the service boundary.
 */
export type AcceptanceScenarioStatus = 'pending' | 'passed' | 'failed' | 'unverifiable';
export interface AcceptanceScenario {
    /** Stable reference into the approved expectation set. */
    ref: string;
    /** The approved expected behavior, quoted from the approved plan. */
    expected: string;
    /** The operation a human can perform to check the scenario. */
    operation: string;
    /** Whether the scenario must pass before W3 may be admitted. */
    mandatory: boolean;
}
export interface AcceptanceCandidate {
    chainId: string;
    /** Monotonic round number; a rework creates the next round. */
    round: number;
    /** Digest of the delivery candidate this acceptance applies to. */
    candidateDigest: string;
    /** The final D delivery the DT review accepted. */
    finalDTaskId: string;
    /** The DT review record that accepted the final D. */
    dtReviewTaskId: string;
    /** Code/input digest actually accepted by the named DT review. */
    codeDigest?: string;
    /** The approval/plan refs the scenarios came from. */
    contractRefs: readonly string[];
    scenarios: readonly AcceptanceScenario[];
}
export interface AcceptanceScenarioResult {
    ref: string;
    status: AcceptanceScenarioStatus;
    /** The human's own note for this scenario. */
    detail: string;
    evidenceRefs: readonly string[];
    updatedAt: number;
}
/** Proof supplied by a trusted human transport after the user confirms one exact action. */
export type AcceptanceHumanSource = Readonly<{
    kind: 'userQuestions';
    questionId: string;
    selected: string;
    actionDigest: string;
} | {
    kind: 'host-connection';
    peerId: string;
    requestId: string;
    actionDigest: string;
}>;
export declare function acceptanceIssuesActionDigest(input: {
    chainId: string;
    round: number;
    candidateDigest: string;
    issues: readonly {
        ref: string;
        detail: string;
    }[];
}): string;
export declare function acceptancePassActionDigest(input: {
    chainId: string;
    round: number;
    candidateDigest: string;
    results: readonly AcceptanceScenarioResult[];
}): string;
export declare function validAcceptanceHumanSource(source: unknown, action: 'issues' | 'pass', expectedActionDigest: string): source is AcceptanceHumanSource;
export interface AcceptanceDraft {
    chainId: string;
    round: number;
    candidateDigest: string;
    /** Free-form issue text the human has not submitted yet. */
    notes: readonly string[];
    /** Unsubmitted issue batch collected in the panel. */
    issues?: readonly {
        ref: string;
        detail: string;
    }[];
    /** Scenario-level results the human has recorded but not submitted. */
    results: readonly AcceptanceScenarioResult[];
    updatedAt: number;
}
export interface AcceptanceIssueBatch {
    batchId: string;
    chainId: string;
    round: number;
    candidateDigest: string;
    /** The issues the human explicitly submitted. */
    issues: readonly {
        ref: string;
        detail: string;
    }[];
    /** The rework D card this batch created. */
    reworkTaskId: string;
    /** The DT re-review card this batch created. */
    reReviewTaskId: string;
    submittedBy: string;
    submittedAt: number;
    /** Authenticated human channel bound to this exact issue set; absent on historical batches. */
    source?: AcceptanceHumanSource;
    /**
     * When the batch was closed.
     *
     * A batch is closed when the rework it created was accepted again — the
     * human accepted the new candidate. An open batch means the rework round is
     * still in flight; a second batch for the same round is refused while it is
     * open.
     */
    closedAt?: number | null;
}
export interface AcceptanceAcceptance {
    chainId: string;
    round: number;
    candidateDigest: string;
    results: readonly AcceptanceScenarioResult[];
    acceptedBy: string;
    acceptedAt: number;
    /** Authenticated human channel bound to the accepted scenario results. */
    source?: AcceptanceHumanSource;
}
export type HumanAcceptanceEventKind = 'acceptance/requested' | 'acceptance/draft-saved' | 'acceptance/submitted' | 'acceptance/passed' | 'acceptance/failed';
export interface HumanAcceptanceEvent {
    kind: HumanAcceptanceEventKind;
    chainId: string;
    round: number;
    candidateDigest: string;
    /** The trusted actor. Only a real human may advance the state. */
    actor: string;
    at: number;
    /** Drafts carry the unsaved notes and results. */
    draft?: AcceptanceDraft;
    /** A submitted issue batch carries the batch record. */
    batch?: AcceptanceIssueBatch;
    /** An acceptance carries the final per-scenario results. */
    acceptance?: AcceptanceAcceptance;
}
/** The only actor kind that can advance a human acceptance state. */
export declare const HUMAN_ACCEPTANCE_ACTOR = "human";
export declare function isHumanAcceptanceActor(actor: string): boolean;
/**
 * Decide the chain-level acceptance outcome from the recorded results.
 *
 * A pending or unverifiable mandatory scenario keeps the chain waiting. It is
 * never silently treated as a pass, and it never blocks a task.
 */
export type AcceptanceOutcome = {
    kind: 'accepted';
    acceptance: AcceptanceAcceptance;
} | {
    kind: 'waiting';
    pendingRefs: readonly string[];
    reason: string;
} | {
    kind: 'failed';
    failedRefs: readonly string[];
    reason: string;
} | {
    kind: 'rejected';
    reason: string;
};
export declare function decideAcceptanceOutcome(input: {
    candidate: AcceptanceCandidate;
    results: readonly AcceptanceScenarioResult[];
    actor: string;
    at: number;
}): AcceptanceOutcome;
/**
 * Decide whether a recorded acceptance still applies to a candidate.
 *
 * An acceptance is bound to one candidate digest. When the candidate changed,
 * the acceptance no longer applies; the scenarios that the system can prove
 * are unaffected may be carried over by the caller, everything else has to be
 * verified again.
 */
export declare function acceptanceAppliesTo(acceptance: AcceptanceAcceptance, candidate: AcceptanceCandidate): boolean;
/** The scenarios that must be verified again after a candidate change. */
export declare function scenariosRequiringReverification(previous: readonly AcceptanceScenarioResult[], candidate: AcceptanceCandidate): readonly string[];
/**
 * Build the issue batch for one explicit human submission.
 *
 * The batch id is derived from the chain, round and candidate, so a repeated
 * submission of the same batch is idempotent, and two different batches in
 * the same round are refused rather than silently merged.
 */
export declare function acceptanceBatchId(input: {
    chainId: string;
    round: number;
    candidateDigest: string;
    issues: readonly {
        ref: string;
        detail: string;
    }[];
}): string;
/**
 * Validate one explicit issue submission.
 *
 * A submission with no issues is not a failure batch: it is a legal "nothing
 * to report" and must not create a rework card.
 */
export declare function validateIssueSubmission(input: {
    chainId: string;
    round: number;
    candidateDigest: string;
    issues: readonly {
        ref: string;
        detail: string;
    }[];
    scenarioRefs: readonly string[];
}): {
    ok: true;
} | {
    ok: false;
    reason: string;
};
/**
 * The approved mandatory targets that include any non-automated verification.
 *
 * A target may have both automated and human requirements at different
 * layers. Automated coverage does not erase an approved docs-only or approved
 * gap requirement for the same target. The policy's verification methods are
 * approval-bound and shared by the service gate, phase model and orchestrator.
 */
export declare function humanAcceptanceScenariosOf(input: {
    policy: {
        body: {
            targets: readonly {
                id: string;
                text: string;
                mandatory: boolean;
            }[];
            verificationRequirements: readonly {
                targetId: string;
                method: string;
            }[];
        };
    };
    plan: {
        body: {
            items: readonly {
                method: string;
                targetIds: readonly string[];
            }[];
        };
    };
}): readonly {
    ref: string;
    expected: string;
}[];
