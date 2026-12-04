# AGENTS.md — dsh-swarm 插件开发指南

本文件只规定本仓库的开发约定：目录职责、命令、DSH API 使用、代码风格、验证和改动边界。DSH 通用插件规范以 `dsh-plugin-dev` skill 与目标版本生成的 TypeScript API 为准。业务流程、角色门禁和任务运行规则以源码及其设计/测试为准，不在本文件另立一套。

## 目录职责

| 路径 | 用途 |
|---|---|
| `src/domain/` | 纯 TypeScript 事件、类型、状态投影、权限与领域校验；不得依赖 `@deepseek-ai/*` |
| `src/services/` | Cordis 服务适配、配置、外部系统端口 |
| `src/tools/` | 模型工具定义与结果适配 |
| `src/routes/` | Web HTTP/SSE 桥接 |
| `src/dispatcher/` | Agent 会话适配、事件消费与调度 |
| `src/roles/`、`personas/` | preset 安装与角色资产 |
| `src/wiki/` | Wiki 客户端 |
| `client/` | React 看板与展示模型 |
| `tests/` | Vitest 与 GUI 冒烟测试 |
| `lib/` | 构建生成的运行产物；以 `src/` 为源，通过 build 更新 |
| `cordis.patch.yml` | 插件组合 patch |

## 常用命令

所有命令经 `rtk` 执行。

```bash
rtk npm run typecheck
rtk npm test -- --maxWorkers=2 --minWorkers=1
rtk npm run build
rtk python tests/e2e/gui-check.py --url http://127.0.0.1:3080/
```

运行可能读写 DSH 存储的测试时，使用独立临时 DSH_HOME：

```bash
rtk proxy env DSH_HOME="$(rtk mktemp -d /private/tmp/dsh-swarm-tests.XXXXXX)" npm test -- --maxWorkers=2 --minWorkers=1
```

验证范围跟随改动：

- `src/domain/**`：typecheck、相关领域测试、build。
- `client/**`：相关 client 测试、build（含 client bundle）。
- 配置 schema：相关配置测试，并检查默认配置解析。
- 事件、会话、权限或执行边界：覆盖正向、拒绝、取消、迟到结果和实际调用入口。
- `stall-watchdog.ts`、`v-orchestrator.ts` 改动：同步覆盖编排、dispatcher 与状态投影。

修改构建源后运行 build，并检查 `src/` 与 `lib/` 产物对应。build 成功只证明构建完成，不证明现有 DSH 实例已加载该产物。

## 插件与 API 约定

- 领域逻辑从 `src/domain/` 开始；领域层不得导入 DSH、Cordis 或 Node 专用运行依赖。
- 注册工具、事件、服务和生命周期资源时使用 Cordis Context；确认卸载时能清理副作用。
- 必需服务通过 `inject` 声明；可选服务用 `ctx.get()` 并处理缺失。等待多个服务时复用 `wireAllAvailable`。
- 部署可配置值用 Schemastery Schema 与默认值；修改配置结构时同步更新 override 校验与测试。
- 工具 `execute` 返回规范 JSON 值；人类可读文字放 `output.render`。权限策略由执行边界强制，不能只写在 prompt。
- 公开方法、事件和 context key 以当前目标版本生成 API／TypeScript 类型为准；遇到 peer API 变化时更新所有消费方，不改官方源码。
- 会话事件统一经 `src/dispatcher/session-events.ts` 读取（如 `eventType`、`toolName`、`toolArgs`）；不要假设字段在事件顶层。
- 新增写范围判断时复用 `src/domain/write-markers.ts`；修改标记需覆盖直接工具、bash 与嵌套工具调用。

## 代码与测试规范

- TypeScript 使用 NodeNext，仓库相对导入带 `.js` 后缀；类型导入使用 `import type`；不使用需要运行时发射的 enum/namespace。
- 校验器返回结构化错误和可操作字段路径；未知 API 错误不得静默吞掉或伪报成功。
- 注释写稳定的技术约束、兼容边界与安全说明；不保留任务编号、临时复盘叙事或已经过时的行为说明。
- 测试断言实际状态、事件、工具结果和副作用；不以 agent 自报代替服务/执行入口证据，不删除或放宽失败断言掩盖回归。
- 改动已有失败时先运行基线并保留原始结果；不要将既有失败冒充本次回归，也不要把测试通过扩大为生产运行已验证。

## 改动边界

### Always do

- 领域层改动：typecheck、相关测试与 build 通过后再提交。
- 改配置时更新 Schema、override 解析和配置测试。
- 改执行/权限/外部副作用时验证成功、拒绝、取消和重试幂等路径。
- 提交前检查 staged 文件、敏感文件、`git diff --check` 与构建产物差异。

### Ask first

- 添加第三方依赖，或修改对外工具 schema / 公开 service API。
- 修改交付契约必需字段、manifest schema 或 `permissions.ts` 权限矩阵。
- 修改 `R20_PHASE_ORDER`、阶段建卡/跳过规则或 bundle/profile 组合。
- 修改配置 Schema、默认值、已有事件的持久格式或合入目标/流程。

### Never do

- 领域层导入 `@deepseek-ai/*`、Cordis 或 Node 运行时模块。
- 将凭据、token、`.env`、私钥或含真实凭据日志提交到 Git。
- 测试时启动第二个 DSH 实例或改变既有 GUI 验收端口。
- 覆盖、清理或重置用户已有的暂存、未暂存与未跟踪改动。
- 直接向 `main`/`master` 推送；提交和合入操作遵守用户明确指定的范围。

## 文件维护

只保留长期有效、可执行的开发约定。临时设计、业务状态解释、运行时恢复策略和事故叙述放在对应设计文档、源码或测试中，不放入本文件。
