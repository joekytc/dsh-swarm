import type { Handoff } from '../domain/types.js';
export interface BlockedCompletionInputDeps {
    /** Session id that owns the blocked card's last delivery attempt. */
    sessionId: string;
    /** The blocked card's id; only calls targeting it are considered. */
    taskId: string;
    /** Session storage root; defaults to the DSH sessions directory. */
    sessionsRoot?: string;
    /** Working directory of the session, used to locate its storage bucket. */
    cwd?: string;
}
/**
 * Recover the last delivery attempt of a blocked card from its session log.
 *
 * A card blocked before its completion was persisted has no handoff in the
 * board state. The session log still holds the exact tool call the role made,
 * so the blocked disposition can re-run the same preflight against the same
 * delivery instead of refusing to release the card.
 */
export declare function readBlockedCompletionInput(deps: BlockedCompletionInputDeps): Promise<Handoff | null>;
