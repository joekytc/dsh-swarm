/**
 * 提示词预算门禁。
 *
 * 目的：把「提示词体量/结构」从口头约定变成 CI 可执行断言。
 * 现状基线（2026-12-12 实测）作为 P0 快照写入 BASELINE，之后任何改动
 * 只允许向 BUDGET 收敛，不允许回弹。
 *
 * 用法：
 *   npx vite-node scripts/prompt-budget-check.mts            # 人读表格
 *   npx vite-node scripts/prompt-budget-check.mts --json      # 机器读
 *   npx vite-node scripts/prompt-budget-check.mts --update    # 打印新基线（不写文件）
 *
 * 退出码：0 全部达标；1 有违规（CI 直接红）。
 */
import { readFileSync } from 'node:fs';
import { renderRoleContractDetailed } from '../src/dispatcher/contract-context.js';
import { promptAttentionCorpus } from '../tests/helpers/prompt-attention-corpus.js';

/** 收敛目标。P1 分层完成后逐项收紧，改这里必须同步 docs 里的收益表。 */
const BUDGET = {
  /** 单角色单轮合同正文上限（字符）。分层后 L2 目标 ≤1200。 */
  contractChars: { p: 2400, pt: 2400, d: 2400, dt: 2400, w2: 2200, w3: 2200, v: 1800 },
  /** 单行上限。超长行=模型无法逐条执行的伪规则。 */
  maxLineChars: 200,
  /** 续跑相对首轮的体量比上限。现状 0.75~0.80，目标 ≤0.40。 */
  resumeRatio: 0.45,
  /** provenance 机械标记占比上限。现状 26%~36%。 */
  provenanceShare: 0.10,
  /** 每角色 `- ` 指令条数上限。Instruction Stacking 在 20 条附近塌陷。 */
  bulletCount: 22,
  /** 负向词条数上限；超出必须成对给出替代动作。 */
  negativeCount: 6,
  /** persona（进 system prompt 缓存层）字符上限。 */
  personaChars: 700,
} as const;

const NEGATIVE = ['禁止', '不得', '不要', '不能', '严禁', '切勿', '不许', '避免'];
const POSITIVE = ['必须', '应当', '应该', '请', '务必', '改为', '而是'];

type Role = keyof typeof BUDGET.contractChars;
const ROLES: Role[] = ['v', 'p', 'pt', 'd', 'dt', 'w2', 'w3'];

const ANCHOR = { repoDir: '/r', worktreeDir: '/w', branch: 'b', baseSha: 's' };
const TASK = { title: 'T', body: 'B', status: 'running' };

interface Row {
  role: string;
  scenario: string;
  chars: number;
  charsBudget: number;
  lines: number;
  maxLine: number;
  bullets: number;
  negative: number;
  positive: number;
  provShare: number;
  resumeRatio: number | null;
  violations: string[];
}

function countProv(text: string): number {
  return text
    .split('\n')
    .filter(line => line.includes('sourceField=') || line.includes('sourceRefs:'))
    .reduce((sum, line) => sum + line.length + 1, 0);
}

function countWords(text: string, words: readonly string[]): number {
  return words.reduce((sum, word) => sum + (text.split(word).length - 1), 0);
}

function checkRole(role: Role): Row[] {
  const cells = promptAttentionCorpus.filter(cell => cell.role === role);
  const violations: string[] = [];
  const out: Row[] = [];

  const initialCell = cells.find(cell => cell.scenario === 'initial');
  const initialText = initialCell
    ? renderRoleContractDetailed(initialCell.view, {
        task: TASK,
        dAnchor: role === 'd' ? ANCHOR : undefined,
      }).text
    : '';

  for (const cell of cells) {
    const rendered = renderRoleContractDetailed(cell.view, {
      task: TASK,
      dAnchor: role === 'd' ? ANCHOR : undefined,
    }).text;
    const lines = rendered.split('\n');
    const v: string[] = [];

    if (rendered.length > BUDGET.contractChars[role]) {
      v.push(`chars ${rendered.length}>${BUDGET.contractChars[role]}`);
    }
    const maxLine = Math.max(0, ...lines.map(line => line.length));
    if (maxLine > BUDGET.maxLineChars) v.push(`maxLine ${maxLine}>${BUDGET.maxLineChars}`);

    const bullets = lines.filter(line => line.startsWith('- ')).length;
    if (bullets > BUDGET.bulletCount) v.push(`bullets ${bullets}>${BUDGET.bulletCount}`);

    const negative = countWords(rendered, NEGATIVE);
    const positive = countWords(rendered, POSITIVE);
    if (negative > BUDGET.negativeCount) v.push(`negative ${negative}>${BUDGET.negativeCount}`);
    if (negative > 0 && positive === 0) v.push('negative-without-alternative');

    const provShare = rendered.length > 0 ? countProv(rendered) / rendered.length : 0;
    if (provShare > BUDGET.provenanceShare) {
      v.push(`provenance ${(provShare * 100).toFixed(0)}%>${BUDGET.provenanceShare * 100}%`);
    }

    let resumeRatio: number | null = null;
    if (cell.scenario === 'initial' && initialText.length > 0) {
      // 生产路径是「同一 view + resume:true」（agent-runner 续跑时传 resume），
      // 不是语料里另造的 resume cell —— 后者多带 335 字符的续跑专用 task entry，
      // 用它算比值会把真实增量低估一半。
      const resumed = renderRoleContractDetailed(cell.view, {
        task: TASK,
        resume: true,
        dAnchor: role === 'd' ? ANCHOR : undefined,
      }).text;
      resumeRatio = resumed.length / initialText.length;
      if (resumeRatio > BUDGET.resumeRatio) {
        v.push(`resumeRatio ${resumeRatio.toFixed(2)}>${BUDGET.resumeRatio}`);
      }
    }

    out.push({
      role,
      scenario: cell.scenario,
      chars: rendered.length,
      charsBudget: BUDGET.contractChars[role],
      lines: lines.length,
      maxLine,
      bullets,
      negative,
      positive,
      provShare,
      resumeRatio,
      violations: v,
    });
    violations.push(...v.map(item => `${cell.scenario}: ${item}`));
  }

  // persona 是唯一进 system prompt 缓存层的部分，体量必须单独受控。
  // 注意：语料里没有 personaChars 字段，必须直接读 assets 才能反映真实注入量。
  const personaFile = `personas/persona-${role === 'w2' || role === 'w3' ? 'w' : role}.md`;
  let persona = 0;
  try {
    persona = readFileSync(personaFile, 'utf8').length;
  } catch {
    violations.push(`persona file missing: ${personaFile}`);
  }
  if (persona > BUDGET.personaChars) violations.push(`persona ${persona}>${BUDGET.personaChars}`);
  // persona 违规必须挂到一行上，否则收集阶段会丢掉（只 push 到局部数组不算数）。
  if (violations.length > 0 && out.length > 0) {
    out[0] = { ...out[0], violations: [...out[0].violations, ...violations.filter(v => v.startsWith('persona'))] };
  }

  return out;
}

const rows: Row[] = [];
const allViolations: string[] = [];
for (const role of ROLES) {
  const roleRows = checkRole(role);
  rows.push(...roleRows);
  for (const row of roleRows) {
    for (const item of row.violations) allViolations.push(`${role}/${item}`);
  }
}

if (process.argv.includes('--json')) {
  process.stdout.write(
    JSON.stringify({ budget: BUDGET, rows, violations: allViolations }, null, 2) + '\n',
  );
} else {  const table = rows.map(row => ({
    role: row.role,
    scenario: row.scenario,
    chars: `${row.chars}/${row.charsBudget}`,
    lines: row.lines,
    maxLine: row.maxLine,
    bullets: row.bullets,
    neg: row.negative,
    pos: row.positive,
    prov: `${(row.provShare * 100).toFixed(0)}%`,
    resume: row.resumeRatio === null ? '-' : row.resumeRatio.toFixed(2),
    ok: row.violations.length === 0 ? '✓' : `✘ ${row.violations.join('; ')}`,
  }));
  console.table(table);
  if (allViolations.length > 0) {
    console.error(`\n提示词预算违规 ${allViolations.length} 项：`);
    for (const item of allViolations) console.error('  - ' + item);
    process.exitCode = 1;
  } else {
    console.log('\n提示词预算全部达标。');
  }
}

// --json 也要有非零退出码：CI 拿 JSON 存基线时同样需要失败信号。
if (allViolations.length > 0) process.exitCode = 1;
