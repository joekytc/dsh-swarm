import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { stableFailureCode } from '../domain/kanban-recovery.js';

// The SDK strips custom Error properties. Keep only the current dispatch's
// own failure, and discard it if policy replaces the result.
interface Dispatch {
  name: string;
  callId: string;
  failure?: { message: string; code: string };
}
const dispatches = new AsyncLocalStorage<Dispatch>();
const structuredResults = new Set([
  'kanban_complete', 'kanban_get_execution_contract', 'kanban_capture_tdd_red',
  'kanban_dt_recheck', 'kanban_request_tdd_revision',
]);

export function noteToolFailure(name: string, callId: string | undefined, message: string, code: string): void {
  const current = dispatches.getStore();
  if (current && current.name === name && current.callId === callId) current.failure = { message, code };
}

export async function observeToolResult(name: string, callId: string, next: () => Promise<ToolExecutionResult>) {
  const dispatch: Dispatch = { name, callId };
  const result = name.startsWith('kanban_') ? await dispatches.run(dispatch, next) : await next();
  if (result.isError) {
    const code = stableFailureCode(result.error.info)
      ?? (dispatch.failure?.message === result.error.message ? dispatch.failure?.code : null);
    return { result, code: code ?? null };
  }
  // A failed preview is still a successful SDK read. Record its diagnostic
  // at dispatch only, without charging the unchanged-failure budget.
  const value = result.value;
  const code = structuredResults.has(name) && value && typeof value === 'object' && !Array.isArray(value)
    && value['ok'] === false ? stableFailureCode(value['recovery']) ?? stableFailureCode(value) : null;
  return { result, code };
}
