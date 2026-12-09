/**
 * 心跳（liveness）指引的单一来源。legacy 与 v2 两条装配路径共用同一份文案，
 * 避免两条路径各写一套说明而静默分叉。
 *
 * 本模块必须是**叶子模块**：不得 import 任何会引入 node 内建模块的依赖。
 * 原因：`src/dispatcher/phase-model.ts` 会被浏览器端 `client/workflow-model.ts` 引用，
 * 而 phase-model 又 import `legacy-role-instructions.ts`。若本模块被放进
 * `contract-context.ts`（它 import `domain/role-contract.ts` → `domain/delivery-contract.ts`
 * → `node:path`），浏览器 bundle 就会因无法解析 `node:path` 而构建失败
 * （2026-10-29 实测：tests/client/client-bundle.test.ts 报
 * `Could not resolve "node:path"`）。把文案放在独立叶子模块，浏览器图只多一个纯文本模块，
 * 不引入任何运行时依赖。
 *
 * 文案只写语义，不写具体次数上限：上限属于运行时配置与守卫实现，
 * 写进提示词会造出第二套权威，并随配置漂移。
 * 长任务期间应发心跳保活；心跳是幂等保活动作，不会被当成失败重试；
 * 不要用反复发心跳来重试失败操作。
 */
export const HEARTBEAT_GUIDANCE = [
  '### 长任务心跳',
  '- 长任务（长时间命令、大批量文件处理、跨多轮工具调用）期间应主动发心跳保活，否则看门狗可能按 stale 超时回收本卡。',
  '- 心跳是幂等的保活动作：它只表示"我还在干活"，不会被当成失败重试，也不会消耗重试预算。',
  '- 不要用反复发心跳来重试失败操作；失败的真实原因与下一步仍按下方错误路由处理。',
].join('\n');

/**
 * 心跳指引仅对注册了心跳工具、且可能长时间执行的角色注入。
 * legacy 路径的 KB 角色叫 `w`，v2 路径叫 `w2`/`w3`（同一角色的两套命名）。
 */
export function heartbeatGuidanceSection(role: string): string[] {
  return ['p', 'w', 'w2', 'w3', 'd', 'pt', 'dt'].includes(role) ? [HEARTBEAT_GUIDANCE] : [];
}
