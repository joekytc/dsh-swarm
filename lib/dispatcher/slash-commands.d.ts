import type { Context } from '@deepseek-ai/cordis';
import type { PrefixRoutes } from '../config.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { KanbanService } from '../domain/kanban-service.js';
/**
 * Host slash-command names cannot contain `:` (dsh-commands COMMAND_NAME is
 * `[a-z][a-z0-9_-]*`), so the swarm prefix routes (`/plan:` …) are exposed
 * under colon-free command names. Each handler turns the invocation back into
 * the equivalent prefix message and steers it into the session, so the existing
 * `kanban_route` path (and its guidance) stays the single implementation.
 */
export declare const SWARM_COMMAND_IDS: {
    readonly plan: "dsh-swarm/plan:v1";
    readonly openspec: "dsh-swarm/openspec:v1";
    readonly learning: "dsh-swarm/learning:v1";
    readonly sms: "dsh-swarm/sms:v1";
};
export type SwarmCommandKind = keyof typeof SWARM_COMMAND_IDS;
export interface SwarmSlashCommandSpec {
    readonly kind: SwarmCommandKind;
    readonly name: string;
    readonly description: string;
    readonly hint: string;
}
export declare const SWARM_SLASH_COMMANDS: readonly SwarmSlashCommandSpec[];
/** Map a colon-free command invocation back to its configured prefix route message. */
export declare function swarmRouteMessage(kind: SwarmCommandKind, rawInput: string, routes: PrefixRoutes): string;
export interface SwarmSlashCommandDeps {
    readonly readRoutes: () => PrefixRoutes;
    readonly configProvider?: ConfigProvider;
    readonly service?: KanbanService;
}
/** Register the colon-free swarm slash commands globally; returns the disposer. */
export declare function registerSwarmSlashCommands(ctx: Context, readRoutes: () => PrefixRoutes, deps?: Omit<SwarmSlashCommandDeps, 'readRoutes'>): () => void;
/** UI hint rows shown in the `/` menu (client-side mirror of the host commands). */
export declare function swarmSlashHintRows(routes: PrefixRoutes): Array<{
    name: string;
    description: string;
    hint: string;
    equivalent: string;
}>;
