import type { Context } from '@deepseek-ai/cordis';

export const READ_ONLY_CONVERSATION_PRESET = 'kanban-read-only-conversation';
export const READ_ONLY_CONVERSATION_DENIAL = 'read-only conversation does not permit tool execution';

export function installReadOnlyConversationGuard(context: Context): () => void {
  const tools = context.get('tools');
  if (!tools || typeof tools.guard !== 'function') {
    throw new Error('read-only conversation requires a tool execution guard');
  }
  return tools.guard(() => READ_ONLY_CONVERSATION_DENIAL);
}
