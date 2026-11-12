import type { RuntimeTarget } from '../domain/runtime-execution.js';
import type { RuntimePhase } from '../domain/runtime-execution.js';

export interface RuntimeContinueCommand {
  target: RuntimeTarget;
  expectedInterruptionId: string;
  continuationNote?: string;
}

export interface RuntimeUserInputProof extends RuntimeContinueCommand {
  sessionId: string;
  rpcId: string;
  messageId: string;
  callId: string;
  toolName: string;
}

/** Exact raw user RPC evidence bound to the following host-recorded tool call. */
export interface RuntimeUserMessageProof {
  sessionId: string;
  rpcId: string;
  messageId: string;
  callId: string;
  toolName: string;
  userSeq: number;
  callSeq: number;
  text: string;
}

const PHASES = new Set<RuntimePhase>(['p', 'pt', 'w2', 'd', 'dt', 'w3']);

/** Only a complete, explicit command in the current user RPC can authorize recovery. */
export function parseRuntimeContinueCommand(text: string): RuntimeContinueCommand | null {
  const match = /^\/kanban-continue\s+(\S+)\s+(task|phase)\s+(\S+)\s+interruption\s+(\S+)(?:\r?\nNOTE:(?:[ \t])?([\s\S]*))?$/.exec(text);
  if (!match) return null;
  const [, chainId, kind, id, expectedInterruptionId, note] = match;
  if (!chainId || !id || !expectedInterruptionId) return null;
  let target: RuntimeTarget;
  if (kind === 'task') target = { kind: 'task', chainId, taskId: id };
  else if (kind === 'phase' && PHASES.has(id as RuntimePhase)) {
    target = { kind: 'orchestration', chainId, phase: id as RuntimePhase };
  } else return null;
  return {
    target,
    expectedInterruptionId,
    ...(note === undefined ? {} : { continuationNote: note }),
  };
}

interface UserRecord {
  seq: number;
  rpcId: string;
  messageId: string;
  text: string;
}

interface ToolRecord {
  seq: number;
  callId: string;
  name: string;
  userSeq: number;
}

function textContent(content: unknown): string | null {
  if (!Array.isArray(content) || content.some((block) => !block || typeof block !== 'object'
    || (block as { type?: unknown }).type !== 'text' || typeof (block as { text?: unknown }).text !== 'string')) return null;
  return content.map((block) => (block as { text: string }).text).join('');
}

/**
 * Captures post-commit session events. Missing/raced events fail closed; tool
 * arguments never supply the target, interruption, or authorization text.
 */
export class RuntimeUserInputEvidence {
  private readonly users = new Map<string, UserRecord>();
  private readonly calls = new Map<string, ToolRecord>();

  observe(sessionId: string, event: unknown): void {
    if (!sessionId || !event || typeof event !== 'object') return;
    const row = event as { type?: unknown; seq?: unknown; data?: Record<string, unknown> };
    if (typeof row.seq !== 'number' || !Number.isSafeInteger(row.seq) || !row.data) return;
    if (row.type === 'user/message') {
      const message = row.data;
      const source = message['source'] as { kind?: unknown; rpcId?: unknown } | undefined;
      const text = textContent(message['content']);
      if (source?.kind !== 'user' || typeof source.rpcId !== 'string' || !source.rpcId
        || typeof message['id'] !== 'string' || !text) {
        this.users.delete(sessionId);
        return;
      }
      this.users.set(sessionId, { seq: row.seq, rpcId: source.rpcId, messageId: message['id'], text });
      for (const [key, call] of this.calls) if (key.startsWith(sessionId + '\0') && call.userSeq !== row.seq) this.calls.delete(key);
      return;
    }
    if (row.type !== 'tool/call') return;
    const call = row.data;
    const user = this.users.get(sessionId);
    if (typeof call['callId'] !== 'string' || typeof call['name'] !== 'string' || !user || user.seq >= row.seq) return;
    const key = `${sessionId}\0${call['callId']}`;
    this.calls.set(key, { seq: row.seq, callId: call['callId'], name: call['name'], userSeq: user.seq });
    while (this.calls.size > 256) this.calls.delete(this.calls.keys().next().value as string);
  }

  resolveMessage(sessionId: string, callId: string, toolName: string): RuntimeUserMessageProof | null {
    const call = this.calls.get(`${sessionId}\0${callId}`);
    const user = this.users.get(sessionId);
    if (!call || !user || call.userSeq !== user.seq || call.callId !== callId || call.name !== toolName
      || call.userSeq >= call.seq) return null;
    return {
      sessionId, rpcId: user.rpcId, messageId: user.messageId, callId, toolName,
      userSeq: user.seq, callSeq: call.seq, text: user.text,
    };
  }

  resolve(sessionId: string, callId: string, toolName: string): RuntimeUserInputProof | null {
    const proof = this.resolveMessage(sessionId, callId, toolName);
    if (!proof) return null;
    const command = parseRuntimeContinueCommand(proof.text);
    if (!command) return null;
    return {
      sessionId: proof.sessionId, rpcId: proof.rpcId, messageId: proof.messageId,
      callId: proof.callId, toolName: proof.toolName, ...command,
    };
  }

  clear(sessionId: string): void {
    this.users.delete(sessionId);
    for (const key of this.calls.keys()) if (key.startsWith(sessionId + '\0')) this.calls.delete(key);
  }

  clearAll(): void {
    this.users.clear();
    this.calls.clear();
  }
}
