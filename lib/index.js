import { homedir } from 'node:os';
import { KanbanProvider } from './services/kanban-provider.js';
import { Config } from './config.js';
import { registerMainSessionTools } from './tools/main-session-tools.js';
import { registerSwarmSlashCommands } from './dispatcher/slash-commands.js';
import { installRolePresets } from './roles/preset-installer.js';
import { installLlWikiSkill } from './roles/skill-installer.js';
import { registerKanbanHttp } from './routes/kanban-http.js';
import { installRolePresetsAfterGuards, startDispatcher, startDispatcherAfterRolePresets } from './dispatcher/assembly.js';
import { installModelChainHooks } from './dispatcher/model-chain.js';
import { logToDispatcherLog } from './dispatcher/dispatcher-log.js';
import { ConfigProvider } from './services/config-provider.js';
import { probeStartupCapabilities } from './services/capability-probe.js';
import { wireImDelivery } from './services/im-delivery.js';
import { FileContractArtifactStore } from './services/contract-artifacts.js';
import { assertTemplateInvariants } from './dispatcher/injection-template.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
export const name = 'dsh-swarm';
/** The startup capability snapshot runs after the host boot settles, never inside it. */
const STARTUP_PROBE_DELAY_MS = 30_000;
export { Config };
// tools 是必需依赖：全局角色执行护栏必须与宿主工具运行时同生命周期重接线。
export const inject = ['tools'];
/** 等待多个服务同时可用后再接线（如 tools 先于 kanban 出现时，单服务轮询会过早执行）。
 *  超时 = 宿主启动慢或服务缺失，该接线永不执行——必须响亮点名缺失服务与接线用途。
 *  双路告警：console.warn（宿主控制台）+ log 回调（落 dispatcher.log）。
 *  超时后仅停止轮询（保持既有停止语义），不重试、不改等待时长。 */
export function wireAllAvailable(ctx, names, fn, timeoutMs = 60000, label = 'wiring', log) {
    const ready = () => names.every((name) => Boolean(ctx.get(name)));
    if (ready()) {
        fn();
        return () => { };
    }
    const timer = setInterval(() => {
        if (ready()) {
            clearInterval(timer);
            clearTimeout(to);
            fn();
        }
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
export function apply(ctx, config) {
    // 注入表不变式必须在生产路径也跑一次：只在测试里跑意味着表被改坏时静默通过，
    // 症状是某角色某场景少发/多发整块规则，而日志里没有任何线索。
    // 抛错=插件加载失败，比带着坏表跑整条链便宜。
    assertTemplateInvariants();
    // cordis 4：Service 构造即注册（super(ctx,'kanban') 调 ctx.reflect.provide），无需手动 provide。
    // ConfigProvider 在 apply 中创建一次（override 存放于 storageDir，$DSH_HOME 占位符在此解析），
    // 全链路（KanbanProvider/HTTP 桥/主会话工具/调度器）共享同一实例实现配置面板热生效。
    const storageDir = config.storageDir.replace('$DSH_HOME', process.env.DSH_HOME ?? homedir());
    const contractArtifactDir = join(storageDir, 'contract-artifacts');
    mkdirSync(contractArtifactDir, { recursive: true });
    const contractArtifactStore = new FileContractArtifactStore(contractArtifactDir);
    const configProvider = new ConfigProvider(ctx, config, storageDir);
    // KanbanProvider 持 ConfigProvider 引用，kb_url base 经 getter 热读取（配置面板改后无需重建）。
    const provider = new KanbanProvider(ctx, config, configProvider, contractArtifactStore);
    installLlWikiSkill(); // 尽力而为：失败仅告警不阻断
    // IM 投递（企微，2026-09-07 评审决议）：W3 收尾/链阻塞时经 dsh-im 投群。
    // imDelivery.enabled=false（默认）时事件处理器零开销早退；dshIm 服务缺失显式降级留痕。
    const disposeImDelivery = wireImDelivery(ctx, provider.service, configProvider);
    ctx.on('dispose', disposeImDelivery);
    const disposeModelChain = installModelChainHooks(ctx, {
        getConfig: () => configProvider.getEffective(),
        log: (line) => logToDispatcherLog(configProvider, line),
    });
    ctx.on('dispose', disposeModelChain);
    // LLM 运行时延迟取用：registerKanbanHttp 内部消费（llm-catalog 枚举），接线时 llm 服务已就绪。
    const llm = () => ctx.get('llm');
    let rolePresetsInstallation;
    const roleSetupAbort = new AbortController();
    let stopRolePresetWiring = () => { };
    let stopDispatcherWiring = () => { };
    let stopHttpWiring = () => { };
    let stopMainToolsWiring = () => { };
    let stopSlashCommands = () => { };
    // 接线轮询定时器随插件 fiber 卸载停止：定时器残留会在插件已卸载后继续接线，
    // 把路由/工具注册进宿主，宿主路由表里留下无人认领的条目。
    ctx.effect(() => () => {
        stopRolePresetWiring();
        stopDispatcherWiring();
        stopHttpWiring();
        stopMainToolsWiring();
        stopSlashCommands();
    }, 'dsh-swarm: wiring timers');
    ctx.on('dispose', () => {
        roleSetupAbort.abort();
        stopRolePresetWiring();
        stopDispatcherWiring();
        stopHttpWiring();
        stopMainToolsWiring();
        stopSlashCommands();
    });
    // 可选服务接线均延迟到服务可用后：
    // - Web GUI 数据桥（GET /kanban/board + POST /kanban/action + 配置读写 + llm-catalog，仅 webServer 存在时挂载）
    //   llm 需在 webServer 就绪且 llm 就绪后取，wireAllAvailable 双服务轮询比单服务更稳。
    stopHttpWiring = wireAllAvailable(ctx, ['webServer', 'llm'], () => registerKanbanHttp(ctx, provider, configProvider, llm(), config), 60000, 'kanban HTTP bridge wiring', (m) => logToDispatcherLog(configProvider, m));
    // Global role guards must exist before trimmed role presets are published/installed.
    stopRolePresetWiring = wireAllAvailable(ctx, ['tools', 'kanban'], () => {
        if (roleSetupAbort.signal.aborted)
            return;
        try {
            function installPresets() {
                // The role preset surface is the plugin's main registration cost.
                // DSH_SWARM_SKIP_ROLE_PRESETS=1 measures the boot without it.
                return process.env['DSH_SWARM_SKIP_ROLE_PRESETS'] === '1'
                    ? Promise.resolve()
                    : installRolePresets(ctx, { signal: roleSetupAbort.signal });
            }
            rolePresetsInstallation = Promise.resolve(installRolePresetsAfterGuards(ctx, configProvider, provider.service, installPresets));
            // The startup snapshot is informational only, but it still waits for the
            // host preset registry and spawns two CLI version probes. Running it
            // inside the boot window measurably delayed the desktop UI, so it runs
            // after the boot settles instead.
            const startupProbeTimer = setTimeout(() => {
                const presetInstallation = rolePresetsInstallation;
                if (!presetInstallation)
                    return;
                void presetInstallation.then(async () => {
                    if (roleSetupAbort.signal.aborted)
                        return;
                    // The probe can be skipped for boot-cost measurements
                    // (DSH_SWARM_SKIP_STARTUP_PROBE=1).
                    if (process.env['DSH_SWARM_SKIP_STARTUP_PROBE'] === '1')
                        return;
                    try {
                        const snapshot = await probeStartupCapabilities(ctx);
                        const line = '[capabilities:startup] ' + JSON.stringify(snapshot);
                        console.info(line);
                        logToDispatcherLog(configProvider, line);
                    }
                    catch (err) {
                        const message = '[capabilities:startup] probe failed: ' + String(err);
                        console.warn(message);
                        logToDispatcherLog(configProvider, message);
                    }
                }).catch(() => { });
            }, STARTUP_PROBE_DELAY_MS);
            ctx.on('dispose', () => {
                clearTimeout(startupProbeTimer);
            });
            void rolePresetsInstallation.catch((err) => {
                const message = '[dsh-swarm] role preset install error: ' + String(err);
                console.warn(message);
                logToDispatcherLog(configProvider, message);
            });
        }
        catch (err) {
            const message = '[dsh-swarm] role preset installation blocked: required global role guards unavailable: ' + String(err);
            console.warn(message);
            logToDispatcherLog(configProvider, message);
        }
    }, 60000, 'role guard + preset wiring', (m) => logToDispatcherLog(configProvider, m));
    // - 主会话工具面（spec_card_view/edit/approve + kanban 只读子集 + 前缀路由工具）
    //   收 ConfigProvider，wiki 客户端与全部配置读点经 getEffective() 调用时热读取。
    stopMainToolsWiring = wireAllAvailable(ctx, ['tools', 'kanban'], () => registerMainSessionTools(ctx, configProvider, { contractArtifactStore }), 60000, 'main session tools wiring', (m) => logToDispatcherLog(configProvider, m));
    // - 蜂群斜杠指令：宿主 command 名不含冒号，/swarm-plan 等映射到既有 /plan: 前缀路由
    stopSlashCommands = wireAllAvailable(ctx, ['commands', 'kanban'], () => registerSwarmSlashCommands(ctx, () => configProvider.getEffective().prefixRoutes, {
        configProvider, service: provider.service,
    }), 60000, 'swarm slash commands wiring', (m) => logToDispatcherLog(configProvider, m));
    // - 调度层：事件唤醒 V + 每任务 agent runner + 看门狗（仅 agents 可用时启动）
    // startDispatcher 收 ConfigProvider（模型链/wiki 热生效）。
    stopDispatcherWiring = wireAllAvailable(ctx, ['agents', 'kanban', 'tools'], () => {
        if (roleSetupAbort.signal.aborted)
            return;
        if (!rolePresetsInstallation) {
            const message = '[dsh-swarm] dispatcher start blocked: global role guards/preset setup did not complete';
            console.warn(message);
            logToDispatcherLog(configProvider, message);
            return;
        }
        void startDispatcherAfterRolePresets(rolePresetsInstallation, () => startDispatcher(ctx, configProvider), roleSetupAbort.signal).catch((err) => {
            const message = '[dsh-swarm] dispatcher start blocked: role preset installation failed: ' + String(err);
            console.warn(message);
            logToDispatcherLog(configProvider, message);
        });
    }, 60000, 'dispatcher wiring', (m) => logToDispatcherLog(configProvider, m));
}
