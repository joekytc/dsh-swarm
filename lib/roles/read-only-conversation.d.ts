import type { Context } from '@deepseek-ai/cordis';
export declare const READ_ONLY_CONVERSATION_PRESET = "kanban-read-only-conversation";
export declare const READ_ONLY_CONVERSATION_DENIAL = "read-only conversation does not permit tool execution";
export declare function installReadOnlyConversationGuard(context: Context): () => void;
