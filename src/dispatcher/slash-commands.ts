import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import type { PrefixRoutes } from '../config.js';
import { activateMainSessionAgent, isTopLevelConversationAgent } from '../tools/main-session-activation.js';
import type { ConfigProvider } from '../services/config-provider.js';
import type { KanbanService } from '../domain/kanban-service.js';
import { parseSendRequest, resolveReportChainId, sendChainReport } from '../services/im-delivery.js';
import { sessionPresetOf } from './session-preset.js';

/**
 * Host slash-command names cannot contain `:` (dsh-commands COMMAND_NAME is
 * `[a-z][a-z0-9_-]*`), so the swarm prefix routes (`/plan:` …) are exposed
 * under colon-free command names. Each handler turns the invocation back into
 * the equivalent prefix message and steers it into the session, so the existing
 * `kanban_route` path (and its guidance) stays the single implementation.
 */
export const SWARM_COMMAND_IDS = {
  plan: 'dsh-swarm/plan:v1',
  openspec: 'dsh-swarm/openspec:v1',
  learning: 'dsh-swarm/learning:v1',
  sms: 'dsh-swarm/sms:v1',
} as const;

export type SwarmCommandKind = keyof typeof SWARM_COMMAND_IDS;

export interface SwarmSlashCommandSpec {
  readonly kind: SwarmCommandKind;
  readonly name: string;
  readonly description: string;
  readonly hint: string;
}

export const SWARM_SLASH_COMMANDS: readonly SwarmSlashCommandSpec[] = [
  { kind: 'plan', name: 'swarm-plan', description: '进入蜂群需求规划（等价 /plan:，只澄清不改代码）', hint: '<需求描述>' },
  { kind: 'openspec', name: 'swarm-openspec', description: '确认清单并创建蜂群交付链（等价 /openspec:）', hint: '[清单 ref]' },
  { kind: 'learning', name: 'swarm-learning', description: '从交付链蒸馏经验（等价 /learning）', hint: '[chainId]' },
  { kind: 'sms', name: 'swarm-sms', description: '投递链报告到企微（等价 /sms）', hint: '[chainId|blocked] [-s]' },
];

interface CommandInvocation {
  readonly commandId: string;
  readonly agent: unknown;
  readonly rawInput: string;
}

type CommandOutcome =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string };

interface CommandDefinition {
  readonly definitionId: string;
  readonly name: string;
  readonly description: string;
  readonly input: { readonly hint: string };
  readonly handler: (invocation: CommandInvocation) => CommandOutcome | Promise<CommandOutcome>;
}

interface CommandService {
  register(definition: CommandDefinition): unknown;
  find?(agent: unknown, name: string): { definitionId?: unknown } | undefined;
}

interface SteeringAgent {
  steer?(message: { role: 'user'; id: string; content: Array<{ type: 'text'; text: string }>; source: { kind: 'user' } }): void;
  followup?(message: { role: 'user'; id: string; content: Array<{ type: 'text'; text: string }>; source: { kind: 'user' } }): void;
}

/** Map a colon-free command invocation back to its configured prefix route message. */
export function swarmRouteMessage(kind: SwarmCommandKind, rawInput: string, routes: PrefixRoutes): string {
  const args = rawInput.trim();
  const prefix = kind === 'plan' ? routes.plan
    : kind === 'openspec' ? routes.openspec
      : kind === 'learning' ? routes.learning
        : routes.send;
  return args ? `${prefix} ${args}` : prefix;
}

function resolveCommands(ctx: Context): CommandService | undefined {
  try {
    const service = ctx.get('commands') as Partial<CommandService> | undefined;
    return service && typeof service.register === 'function' ? service as CommandService : undefined;
  } catch {
    return undefined;
  }
}

function steerUserMessage(agent: unknown, text: string): boolean {
  const target = agent as SteeringAgent | undefined;
  const message = { role: 'user' as const, id: randomUUID(), content: [{ type: 'text' as const, text }], source: { kind: 'user' as const } };
  if (typeof target?.steer === 'function') { target.steer(message); return true; }
  if (typeof target?.followup === 'function') { target.followup(message); return true; }
  return false;
}

export interface SwarmSlashCommandDeps {
  readonly readRoutes: () => PrefixRoutes;
  readonly configProvider?: ConfigProvider;
  readonly service?: KanbanService;
}

/** Direct /swarm-sms delivery for chain reports; free-form text still steers to the model for fact grounding. */
async function runSmsCommand(
  ctx: Context,
  deps: SwarmSlashCommandDeps,
  invocation: CommandInvocation,
  steer: (message: string) => boolean,
): Promise<CommandOutcome> {
  const agent = invocation?.agent;
  const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
  const parsed = parseSendRequest(raw);
  const service = deps.service;
  const configProvider = deps.configProvider;
  if (!service || !configProvider) {
    return steer(`/sms${raw ? ' ' + raw.trim() : ''}`)
      ? { kind: 'success', text: '已送入当前会话，由蜂群路由处理。' }
      : { kind: 'error', text: '/swarm-sms 无法投递：服务未就绪，请稍后重试。' };
  }
  const targetOpts = {
    retryDelaysMs: [] as number[], manual: true,
    targetKind: (parsed.dm ? 'user' : 'group') as 'user' | 'group',
    sessionPreset: sessionPresetOf(ctx, agent),
    agent,
  };
  const deliver = async (variant: 'completion' | 'blocked', query: string): Promise<CommandOutcome> => {
    const r = await sendChainReport(ctx, service, configProvider, targetOpts, variant, query);
    if (r.ok) {
      const noun = variant === 'blocked' ? '阻塞通知' : '完成汇报';
      const dest = parsed.dm ? '私聊' : '群聊';
      return { kind: 'success', text: `${noun}已投递${dest}（/swarm-sms）。` };
    }
    return { kind: 'error', text: r.guidance ?? `投递失败：${r.error}` };
  };
  if (parsed.variant !== 'free') {
    return deliver(parsed.variant === 'blocked' ? 'blocked' : 'completion', parsed.query);
  }
  const state = await service.snapshot();
  const resolved = resolveReportChainId(state, 'completion', parsed.query);
  if (resolved.ok || resolved.error !== 'chain-not-found') return deliver('completion', parsed.query);
  // Free-form intent needs a fact-grounded body: hand it to the model through the existing route.
  return steer(`/sms ${raw.trim()}`)
    ? { kind: 'success', text: '已送入当前会话，由蜂群路由生成正文后投递。' }
    : { kind: 'error', text: '/swarm-sms 无法把指令送入当前会话：会话未提供消息入口。' };
}

/** Register the colon-free swarm slash commands globally; returns the disposer. */
export function registerSwarmSlashCommands(ctx: Context, readRoutes: () => PrefixRoutes, deps: Omit<SwarmSlashCommandDeps, 'readRoutes'> = {}): () => void {
  const commands = resolveCommands(ctx);
  if (!commands) return () => {};
  const fullDeps: SwarmSlashCommandDeps = { readRoutes, ...deps };
  const disposers: Array<() => void> = [];
  for (const spec of SWARM_SLASH_COMMANDS) {
    const definitionId = SWARM_COMMAND_IDS[spec.kind];
    const definition: CommandDefinition = {
      definitionId,
      name: spec.name,
      description: spec.description,
      input: { hint: spec.hint },
      handler: async (invocation) => {
        const agent = invocation?.agent;
        if (!isTopLevelConversationAgent(agent)) {
          return { kind: 'error', text: `/${spec.name} 只能在顶层会话使用（角色卡与子代理会话不可激活主会话权限）。` };
        }
        activateMainSessionAgent(agent);
        const message = swarmRouteMessage(spec.kind, typeof invocation?.rawInput === 'string' ? invocation.rawInput : '', fullDeps.readRoutes());
        const steer = (text: string) => steerUserMessage(agent, text);
        if (spec.kind === 'sms') return runSmsCommand(ctx, fullDeps, invocation, steer);
        if (!steer(message)) {
          return { kind: 'error', text: `/${spec.name} 无法把指令送入当前会话：会话未提供消息入口。` };
        }
        return { kind: 'success', text: `已按 ${message.split(/\s/)[0]} 送入当前会话，由蜂群路由处理。` };
      },
    };
    try {
      const existing = (() => {
        if (typeof commands.find !== 'function') return undefined;
        try { return commands.find(undefined, spec.name); } catch { return undefined; }
      })();
      if (existing?.definitionId === definitionId) continue;
      const dispose = commands.register(definition);
      disposers.push(typeof dispose === 'function' ? dispose as () => void : () => {});
    } catch (error) {
      console.warn(`[dsh-swarm] slash command /${spec.name} registration skipped: ${String(error)}`);
    }
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try { dispose(); } catch { /* scope already released the registration */ }
    }
  };
}

/** UI hint rows shown in the `/` menu (client-side mirror of the host commands). */
export function swarmSlashHintRows(routes: PrefixRoutes): Array<{ name: string; description: string; hint: string; equivalent: string }> {
  return SWARM_SLASH_COMMANDS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    hint: spec.hint,
    equivalent: swarmRouteMessage(spec.kind, '', routes).trim(),
  }));
}
