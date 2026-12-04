import type { Role, Task } from './types.js';

export type KanbanAction =
  | 'create-task' | 'create-chain' | 'claim' | 'complete' | 'block' | 'unblock'
  | 'comment' | 'view' | 'heartbeat' | 'archive'
  | 'spec-approve' | 'spec-edit' | 'spec-attach' | 'wiki-write' | 'wiki-read' | 'prefetch'
  | 'audit-confirm' // 链完成验收核对确认（仅 human）
  | 'update-title' // 链/任务标题改名（仅 human，GUI）
  | 'bind-owner-session' // 旧链主 Agent 会话显式绑定（仅 human，已认证 GUI）
  | 'delete-chain' // 整链硬删除（含角色卡；仅 human，GUI 二次确认）
  | 'create-rework-task' // 评审失败返工卡创建（仅 system）
  | 'reopen-chain' | 'waive-review' // 人工恢复/评审豁免（仅 human；角色工具面零暴露）
  | 'request-acceptance' // 链级人工验收准入（仅 system；DT 通过后由编排发起）
  | 'draft-acceptance' | 'submit-acceptance'; // 验收草稿/提交/接受（仅 human；模型不可自证）

export type Actor = Role | 'human' | 'system';

export function can(action: KanbanAction, actor: Actor, task: Task | null, opts: { isOwnTask?: boolean; boundTaskId?: string } = {}): boolean {
  // 会话绑定——角色 agent 只能操作其被 spawn 绑定的任务（boundTaskId=AgentSessionRef.task_id）；
  // 旧 own（仅查 assignee）允许"链上任意同角色任务"，属跨任务越权，已废弃。
  const bound = opts.boundTaskId !== undefined && task !== null && opts.boundTaskId === task.id;
  switch (action) {
    case 'create-task':
    case 'create-chain':
      return actor === 'v' || actor === 'human';
    case 'claim':
      return actor === 'system';
    case 'complete':
      // 仅绑定该任务的 agent 会话（boundTaskId 匹配且角色=任务 assignee）、系统收尾，
      // 或 human（GUI 强制收尾，human 为信任锚，不算越权）；跨角色 bound 拒。
      return actor === 'system' || actor === 'human' || (bound && actor === task!.assignee);
    case 'block':
      return actor === 'system' || actor === 'human' || bound;
    case 'heartbeat':
      return bound;
    case 'comment':
      return actor === 'human' || actor === 'system' || actor === 'v' || bound;
    case 'view':
      return true;
    case 'unblock':
      return actor === 'human';
    case 'archive':
      return actor === 'human' || actor === 'v';
    case 'spec-approve':
      return actor === 'human';
    case 'spec-edit':
      // 规格卡编辑仅 human（主会话前台）；P 对规格卡只读
      return actor === 'human';
    case 'spec-attach':
      // V 挂清单附件到规格卡（/openspec: 建链）；human 亦可（GUI 上传）
      return actor === 'v' || actor === 'human';
    case 'wiki-write':
      // 交付质量链：w 写 KB 正文；dt 仅写 projects/<repoSlug>/<chain>/review/ 评审命名空间（ToolGuard 层再收窄路径）
      return actor === 'w' || actor === 'dt';
    case 'wiki-read':
      // Recognized main sessions and P/W/D/DT may read KB content; PT has no wiki access.
      return actor === 'human' || actor === 'w' || actor === 'd' || actor === 'p' || actor === 'dt';
    case 'prefetch':
      return actor === 'w';
    case 'audit-confirm':
      // 仅人类在 GUI 确认产物归属；system/角色均不可
      return actor === 'human';
    case 'update-title':
      // 链/任务标题改名仅 human（GUI）；V/角色均不可（防角色伪造链/卡标题）
      return actor === 'human';
    case 'bind-owner-session':
      return actor === 'human';
    case 'delete-chain':
      // 整链硬删除仅 human（GUI 二次确认）；V/角色/system 均不可
      return actor === 'human';
    case 'create-rework-task':
      // 评审失败返工卡创建：仅系统（V 建执行卡、system 建返工卡，防角色伪造返工链）
      return actor === 'system';
    case 'reopen-chain':
    case 'waive-review':
      // 人工恢复/豁免：仅 human（人工为信任锚；角色与 system 一律拒，防角色越权恢复）
      return actor === 'human';
    case 'request-acceptance':
      // 验收准入由编排发起（system）；角色与 human 不能自行开验收闸。
      return actor === 'system';
    case 'draft-acceptance':
    case 'submit-acceptance':
      // 验收草稿/提交/接受：仅 human。模型声称"用户已通过"不是凭据。
      return actor === 'human';
  }
}
