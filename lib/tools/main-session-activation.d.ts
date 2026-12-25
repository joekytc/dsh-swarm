/** Only a top-level conversation session may gain main-session authority. */
export declare function isTopLevelConversationAgent(agent: unknown): boolean;
export declare function activateMainSessionAgent(agent: unknown): boolean;
export declare function isMainSessionActivated(agent: unknown): boolean;
/** Subscribe to activation so tool scopes can register main tools on that exact agent. */
export declare function onMainSessionActivated(listener: (agent: object) => void): () => void;
