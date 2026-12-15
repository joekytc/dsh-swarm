/**
 * 三档分阶段测量（口径：同最终代码的层归属差分）。
 *
 * 档定义（§18.6b）：
 *   - F′ 档   = 只做去噪：B 未上移（静态规则仍在 L2 卡内）、C 领域契约增量未加
 *   - F′+C 档 = 去噪 + 领域契约：B 未上移（静态规则仍在 L2 卡内）
 *   - B 档    = 三层全落地（静态规则在 L1 system prompt，卡内只剩本卡事实）
 *
 * 本仓按约束不 commit，因此没有历史阶段提交可切出来逐档真跑；这里按「同一份
 * 最终代码的层归属差分」测量，并在报告里标注该口径，不冒充阶段实测。
 *
 *   F′ 档   = (card 层文本 + 静态层文本) 去掉 C 的语义行
 *   F′+C 档 = (card 层文本 + 静态层文本)
 *   B 档    = card 层文本（静态层已在 L1，不计入卡内）
 */
import { renderRoleContractStatic, renderCardFacts } from '../src/dispatcher/contract-context.js';
import { buildContext } from '../src/dispatcher/task-context.js';
import { staticViewFixture, type RoleContractViewFixture } from '../tests/helpers/role-contract-view-fixture.js';

const ROLES = ['v', 'p', 'pt', 'd', 'w2', 'dt', 'w3'] as const;

/** Lines the C lane added to the card layer (policy targets / verification / rejections). */
const C_MARKERS = [/最近被拒/, /^approved targets:/, /^verification requirements:/];

function withoutC(text: string): string {
  return text.split('\n').filter(line => !C_MARKERS.some(marker => marker.test(line))).join('\n');
}

async function measure(role: (typeof ROLES)[number]): Promise<{ fprime: number; fprimeC: number; b: number } | null> {
  let fixture: RoleContractViewFixture;
  try {
    fixture = staticViewFixture(role as never);
  } catch {
    return null;
  }
  try {
    const options = { task: { title: fixture.task.title, body: fixture.task.body, status: fixture.task.status } };
    const card = buildContext({ mode: 'remote' } as never, fixture.task, fixture.state, false);
    const stat = renderRoleContractStatic(fixture.role);
    const inline = card + '\n\n' + stat;
    return { fprime: withoutC(inline).length, fprimeC: inline.length, b: card.length };
  } finally {
    await fixture.dispose();
  }
}

const rows: Array<{ role: string; fprime: number; fprimeC: number; b: number }> = [];
for (const role of ROLES) {
  const value = await measure(role);
  if (value) rows.push({ role, ...value });
}
console.log(JSON.stringify(rows, null, 1));
