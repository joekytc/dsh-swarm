/**
 * Client-side `/` menu hints for the swarm prefix routes.
 *
 * Host command names cannot contain `:`, so `/plan:` is not a host command.
 * This input-trigger source shows the familiar `/plan:` / `/openspec:` rows
 * and submits the equivalent colon-free host command (`/swarm-plan` …).
 * That host command activates the main-session tool surface for this exact
 * agent and steers the `/plan:` message into the conversation, so the swarm
 * workflow also works outside the swarm preset.
 */
export interface SwarmSlashHint {
  /** Menu row name (without the leading slash). */
  readonly name: string;
  /** Host command that performs the action. */
  readonly command: string;
  readonly description: string;
  readonly hint: string;
}

export const SWARM_SLASH_HINTS: readonly SwarmSlashHint[] = [
  { name: 'plan:', command: 'swarm-plan', description: '蜂群需求规划：只澄清不改代码（等价 /plan:）', hint: '<需求描述>' },
  { name: 'openspec:', command: 'swarm-openspec', description: '确认清单并创建交付链（等价 /openspec:）', hint: '[清单 ref]' },
  { name: 'learning', command: 'swarm-learning', description: '从交付链蒸馏经验（等价 /learning）', hint: '[chainId]' },
  { name: 'sms', command: 'swarm-sms', description: '投递链报告到企微（等价 /sms）', hint: '[chainId|blocked] [-s]' },
];

interface ClientSession {
  command?(line: string): Promise<{ ok?: boolean; value?: { matched?: boolean }; error?: { code?: string; message?: string } }>;
}

interface SessionBindingService {
  binding?(sessionId: string): { session?: ClientSession } | undefined;
}

interface TriggerSource {
  readonly trigger: '/';
  readonly name: string;
  readonly order?: number;
  candidates(session: { sessionId: string }, req: { query: string; position: 'leading' | 'inline'; signal: AbortSignal }): Promise<ReadonlyArray<{ name: string; description: string; hint?: string; value?: string }>>;
  onPick(pick: { candidate: { name: string; value?: string }; session: { sessionId: string }; span: unknown; position: string; via: string; action: string }): unknown;
  matchSpace?(session: { sessionId: string }, token: string): unknown;
  matchEnter?(session: { sessionId: string }, line: string, signal: AbortSignal, envelope: { images: number }): Promise<unknown>;
}

interface TriggerService {
  registerSource(source: TriggerSource): () => void;
}

export interface HintContext {
  get?(name: string): unknown;
  sessions?: SessionBindingService;
}

export function swarmSlashCandidates(query: string, position: 'leading' | 'inline'): Array<{ name: string; description: string; hint?: string; value?: string }> {
  if (position !== 'leading') return [];
  const needle = query.trim().toLowerCase();
  return SWARM_SLASH_HINTS
    .filter(row => !needle || row.name.toLowerCase().startsWith(needle))
    .map(row => ({ name: row.name, description: row.description, hint: row.hint }));
}

function hintForToken(token: string): SwarmSlashHint | undefined {
  const name = token.replace(/^\//, '');
  return SWARM_SLASH_HINTS.find(row =>
    row.name === name || row.name.replace(/:$/, '') === name || row.command === name);
}

function buildClaim(hint: SwarmSlashHint, session: { sessionId: string }, ctx: HintContext) {
  return {
    token: `/${hint.name} `,
    hint: hint.hint,
    submit: async (args: string) => {
      const live = (() => {
        try { return ctx.sessions?.binding?.(session.sessionId)?.session; } catch { return undefined; }
      })();
      if (!live || typeof live.command !== 'function') {
        return { kind: 'error' as const, text: `当前会话尚不可提交 /${hint.command}，请稍后重试。` };
      }
      const line = `/${hint.command}${args.trim() ? ' ' + args.trim() : ''}`;
      const commandName = line.split(' ')[0];
      try {
        const result = await live.command(line);
        if (result && result.ok === false) {
          return { kind: 'error' as const, text: `${commandName} 执行失败：${result.error?.code ?? 'unknown'} ${result.error?.message ?? ''}`.trim() };
        }
        if (result?.value && result.value.matched === false) {
          return { kind: 'error' as const, text: `宿主未提供 ${commandName} 指令，请确认 dsh-swarm 已加载。` };
        }
        return { kind: 'success' as const };
      } catch (error) {
        return { kind: 'error' as const, text: `${commandName} 执行失败：${String(error instanceof Error ? error.message : error)}` };
      }
    },
  };
}

/** Register the swarm hint source; returns a disposer (no-op when the host has no trigger service). */
export function registerSwarmSlashHints(ctx: HintContext): () => void {
  const triggers = (() => {
    try { return ctx.get?.('inputTriggers') as Partial<TriggerService> | undefined; } catch { return undefined; }
  })();
  if (!triggers || typeof triggers.registerSource !== 'function') return () => {};
  const source: TriggerSource = {
    trigger: '/',
    name: 'swarm-prefix',
    order: -1,
    async candidates(_session, req) {
      return swarmSlashCandidates(req.query, req.position);
    },
    onPick(pick) {
      const hint = hintForToken(pick.candidate.name);
      return hint ? { claim: buildClaim(hint, pick.session, ctx) } : undefined;
    },
    matchSpace(session, token) {
      const hint = hintForToken(token);
      return hint ? { claim: buildClaim(hint, session, ctx) } : undefined;
    },
    async matchEnter(session, line) {
      const token = line.trim().split(/\s/)[0] ?? '';
      const hint = hintForToken(token);
      return hint ? { claim: buildClaim(hint, session, ctx) } : undefined;
    },
  };
  try {
    const dispose = triggers.registerSource(source);
    return typeof dispose === 'function' ? dispose : () => {};
  } catch {
    return () => {};
  }
}
