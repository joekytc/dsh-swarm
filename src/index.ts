import type { Context } from '@deepseek-ai/cordis';
import { homedir } from 'node:os';
import { KanbanProvider } from './services/kanban-provider.js';
import { Config, type KanbanConfig } from './config.js';
import { registerMainSessionTools } from './tools/main-session-tools.js';
import { installRolePresets } from './roles/preset-installer.js';
import { installLlWikiSkill } from './roles/skill-installer.js';
import { registerKanbanHttp } from './routes/kanban-http.js';
import { startDispatcher } from './dispatcher/dispatcher.js';
import { installModelChainHooks } from './dispatcher/model-chain.js';
import { logToDispatcherLog } from './dispatcher/agent-runner.js';
import { ConfigProvider } from './services/config-provider.js';
import { wireImDelivery } from './services/im-delivery.js';
import type { LlmRuntimeLike } from './services/llm-catalog.js';

export const name = 'dsh-swarm';
export { Config };
// 无 inject——KanbanProvider 只用文件系统（FileEventStore），不依赖 ctx.storage 等任何服务。

/** 等待多个服务同时可用后再接线（如 tools 先于 kanban 出现时，单服务轮询会过早执行）。
 *  fail-loud 惯例：超时意味着宿主启动慢或服务缺失，该条接线将永不执行、对应功能永久瘫痪——
 *  静默清掉定时器会让用户以为任务卡死，必须响亮点名缺失服务与未接线的用途。
 *  双路告警：console.warn（宿主控制台可收）+ log 回调（落 dispatcher.log 留痕，写失败内部已吞）。
 *  超时后仅停止轮询（保持既有停止语义），不重试、不改等待时长。 */
export function wireAllAvailable(
  ctx: Context, names: string[], fn: () => void, timeoutMs = 60000,
  label = 'wiring', log?: (msg: string) => void,
): () => void {
  const ready = () => names.every((name) => Boolean(ctx.get(name)));
  if (ready()) { fn(); return () => {}; }
  const timer = setInterval(() => {
    if (ready()) { clearInterval(timer); clearTimeout(to); fn(); }
  }, 500);
  const to = setTimeout(() => {
    clearInterval(timer);
    const after = timeoutMs >= 1000 ? Math.round(timeoutMs / 1000) + 's' : timeoutMs + 'ms';
    const msg = `[dsh-swarm] wire timeout: services [${names.join(',')}] not ready after ${after} — ${label} skipped`;
    console.warn(msg);
    log?.(msg);
  }, timeoutMs);
  return () => { clearInterval(timer); clearTimeout(to); };
}

export function apply(ctx: Context, config: KanbanConfig) {
  // cordis 4：Service 构造即注册（super(ctx,'kanban') 调 ctx.reflect.provide），无需手动 provide。
  // ConfigProvider 在 apply 中创建一次（override 存放于 storageDir，$DSH_HOME 占位符在此解析），
  // 全链路（KanbanProvider/HTTP 桥/主会话工具/调度器）共享同一实例实现配置面板热生效。
  const storageDir = config.storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir());
  const configProvider = new ConfigProvider(ctx, config, storageDir);
  // KanbanProvider 持 ConfigProvider 引用，kb_url base 经 getter 热读取（配置面板改后无需重建）。
  const provider = new KanbanProvider(ctx, config, configProvider);
  // 双路安装角色裁剪 preset：目录写 $DSH_HOME/.agent-presets/（0.1.7-rc.x 宿主发现根）+
  // 运行时注册 agentPresets.register（0.2.0 宿主唯一生效路径）。注册等服务就绪后完成，
  // 由 installer 如实记录「目录写 / 运行时注册」各自清单，不假阳性。
  void installRolePresets(ctx).catch((err: unknown) => {
    console.warn('[dsh-swarm] role preset install error: ' + String(err));
  });
  installLlWikiSkill(); // 尽力而为：失败仅告警不阻断
  // IM 投递（企微，2026-09-07 评审决议）：W3 收尾/链阻塞时经 dsh-im 投群。
  // imDelivery.enabled=false（默认）时事件处理器零开销早退；dshIm 服务缺失显式降级留痕。
  const disposeImDelivery = wireImDelivery(ctx, provider.service, configProvider);
  (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', disposeImDelivery);
  const disposeModelChain = installModelChainHooks(ctx, {
    getConfig: () => configProvider.getEffective(),
    log: (line: string) => logToDispatcherLog(configProvider, line),
  });
  (ctx as unknown as { on(name: string, fn: () => void): () => boolean }).on('dispose', disposeModelChain);
  // LLM 运行时延迟取用：registerKanbanHttp 内部消费（llm-catalog 枚举），接线时 llm 服务已就绪。
  const llm = () => ctx.get('llm') as LlmRuntimeLike;
  // 可选服务接线均延迟到服务可用后：
  // - Web GUI 数据桥（GET /kanban/board + POST /kanban/action + 配置读写 + llm-catalog，仅 webServer 存在时挂载）
  //   llm 需在 webServer 就绪且 llm 就绪后取，wireAllAvailable 双服务轮询比单服务更稳。
  wireAllAvailable(ctx, ['webServer', 'llm'], () => registerKanbanHttp(ctx, provider, configProvider, llm(), config),
    60000, 'kanban HTTP bridge wiring', (m) => logToDispatcherLog(configProvider, m));
  // - 主会话工具面（spec_card_view/edit/approve + kanban 只读子集 + 前缀路由工具）
  //   收 ConfigProvider，wiki 客户端与全部配置读点经 getEffective() 调用时热读取。
  wireAllAvailable(ctx, ['tools', 'kanban'], () => registerMainSessionTools(ctx, configProvider),
    60000, 'main session tools wiring', (m) => logToDispatcherLog(configProvider, m));
  // - 调度层：事件唤醒 V + 每任务 agent runner + 看门狗（仅 agents 可用时启动）
  // startDispatcher 收 ConfigProvider（模型链/wiki 热生效）。
  wireAllAvailable(ctx, ['agents', 'kanban'], () => startDispatcher(ctx, configProvider),
    60000, 'dispatcher wiring', (m) => logToDispatcherLog(configProvider, m));
}
