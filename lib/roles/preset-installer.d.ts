/**
 * 角色裁剪 preset 的双路安装：
 *
 * 路径一 · 目录写（0.1.7-rc.x 宿主的底线）：把包内组合复制到 `$DSH_HOME/.agent-presets/<id>/`，
 * 老宿主的 agent-presets 发现逻辑扫该目录完成装载。0.2.0 宿主不再扫描任何目录，此路不影响新宿主。
 *
 * 路径二 · 运行时注册（0.2.0 起的唯一生效路径）：0.2.0 的 dsh-agent-preset-registry 是纯运行时
 * 服务，preset 定义只经 `agentPresets.register(definition)` 进入（官方 dsh-agent-preset 插件
 * 即在 Service.init 中 yield register(config)），无任何目录发现。本插件经 ctx 取 agentPresets
 * 服务（未就绪则短轮询等待），把与目录写同一份 yml 解析出的定义注册进去，两个路径语义同源。
 *
 * 幂等：目录写覆盖同名文件；角色 preset 的重复注册仅在宿主当前声明与 canonical 内核一致、且 persona 行已挂载可用时视为就绪。
 * 无法检查或发现陈旧/不可用挂载时拒绝安装，让 dispatcher 启动门阻断；非角色 swarm preset 保留 registry 的重复注册语义。
 * 尽力而为：单 preset 目录写/注册失败仅告警不阻断插件启动，后续挂载失败由 runner 降级日志兜底。
 */
export declare const PRESET_IDS: readonly ["kanban-v", "kanban-p", "kanban-w", "kanban-d", "kanban-pt", "kanban-dt", "swarm"];
/** 包内组合目录（随包分发）。src/roles/ 与 lib/roles/ 深度一致，均经 ../../ 回到包根。 */
export declare function packagePresetsDir(): string;
/** $DSH_HOME/.agent-presets（0.1.7-rc.x 宿主用户预设根；DSH_HOME 缺省 ~/.dsh）。 */
export declare function userPresetsRoot(): string;
/** 上报已安装 preset id（用户目录与包内目录取并集，只读，不改安装语义）。 */
export declare function listInstalledPresets(opts?: {
    dstRoot?: string;
    pkgDir?: string;
}): string[];
/** 单条 preset 组合行（官方 PresetDefinition.plugins 行的结构面：cordis entry list）。 */
export interface PresetPluginRow {
    readonly id?: string;
    readonly name: string;
    readonly config?: unknown;
    readonly disabled?: unknown;
}
/** 注册给宿主 registry 的 preset 定义（官方 PresetDefinition 的结构面）。 */
export interface PresetDefinitionLike {
    readonly id: string;
    readonly name?: string;
    readonly description?: string;
    readonly order?: number;
    readonly plugins: readonly PresetPluginRow[];
}
/** Clone a preset definition and replace only its unique canonical persona prefix. */
export declare function composeRoleKernel(definition: PresetDefinitionLike, personaText: string): PresetDefinitionLike;
/** 宿主 registry 的最小结构面；重复角色只在可检查时接受。 */
export interface PresetRegistryLike {
    register(definition: PresetDefinitionLike): Promise<() => Promise<void>>;
    readDocument?(id: string): Promise<unknown>;
    compositionInventory?(): Promise<unknown>;
}
/** 安装期 ctx 的最小面（只需可选 get）。 */
export interface PresetCtxLike {
    get?(name: string): unknown;
}
/** 解析包内单个 preset 的组合与元数据为宿主 registry 定义；组合缺失返回 undefined。 */
export declare function readPresetDefinition(pkgDir: string, id: string): PresetDefinitionLike | undefined;
/** 路径二：运行时注册全部包内 preset；返回注册成功/失败 id 列表与成功项的撤销句柄（组合缺失的 id 不计）。 */
export declare function registerRolePresets(registry: PresetRegistryLike, ids: readonly string[], pkgDir?: string, signal?: AbortSignal): Promise<{
    registered: string[];
    failed: string[];
    disposers: Array<() => Promise<void>>;
}>;
/** 安装结果（如实区分两条路径，不假阳性）。 */
export interface RolePresetInstallReport {
    /** 目录写成功的 preset id（路径一）。 */
    dirWritten: string[];
    /** 运行时注册成功的 preset id（路径二；服务不可用时为空）。 */
    runtimeRegistered: string[];
    /** 运行时注册失败的 preset id。 */
    runtimeFailed: string[];
    /** 路径二实际形态：runtime=已注册；unavailable=宿主无 agentPresets 服务（仅目录写生效）。 */
    runtimeMode: 'runtime' | 'unavailable' | 'aborted';
}
/**
 * 双路安装入口。目录写同步完成并即时留痕；运行时注册等服务就绪后完成并留痕。
 * 返回前目录写已落盘；注册部分异步收敛（fire-and-forget 调用方须 catch）。
 */
export declare function installRolePresets(ctx: PresetCtxLike, opts?: {
    registerWaitMs?: number;
    signal?: AbortSignal;
}): Promise<RolePresetInstallReport>;
/** 角色 preset 挂载的容器面（dsh-agent-presets roster 的最小结构类型）。 */
export interface PresetMountLike {
    mount(ctx: unknown, id: string): Promise<unknown>;
    /** 官方重链入口（0.1.2-rc.1 起提供）：已绑定 → binding.rebind；未绑定 → bind。 */
    recompose?(ctx: unknown, id: string): Promise<unknown>;
}
/**
 * preset 挂载收敛入口（2026-09-21 事故修复）：宿主 dsh-scope 的 scope key 绑定在进程
 * 生命周期内一次性（bindScopeParent 重复调用抛 "already bound to a parent"），官方重链
 * 入口是 recompose（已绑 → binding.rebind）。同 agentKey 的二次 setup（P/W/D 卡 blocked/
 * unblock 多轮唤醒 resume 同一 session、live 复用 re-setup 补挂）此前直接二次 mount 必炸。
 * 收敛语义：mount 失败且系 already-bound → recompose 重链；其余错误（组合不可用等）原样上抛。
 */
export declare function mountOrRecompose(presets: PresetMountLike, agentCtx: unknown, presetId: string): Promise<void>;
