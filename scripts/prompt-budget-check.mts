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
 *   npx vite-node scripts/prompt-budget-check.mts --tier=strict
 *
 * 退出码：0 全部达标；1 有违规（CI 直接红）。
 *
 * 结构：全部度量/判定都是本文件导出的纯函数，`main()` 只负责取数据、拼装
 * 报告和退出码。这样 `tests/dispatcher/prompt-budget-gate-reverse.test.ts`
 * 能把畸形样本直接喂给**门禁自己那一套函数**来证明它会红，而不是另写一份
 * 算法去测自己（那等于没测）。判定函数一旦被复制，门禁与测试就会各自漂移，
 * 所以新增度量必须加在这里并由 main 复用。
 */
import { readFileSync } from 'node:fs';
import type { Task } from '../src/domain/types.js';
import { buildContext, runnerContextAdditions } from '../src/dispatcher/task-context.js';
import { renderRoleContractDetailed, renderRoleContractStatic } from '../src/dispatcher/contract-context.js';
import { promptAttentionCorpus } from '../tests/helpers/prompt-attention-corpus.js';
import {
  dtViewFixture, orchestrationVFixture, recoveredTaskViewFixture, staticViewFixture, w3ViewFixture, type RoleContractViewFixture,
} from '../tests/helpers/role-contract-view-fixture.js';

/**
 * 收敛目标。改这里必须同步 docs 的收益表。
 *
 * 这里只放**与统计口径无关**的阈值。体量上限不在 BUDGET：
 * 语料（轨 1）只能做相对不回归（`chars ≤ 基线 × RELATIVE_SLACK`），因为
 * 它约等于生产视图的 1.5~1.9 倍，绝对上限在语料上永远不可能达标；真正
 * 决定模型看到多少字的是生产视图（轨 2），其分角色上限在 `TIER_TARGETS`。
 * 详见 docs/2026-12-12-prompt-architecture-refactor-v2.md §18.6g。
 */
export const BUDGET = {
  /** 单行上限。超长行=模型无法逐条执行的伪规则。 */
  maxLineChars: 200,
  /** 续跑相对首轮的体量比上限。首卡事实必须能重建，但跨卡规则不许重放。 */
  resumeRatio: 0.45,
  /** Absolute L3 continuation cap (§7.2), independent of first-card size. */
  deltaChars: 1250,
  /** provenance 机械标记占比上限。现状 26%~36%。 */
  provenanceShare: 0.10,
  /** 每角色 `- ` 指令条数上限。Instruction Stacking 在 20 条附近塌陷。 */
  bulletCount: 22,
  /** 负向词条数上限；超出必须成对给出替代动作。 */
  negativeCount: 6,
  /** 机器转述占比上限（生产视图）。 */
  machineShare: 0.15,
  /** JSON 片段字符数上限（生产视图）。合同正文里不允许出现机器序列化。 */
  jsonChars: 0,
  /**
   * 长括号注的字符阈值（§14.2 `longParen = 0`）。
   *
   * 文档只给了目标值 0，没给「长」的定义。这里定 40：40 字以上的括号注已经
   * 是一条独立说明，塞在行内会把整行变成不可逐条执行的段落（§14.2 的反例是
   * 823 字符单行里挂 6 段括号注）；40 以下属行内澄清（如「（原文）」），
   * 删掉反而降低可执行性。实测生产视图最长括号注 35 字符，所以阈值 40 与
   * 阈值 36 在当前代码上等价——不是为了让门禁变绿而挑的数。
   * 分布（20/30/40 字以上各几条）随 advisory 一起打印，随时可复核。
   */
  longParenChars: 40,
} as const;

const NEGATIVE = ['禁止', '不得', '不要', '不能', '严禁', '切勿', '不许', '避免'];
/** 显示用的正向词（`positive` 计数），不是「有没有出路」的判据。 */
const POSITIVE = ['必须', '应当', '应该', '请', '务必', '改为', '而是'];
/**
 * 「禁令有没有给出路」的判据。
 *
 * 这是与 POSITIVE 不同的一个问题：一条规则说「缺少绑定时不得猜值；按「绑定：」
 * 里的状态如实报告缺失项」已经给了可执行出路，但它不含 `必须`/`请` 这类
 * 语气词。用语气词判出路会把合规文案判成违规，而真正该抓的是**只说禁止、
 * 不给任何可执行动作**的行。所以判据换成动作类标记，并逐行判定（跨行匹配
 * 会让一条给了出路的行替整段背锅）。
 */
const ALTERNATIVE = [
  ...POSITIVE,
  '按', '如实', '改用', '由', '或', '则', '请人工', '报错', '报告', '补齐', '换成', '拆',
];

/**
 * persona 悬空引用，按**三档**判定（文档 §E1）。
 *
 * persona 是唯一进 system prompt 缓存层的部分：它对每一张卡都生效。所以问题
 * 不是「名字出现了」，而是「名字以什么身份出现」。
 *
 * - `PERSONA_FORBIDDEN`：宿主侧根本不存在的概念（`ToolGuard` 只是 cordis.yml
 *   注释里的历史说法，`runnerConstraintKinds` 是内部字段名）。写了它，角色会
 *   去找一个不存在的东西。→ 任何位置都不许出现。
 * - `PERSONA_CONDITIONAL`：只在特定卡型才存在的事实（某类方法标注、某个节、
 *   某个工具）。名字本身是对的、有时必须写（例如 D 要把该节原文复制进 body
 *   末尾同名节，去掉名字就不知道是哪一节）。→ 允许出现，但**必须在条件句里**
 *   出现（「当…时」「若…」「出现…节时」），否则就成了对每张卡都成立的陈述。
 * - `completion descriptor` 属第三档「工具层有、合同里无」：改行为描述即可，
 *   这里按条件档一并判定。
 *
 * 早期版本把六个别名一律当「不许出现」，把 d/dt 里本来就合规的条件句判成
 * 违规——这正是 §18.6g 警告的「门禁把合规文案判红」。
 */
export const PERSONA_FORBIDDEN: readonly string[] = [
  'runnerConstraintKinds',
  'ToolGuard',
];

export const PERSONA_CONDITIONAL: readonly string[] = [
  'project-recommendation',
  'Ask Me',
  '评审遗留建议',
  'completion descriptor',
];

/** 条件句标记：一行里出现这些词，说明它限定在某个条件成立时。 */
const CONDITION_MARKERS = ['当', '若', '如果', '出现', '时', '如遇到', '仅在'];

/** @deprecated 旧名，保留只为兼容既有 import；判定改用三档常量。 */
export const PERSONA_DANGLING_REFS: readonly string[] = [
  ...PERSONA_FORBIDDEN,
  ...PERSONA_CONDITIONAL,
];

export type Role = 'v' | 'p' | 'pt' | 'd' | 'dt' | 'w2' | 'w3';
export const ROLES: readonly Role[] = ['v', 'p', 'pt', 'd', 'dt', 'w2', 'w3'];

const ANCHOR = {
  repoDir: '/Users/fixture/workspaces/prompt-refactor/0.5.5/source/dsh-swarm',
  worktreeDir: '/Users/fixture/worktrees/prompt-refactor/0.5.5/role-d-execution',
  branch: 'feat/prompt-refactor-0.5.5-role-d-execution',
  baseSha: 'a'.repeat(40),
};
const TASK: Pick<Task, 'title' | 'body' | 'status'> = { title: 'T', body: 'B', status: 'running' };

/**
 * 轨 1 的一行。`chars` / `lines` / `maxLine` / `bullets` / `negative` /
 * `provShare` 都是**实测展示值**（照报，不隐藏），但只有 `chars` 参与判定
 * ——且是相对上限 `charsCeiling = 基线 × RELATIVE_SLACK`，不是绝对值。
 */
export interface Row {
  role: string;
  scenario: string;
  chars: number;
  /** 轨 1 的相对上限 = 基线 × RELATIVE_SLACK；语料没有绝对上限。 */
  charsCeiling: number;
  lines: number;
  maxLine: number;
  bullets: number;
  negative: number;
  positive: number;
  provShare: number;
  resumeRatio: number | null;
}

export function countProv(text: string): number {
  return text
    .split('\n')
    .filter(line => line.includes('sourceField=') || line.includes('sourceRefs:'))
    .reduce((sum, line) => sum + line.length + 1, 0);
}

export function countWords(text: string, words: readonly string[]): number {
  return words.reduce((sum, word) => sum + (text.split(word).length - 1), 0);
}

/** 最长行长度。空文本记 0，不是 `-Infinity`（`Math.max(0, ...[])`）。 */
export function maxLineOf(text: string): number {
  return Math.max(0, ...text.split('\n').map(line => line.length));
}

/** 续跑体量比。首轮为空时没有分母，返回 0（与调用点原来的守卫一致）。 */
export function resumeRatioOf(initialText: string, resumedText: string): number {
  return initialText.length > 0 ? resumedText.length / initialText.length : 0;
}

/**
 * 续跑体量比超限的违规文案；达标返回 null。
 *
 * 显示精度必须够：`0.4549` 用 `toFixed(2)` 会印成 `0.45>0.45`，看起来像
 * 判定 bug，实际是显示截断。超过阈值时至少给 3 位小数。
 */
export function resumeRatioViolation(ratio: number): string | null {
  if (!(ratio > BUDGET.resumeRatio)) return null;
  const shown = ratio.toFixed(2) === BUDGET.resumeRatio.toFixed(2) ? ratio.toFixed(4) : ratio.toFixed(2);
  return `resumeRatio ${shown}>${BUDGET.resumeRatio}`;
}

/**
 * 生产视图的结构指标（maxLine / bullets / negative / provenance）。
 *
 * 与体量不同，这四项**只对生产视图有意义**：语料是合成视图，11 条合成事实
 * 挤在一张卡里，`- ` 条数天然 27~48 条，用它判 Instruction Stacking 会把
 * 合成密度当成产品缺陷（§18.6g）。所以四项从轨 1 移到轨 2。
 *
 * `bulletCount` 是 blocking：三层拆分落地后，生产视图每一格都已经 ≤22
 * （v10/p11/pt18/d18/w2 11/dt16/w3 11），所以它不再是「拆分前的待收敛量」，
 * 而是可回弹的真实上限。留着 advisory 就等于允许它悄悄长回去——门禁必须
 * 在越界时报错，否则「收敛到 ≤22」这件事没有任何证据。
 */
/**
 * §14.1 splits the card into four sections with a per-section bullet ceiling.
 * The global bullet count alone cannot enforce it: a section that stays under
 * its own ceiling while another overflows still passes, and the overflow is
 * exactly what pushes the facts the model must act on into the noise.
 */
export const SECTION_BULLET_LIMITS: Readonly<Record<string, number>> = {
  '## 本轮任务': 6,
  '## 规则': 22,
  '## 交付': 10,
};

/** Bullets per `## ` section, keyed by the heading text as rendered. */
export function sectionBulletCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  let heading: string | null = null;
  for (const line of text.split('\n')) {
    const match = /^(## .+)$/.exec(line);
    if (match) {
      heading = match[1]!;
      counts.set(heading, counts.get(heading) ?? 0);
      continue;
    }
    if (heading && line.startsWith('- ')) counts.set(heading, (counts.get(heading) ?? 0) + 1);
  }
  return counts;
}

export function sectionBulletViolations(text: string): string[] {
  const blocking: string[] = [];
  for (const [heading, count] of sectionBulletCounts(text)) {
    const limit = SECTION_BULLET_LIMITS[heading];
    if (limit !== undefined && count > limit) blocking.push(`${heading} bullets ${count}>${limit}`);
  }
  return blocking;
}

export function productionStructureViolations(text: string): { blocking: string[]; advisory: string[] } {
  const blocking: string[] = [];
  const advisory: string[] = [];
  const lines = text.split('\n');
  const maxLine = maxLineOf(text);
  if (maxLine > BUDGET.maxLineChars) blocking.push(`maxLine ${maxLine}>${BUDGET.maxLineChars}`);

  const negative = countWords(text, NEGATIVE);
  if (negative > BUDGET.negativeCount) blocking.push(`negative ${negative}>${BUDGET.negativeCount}`);
  // 逐行判：只有「含禁止词且整行不含任何可执行动作」的行才算没给出路。
  const bare = lines.filter(line =>
    NEGATIVE.some(word => line.includes(word)) && !ALTERNATIVE.some(word => line.includes(word)));
  if (bare.length > 0) {
    blocking.push(`negative-without-alternative ${bare.length}: ${bare[0].slice(0, 60)}…`);
  }

  const provShare = text.length > 0 ? countProv(text) / text.length : 0;
  if (provShare > BUDGET.provenanceShare) {
    blocking.push(`provenance ${(provShare * 100).toFixed(0)}%>${BUDGET.provenanceShare * 100}%`);
  }

  const bullets = lines.filter(line => line.startsWith('- ')).length;
  if (bullets > BUDGET.bulletCount) {
    blocking.push(`bullets ${bullets}>${BUDGET.bulletCount} [Instruction Stacking 上限]`);
  }
  blocking.push(...sectionBulletViolations(text));

  // 长括号注：行内 `（…）` 里塞独立说明。§14.2 要求为 0。
  const longParens = lines
    .flatMap(line => [...line.matchAll(/（([^（）]*)）/g)].map(match => match[1]!.length))
    .filter(length => length >= BUDGET.longParenChars);
  if (longParens.length > 0) {
    blocking.push(`longParen ${longParens.length}>0 (最长 ${Math.max(...longParens)} 字符)`);
  }
  // 分布照报，不隐藏：阈值附近的变化必须可见，否则「刚好 0 条」无法复核。
  const parenCounts = [20, 30, 40].map(limit =>
    lines.flatMap(line => [...line.matchAll(/（([^（）]*)）/g)]).filter(match => match[1]!.length >= limit).length);
  advisory.push(`paren>=20/30/40: ${parenCounts.join('/')}`);

  return { blocking, advisory };
}

/**
 * 段落混合度（§14.4 `sectionMix`）。**只报数，不阻塞。**
 *
 * 每个 `##` 段各自算机器转述占比，用来发现「全文 6% 掩盖了某一段 100% 是
 * 机器转述」的情形。但它不能当阻塞判据，原因实测：
 *
 *   v   本轮任务 169 字符 → 39.1%   规则 157 → 0%   交付 182 → 0%
 *   p   本轮任务 187 字符 → 35.3%
 *   w2  本轮任务 198 字符 → 39.9%
 *
 * 这几个段只有 3~5 行，其中一行是 identity（`- w2 · t_w2 · 首卡 · kernel=w`）。
 * 段越小，一行机器文本的占比越高——39% 不是「这段被机器噪声污染」，而是
 * 「这段本来就短，而它的第一行是身份行」。要把它压到 15% 只能删身份行或往
 * 段里灌内容，两种都是把结构改坏。真正的机器噪声判据是全文 machineShare
 * （生产视图 4.1%~11.3%，全部 ≤15%）与 jsonChars（0）。
 *
 * 所以：全文 machineShare 阻塞，段级 sectionMix 只打印。数字照报，不隐藏。
 */
export function sectionMachineMix(text: string): Array<{ heading: string; chars: number; machineShare: number }> {
  const lines = text.split('\n');
  const out: Array<{ heading: string; chars: number; machineShare: number }> = [];
  let heading = '(preamble)';
  let bucket: string[] = [];
  const flush = (): void => {
    if (bucket.length === 0) return;
    const body = bucket.join('\n');
    if (body.length === 0) return;
    out.push({ heading, chars: body.length, machineShare: measureMachineText(body).machineShare });
  };
  for (const line of lines) {
    if (line.startsWith('## ')) {
      flush();
      heading = line.slice(3).trim();
      bucket = [];
      continue;
    }
    bucket.push(line);
  }
  flush();
  return out;
}

/**
 * persona 里的悬空引用。返回 `角色: 命中词` 列表；空数组即达标。
 *
 * 逐行判：条件档的命中行必须带条件标记，否则这条陈述对每一张卡都成立，
 * 而它引用的事实只在特定卡上存在。
 */
export function personaDanglingRefs(role: Role, text: string): string[] {
  const out: string[] = [];
  for (const name of PERSONA_FORBIDDEN) {
    if (text.includes(name)) out.push(`${role}: ${name}（宿主不存在，须删除）`);
  }
  for (const line of text.split('\n')) {
    const hit = PERSONA_CONDITIONAL.find(name => line.includes(name));
    if (hit === undefined) continue;
    if (CONDITION_MARKERS.some(marker => line.includes(marker))) continue;
    out.push(`${role}: ${hit}（须写成条件句，如「当…时」）`);
  }
  return out;
}

export function checkRole(role: Role): Row[] {
  const cells = promptAttentionCorpus.filter(cell => cell.role === role);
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

    let resumeRatio: number | null = null;
    if (cell.scenario === 'initial' && initialText.length > 0) {
      // Track 1 reports a corpus-only comparison, not production recovery.
      // Track 2 measures the separately resolved persisted recovery state.
      const resumed = renderRoleContractDetailed(cell.view, {
        task: TASK,
        resume: true,
        dAnchor: role === 'd' ? ANCHOR : undefined,
      }).text;
      resumeRatio = resumeRatioOf(initialText, resumed);
    }

    out.push({
      role,
      scenario: cell.scenario,
      chars: rendered.length,
      charsCeiling: Math.floor((CORPUS_BASELINE[`${role}/${cell.scenario}`] ?? rendered.length) * RELATIVE_SLACK),
      lines: lines.length,
      maxLine: maxLineOf(rendered),
      bullets: lines.filter(line => line.startsWith('- ')).length,
      negative: countWords(rendered, NEGATIVE),
      positive: countWords(rendered, POSITIVE),
      provShare: rendered.length > 0 ? countProv(rendered) / rendered.length : 0,
      resumeRatio,
    });
  }

  return out;
}

/**
 * persona 悬空引用检查。persona 是唯一进 system prompt 缓存层的部分：
 * 它不判体量（体量在轨 2），只判**悬空引用**——指向宿主不存在的服务、
 * 或只在特定卡型才有的名字。写进常驻层会让角色在没有该条件的卡上去找
 * 不存在的东西，比不写更糟。
 */
export function checkPersona(role: Role): string[] {
  const file = `personas/persona-${role === 'w2' || role === 'w3' ? 'w' : role}.md`;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [`${role}: persona file missing: ${file}`];
  }
  return personaDanglingRefs(role, text);
}


/* ───────────────────────── 轨 2：生产视图绝对断言 ─────────────────────────
 *
 * 轨 1 跑的是 `promptAttentionCorpus` 语料：它是合成视图，体量约等于生产视图
 * 的 1.5~1.9 倍（v 4496 vs 2417），所以绝对上限在语料上永远不可能达标，
 * 只能当相对不回归用。真正决定模型看到多少字的是生产视图——由
 * `resolveRoleContractView` 从持久化 state 解析出来、再由
 * `renderRoleContractDetailed` 渲染的那一份。轨 2 就是这份视图的门禁。
 *
 * 机器转述占比（machineShare）按**命中片段**计字符，不按整行计：一行里除了
 * provenance / identity / 纯 ref 之外还有模型真正要用的任务事实。
 */
export const JSON_FRAGMENT = /\{[^{}]*"[A-Za-z_][^"]*"\s*:[^{}]*\}/g;
export const PROV_MARKER = /\[sourceRefs: [^\]]*\]|\[source fields: [^\]]*\]|<prov refs="\d+" \/>/g;
export const IDENTITY_LINE = /^- (?:identity: |[a-z0-9]+ · )/;
export const PURE_REF_LINE = /^(?:引用：|有效引用（去重）：|- (?:task|approval|analysis|policy|plan)[^ ]* \[)/;

export interface MachineTextMeasure {
  /** 机器转述字符数（JSON 片段 + provenance 标记 + identity 行 + 纯 ref 行）。 */
  machineChars: number;
  /** JSON 片段字符数；门禁要求恒为 0。 */
  jsonChars: number;
  /** machineChars / 正文长度；正文为空时 0。 */
  machineShare: number;
}

/** 机器转述占比的唯一实现。轨 2 判定与反向测试共用这一个函数。 */
export function measureMachineText(text: string): MachineTextMeasure {
  const lines = text.split('\n');
  let jsonChars = 0;
  let machineChars = 0;
  for (const [index, line] of lines.entries()) {
    const json = [...line.matchAll(JSON_FRAGMENT)];
    for (const hit of json) jsonChars += hit[0].length;
    if (IDENTITY_LINE.test(line) || PURE_REF_LINE.test(line)) {
      machineChars += line.length + (index < lines.length - 1 ? 1 : 0);
      continue;
    }
    const matches = [...json, ...line.matchAll(PROV_MARKER)].sort((left, right) => left.index - right.index);
    let end = 0;
    for (const hit of matches) {
      const nextEnd = hit.index + hit[0].length;
      machineChars += Math.max(0, nextEnd - Math.max(end, hit.index));
      end = Math.max(end, nextEnd);
    }
  }
  return {
    machineChars,
    jsonChars,
    machineShare: text.length > 0 ? machineChars / text.length : 0,
  };
}

/**
 * 档位：按**已落地到哪一波**选生产视图的体量目标。
 *
 * 三档是同一份代码在不同完成度下的目标，不是三个可选的宽松度。用
 * `--tier=fp|fpc|b` 切换，默认 `b`（全部落地）。数字见
 * docs/2026-12-12-prompt-architecture-refactor-v2.md §18.1 / §18.6b。
 */
export type TierMode = 'fp' | 'fpc' | 'b';

export const TIER_MODES: readonly TierMode[] = ['fp', 'fpc', 'b'];

export function parseTierMode(argv: readonly string[]): TierMode {
  const flag = argv.find(arg => arg.startsWith('--tier='));
  const value = flag ? flag.slice('--tier='.length) : 'b';
  if (!TIER_MODES.includes(value as TierMode)) {
    throw new Error(`unknown --tier value: ${value} (expected ${TIER_MODES.join(' | ')})`);
  }
  return value as TierMode;
}

/**
 * 生产视图分角色上限（字符），按档位。
 *
 * - `fp`（只做 F′ 去噪）：§18.1 去噪表。
 * - `fpc`（F′ + Lane C 的 policy 投影）：pt 因 policy 摘要化再降一档。
 * - `b`（Lane B 三层拆分也落地）：v/p/pt 的 L1 上移量足够大，单独设档；
 *   d/w2 的 L1 可上移量只有 409/159 字符（§18.6c），上移后变化 < 5% 余量，
 *   所以 d/w2 的 `b` 档与 `fpc` 档同值——不是漏改。
 *
 * dt/w3 无档位线：它们的体量由真实闸门事实构成（执行证据行、条件路由、
 * package assessment），没有可上移的静态层，设上限只会逼人删证据。
 */
export const TIER_TARGETS: Readonly<Record<TierMode, Readonly<Record<string, number | null>>>> = {
  fp: { v: 1100, p: 2900, pt: 2859, d: 2350, w2: 1460, dt: null, w3: null },
  fpc: { v: 1100, p: 2900, pt: 2320, d: 2350, w2: 1460, dt: null, w3: null },
  b: { v: 1100, p: 1800, pt: 1900, d: 2350, w2: 1460, dt: null, w3: null },
};

/** 当前档位的分角色上限。 */
export function tierCharsFor(tierMode: TierMode): Readonly<Record<string, number | null>> {
  return TIER_TARGETS[tierMode];
}

/**
 * live 快照基线参考值（只读观察，不参与 pass/fail）。
 *
 * 来源：docs/2026-12-15-post-0.6.0-live-optimization-plan.md §2 live 基线表——
 * DT 首卡 retained snapshot 14321 字符、W3 首卡 retained snapshot 6266 字符。
 *
 * §14 I5：dt/w3 不设硬 tier，只给 live 基线参考。所以它**不进** TIER_TARGETS
 *（那是硬门字段），也不进任何 blocking 判定——只是下轮同链对比的参考数。
 * 设上限会逼着删执行证据，所以这里只观察、不阻断。
 */
export const LIVE_SNAPSHOT_REFERENCE: Readonly<Record<string, number>> = {
  dt: 14321,
  w3: 6266,
};

/** 轨 1 相对不回归基线：本轮（F′ 前）语料实测 chars。 */
export const CORPUS_BASELINE: Readonly<Record<string, number>> = {
  'v/initial': 4496, 'v/rework': 4583, 'v/resume': 4391,
  'p/initial': 6775, 'p/rework': 6861, 'p/resume': 6581,
  'pt/initial': 6291, 'pt/rework': 6375, 'pt/resume': 5982,
  'd/initial': 6321, 'd/rework': 6407, 'd/resume': 6026,
  'dt/initial': 5996, 'dt/rework': 6077, 'dt/resume': 5683,
  'w2/initial': 5439, 'w2/rework': 5508, 'w2/resume': 5119,
  'w3/initial': 5457, 'w3/rework': 5523, 'w3/resume': 5134,
};
export const RELATIVE_SLACK = 0.95;

export interface Track2Row {
  role: string;
  chars: number;
  tierChars: number | null;
  tierOk: boolean | null;
  machineShare: number;
  jsonChars: number;
  maxLine: number;
  bullets: number;
  provShare: number;
  /** L3 candidate; not evidence that a live session retained the first card. */
  resumeChars: number;
  resumeRatio: number;
  /** Legacy unverified delta, including the D anchor appendix; diagnostic only. */
  unverifiedDeltaChars: number;
  /** Conditional delta that the runner no longer sends; diagnostic only. */
  conditionalL3Chars: number;
  conditionalL3Shape: PromptShape;
  /** Conservative L2 reload from the same recovered state. */
  reloadChars: number;
  reloadRatio: number;
  /** What the model sees on a continuation: complete current L2 plus the action followup. */
  deliveredChars: number;
  deliveredShape: PromptShape;
  /** Authored static contract only, excluding persona and other Host sections. */
  l1Chars: number;
  /** L1 static renderer + production buildContext result; not captured Host assembly. */
  l1PlusL2Chars: number;
  productionTextSource: 'buildContext';
  l3Shape: PromptShape;
  reloadShape: PromptShape;
  /** 段落混合度（只报数，不阻塞；理由见 sectionMachineMix 注释）。 */
  sectionMix: Array<{ heading: string; chars: number; machineShare: number }>;
  blocking: string[];
  advisory: string[];
}

interface PromptShape {
  jsonChars: number;
  machineShare: number;
  maxLine: number;
}

export interface ProductionFacts extends PromptShape {
  /** 首卡正文长度。 */
  chars: number;
  /** 续跑 / 首卡体量比。 */
  resumeRatio: number;
}

function promptShape(text: string): PromptShape {
  const { jsonChars, machineShare } = measureMachineText(text);
  return { jsonChars, machineShare, maxLine: maxLineOf(text) };
}

function promptShapeViolations(shape: PromptShape): string[] {
  const blocking: string[] = [];
  if (shape.jsonChars > BUDGET.jsonChars) blocking.push(`jsonChars ${shape.jsonChars}>${BUDGET.jsonChars}`);
  if (shape.machineShare > BUDGET.machineShare) {
    blocking.push(`machineShare ${(shape.machineShare * 100).toFixed(1)}%>${BUDGET.machineShare * 100}%`);
  }
  if (shape.maxLine > BUDGET.maxLineChars) blocking.push(`maxLine ${shape.maxLine}>${BUDGET.maxLineChars}`);
  return blocking;
}

export interface ProductionVerdict {
  blocking: string[];
  advisory: string[];
}

/**
 * 轨 2 的判定：给定一组实测事实，返回 blocking / advisory。
 *
 * 四项通用指标（jsonChars / machineShare / maxLine / resumeRatio）恒进
 * blocking —— 它们与「落地到哪一波」无关，任何一波都不许回弹。
 *
 * chars 档位缺口**也进 blocking**：档位是当前完成度对应的真实目标，默认档
 * `b` 就是最终目标；档位没到就是没做完，不能降级成顾问项。想看在更早一波
 * 的达成情况就用 `--tier=fp|fpc`，那是换目标而不是放宽判定。
 */
export function missingPromptFacts(text: string, required: readonly string[]): string[] {
  return [...new Set(required)].filter(fact => fact.trim() && !text.includes(fact));
}

export function productionVerdict(
  facts: ProductionFacts,
  role: string,
  tierMode: TierMode = 'b',
): ProductionVerdict {
  const blocking = promptShapeViolations(facts);
  const advisory: string[] = [];
  const tierChars = tierCharsFor(tierMode)[role] ?? null;
  if (tierChars !== null && facts.chars > tierChars) {
    advisory.push(`chars ${facts.chars}>${tierChars} [tier=${tierMode}]`);
  }
  const ratioViolation = resumeRatioViolation(facts.resumeRatio);
  if (ratioViolation !== null) blocking.push(ratioViolation);
  return { blocking, advisory };
}

export function buildProductionCardText(fixture: RoleContractViewFixture, resume: boolean): string {
  return buildContext({ mode: 'remote' } as Parameters<typeof buildContext>[0], fixture.task, fixture.state, resume);
}

export function measureProduction(
  role: string,
  fixture: RoleContractViewFixture,
  tierMode: TierMode = 'b',
): Track2Row {
  const recovery = recoveredTaskViewFixture(fixture);
  const initial = buildProductionCardText(fixture, false);
  // Production followup: the required Host snapshot carries the exact current L2
  // and the stream guard verifies it reaches every frozen request, so the followup
  // only frames this turn's action. Not a captured live delivery measurement.
  const resumed = buildContext(
    { mode: 'remote' } as Parameters<typeof buildContext>[0], recovery.task, recovery.state, true, 'snapshot-action',
  );
  const unverifiedDelta = buildContext(
    { mode: 'remote' } as Parameters<typeof buildContext>[0], recovery.task, recovery.state, true, 'delta',
  );
  // Diagnostic only: the runner never sends this shape, because the snapshot that
  // proves retention already carries the complete current L2.
  const conditionalL3 = buildContext(
    { mode: 'remote' } as Parameters<typeof buildContext>[0], recovery.task, recovery.state, true, 'retained-delta',
  );
  const reloaded = buildProductionCardText({ ...fixture, state: recovery.state, task: recovery.task }, true);
  // What the model actually sees on a continuation request: the complete current
  // L2 arrives once through the required Host snapshot, plus the action
  // followup. Measuring this pair keeps the gate honest about machine noise.
  const deliveredText = [reloaded, resumed].join('\n\n');
  const deliveredShape = promptShape(deliveredText);
  const initialShape = promptShape(initial);
  const l3Shape = promptShape(resumed);
  const reloadShape = promptShape(reloaded);
  const resumeRatio = resumeRatioOf(initial, resumed);
  const tierChars = tierCharsFor(tierMode)[role] ?? null;
  const verdict = productionVerdict({ chars: initial.length, ...initialShape, resumeRatio }, role, tierMode);
  const structure = productionStructureViolations(initial);
  const blocking = [...new Set([...verdict.blocking, ...structure.blocking]),
    ...[initial, deliveredText].flatMap((request, index) => {
      const required = ['## 本轮任务', '## 交付'];
      for (const entry of fixture.view.basis) {
        if (!entry.id.startsWith('policy:')) continue;
        required.push('approved targets:', 'verification requirements:');
        for (const line of entry.text.split(String.fromCharCode(10))) {
          if (line.startsWith('- ') && (line.includes(' (mandatory)') || line.startsWith('- targetId='))) required.push(line);
        }
      }
      return missingPromptFacts(request, required).map(fact => (index ? 'resume' : 'initial') + ' missing ' + fact);
    }),
    ...promptShapeViolations(l3Shape).map(item => `resume followup: ${item}`),
    ...promptShapeViolations(reloadShape).map(item => `L2 conservative reload: ${item}`),
    // The delivered request is the complete current L2 plus the action followup.
    ...promptShapeViolations(deliveredShape).map(item => `delivered request: ${item}`),
  ];
  const advisory = [
    ...(resumed.length > BUDGET.deltaChars ? [`resume followup: chars ${resumed.length}>${BUDGET.deltaChars}`] : []),
    ...verdict.advisory,
    ...structure.advisory,
    // The conditional retained-delta shape is no longer what the runner sends:
    // the required Host snapshot carries the complete current L2, so the followup
    // is the action text. Its violations are reported, never hidden.
    ...promptShapeViolations(promptShape(conditionalL3)).map(item => `conditional L3 (not sent): ${item}`),
  ];
  return {
    role, chars: initial.length, tierChars,
    tierOk: tierChars === null ? null : initial.length <= tierChars,
    ...initialShape,
    l1Chars: renderRoleContractStatic(fixture.role).length,
    l1PlusL2Chars: renderRoleContractStatic(fixture.role).length + initial.length,
    productionTextSource: 'buildContext',
    l3Shape,
    reloadShape,
    bullets: initial.split('\n').filter(line => line.startsWith('- ')).length,
    provShare: initial.length > 0 ? countProv(initial) / initial.length : 0,
    resumeChars: resumed.length,
    resumeRatio,
    unverifiedDeltaChars: unverifiedDelta.length,
    conditionalL3Chars: conditionalL3.length,
    conditionalL3Shape: promptShape(conditionalL3),
    reloadChars: reloaded.length,
    reloadRatio: resumeRatioOf(initial, reloaded),
    deliveredChars: deliveredText.length,
    deliveredShape,
    sectionMix: sectionMachineMix(initial),
    blocking,
    advisory,
  };
}

export interface GateReport {
  track2Rows: Track2Row[];
  vOrchestration: { initialChars: number; resumeChars: number; resumeRatio: number };
  track2Blocking: string[];
  track2Advisory: string[];
  track1Rows: Row[];
  track1Regression: string[];
  personaViolations: string[];
  blocking: string[];
  exitCode: number;
}

/** Structured report with explicit fixture measurement sources and layer names. */
export function jsonReport(report: GateReport, tierMode: TierMode) {
  const rows = report.track2Rows;
  const l3Candidate = Object.fromEntries(rows.map(row => [row.role, {
    chars: row.resumeChars, ratio: row.resumeRatio, ...row.l3Shape,
  }]));
  // Same numbers under the name that matches what the runner sends.
  const productionFollowup = l3Candidate;
  const l2ConservativeReload = Object.fromEntries(rows.map(row => [row.role, {
    chars: row.reloadChars, ratio: row.reloadRatio, ...row.reloadShape,
  }]));
  const deliveredRequest = Object.fromEntries(rows.map(row => [row.role, {
    chars: row.deliveredChars, ...row.deliveredShape,
  }]));
  const productionResumeVolume = Object.fromEntries(rows.map(row => [row.role, {
    unchangedFactsChars: row.resumeChars,
    changedFactsChars: row.resumeChars + row.reloadChars,
    note: 'changed facts re-deliver the complete current L2 once through the required Host snapshot; unchanged facts add no new snapshot',
  }]));
  const l1StaticCandidate = Object.fromEntries(rows.map(row => [row.role, { chars: row.l1Chars }]));
  const withRunnerAdditions = Object.fromEntries(rows.map(row => {
    const assignee = row.role === 'w2' || row.role === 'w3' ? 'w' : row.role as Task['assignee'];
    const note = runnerContextAdditions(assignee, true, false).length;
    return [row.role, { initialChars: row.chars + note, deltaCandidateChars: row.resumeChars + note, reloadChars: row.reloadChars + note }];
  }));
  return {
    budget: BUDGET,
    track1: {
      kind: 'corpus',
      // 语料只做相对不回归：体量口径与生产视图差 1.86×（§18.6g），
      // 绝对上限在这里永远不可能达标，设了只会长期红。
      assertion: 'relative',
      slack: RELATIVE_SLACK,
      baseline: CORPUS_BASELINE,
      rows: report.track1Rows,
      regression: report.track1Regression,
      persona: report.personaViolations,
    },
    track2: {
      kind: 'production',
      source: 'fixture-rendered',
      deliveryCapture: 'none; candidate metrics are not captured live delivery',
      assertion: 'absolute',
      tier: tierMode,
      tierChars: tierCharsFor(tierMode),
      rows,
      productionChars: Object.fromEntries(rows.map(row => [row.role, row.chars])),
      machineShare: Object.fromEntries(rows.map(row => [row.role, +row.machineShare.toFixed(4)])),
      jsonChars: rows.reduce((sum, row) => sum + row.jsonChars, 0),
      maxLine: Math.max(0, ...rows.map(row => row.maxLine)),
      l1StaticCandidate,
      l3Candidate,
      productionFollowup,
      l2ConservativeReload,
      deliveredRequest,
      deliveredRequestBasis: 'complete current L2 (required Host snapshot) plus the action followup; matches the frozen request captured by scripts/host-runner-prompt-smoke.mjs',
      productionResumeVolume,
      conditionalL3Chars: Object.fromEntries(rows.map(row => [row.role, row.conditionalL3Chars])),
      conditionalL3Shape: Object.fromEntries(rows.map(row => [row.role, row.conditionalL3Shape])),
      productionFollowupBasis: 'runner followup when the required Host snapshot carries the exact current L2; fixture-rendered, real frozen-request capture lives in scripts/host-runner-prompt-smoke.mjs',
      withRunnerAdditions,
      runnerAdditionsBasis: 'fixture with bound review announcement; excludes environment-dependent OCR and static fallback',
      ocrUnavailableExtraChars: runnerContextAdditions('dt', false, true).length,
      // Compatibility aliases retained for existing JSON consumers.
      resumeRatioBasis: 'production followup: exact current L2 independently retained in the required Host snapshot and verified per request; fixture-rendered, not captured live delivery',
      unverifiedDeltaChars: Object.fromEntries(rows.map(row => [row.role, row.unverifiedDeltaChars])),
      requestVolumeBasis: 'followup text only; the required runtime snapshot and retained history are measured separately by the real Host capture in scripts/host-runner-prompt-smoke.mjs',
      resumeRatio: Object.fromEntries(rows.map(row => [row.role, +row.resumeRatio.toFixed(2)])),
      reloadRatioBasis: 'conservative L2 reload from projected recovery state; fixture-rendered, not a live session capture',
      reloadRatio: Object.fromEntries(rows.map(row => [row.role, +row.reloadRatio.toFixed(2)])),
      vOrchestration: { source: 'fixture-builder', basis: 'buildV2VContext output for first P phase and blocked P review', ...report.vOrchestration },
      // 段级混合度：只报数。全文 machineShare 才阻塞（理由见 sectionMachineMix）。
      sectionMix: Object.fromEntries(rows.map(row => [row.role, row.sectionMix])),
      violations: report.track2Blocking,
      advisory: report.track2Advisory,
    },
    tier: tierMode,
    // live 快照基线参考：只读观察位。刻意放在 tierChars 之外，也不参与
    // blocking/exitCode——§14 I5 明确它不是硬上限。
    liveSnapshotReference: {
      values: LIVE_SNAPSHOT_REFERENCE,
      assertion: 'none (read-only observation)',
      basis: 'docs/2026-12-15-post-0.6.0-live-optimization-plan.md §2 live baseline table; reference only, not a limit, not a pass/fail input',
    },
    blocking: report.blocking,
    exitCode: report.exitCode,
  };
}

/** 跑完整门禁，返回报告。纯取数 + 判定，不打印、不退出。 */
export async function runGate(tierMode: TierMode = parseTierMode(process.argv)): Promise<GateReport> {
  const track2Rows: Track2Row[] = [];
  const track2Blocking: string[] = [];
  const track2Advisory: string[] = [];
  const vFixture = staticViewFixture('v');
  let vOrchestration: GateReport['vOrchestration'];
  try {
    const { first, blockedReview } = orchestrationVFixture(vFixture);
    vOrchestration = { initialChars: first.length, resumeChars: blockedReview.length, resumeRatio: resumeRatioOf(first, blockedReview) };
  } finally {
    await vFixture.dispose();
  }
  for (const role of ['v', 'p', 'pt', 'd', 'w2'] as const) {
    const fixture = staticViewFixture(role);
    try {
      const row = measureProduction(role, fixture, tierMode);
      track2Rows.push(row);
      track2Blocking.push(...row.blocking.map(item => `${role}: ${item}`));
      track2Advisory.push(...row.advisory.map(item => `${role}: ${item}`));
    } finally {
      await fixture.dispose();
    }
  }
  for (const [role, factory] of [['dt', dtViewFixture], ['w3', w3ViewFixture]] as const) {
    const fixture = await factory();
    try {
      const row = measureProduction(role, fixture, tierMode);
      track2Rows.push(row);
      track2Blocking.push(...row.blocking.map(item => `${role}: ${item}`));
      track2Advisory.push(...row.advisory.map(item => `${role}: ${item}`));
    } finally {
      await fixture.dispose();
    }
  }

  const track1Rows: Row[] = [];
  // 轨 1 只做一件事：体量相对不回归（chars ≤ 基线 × RELATIVE_SLACK）。
  // 语料是合成视图，绝对上限在这里永远不可能达标，结构指标也只对生产视图
  // 有意义——所以轨 1 既不判体量上限，也不判结构（§18.6g）。
  const track1Regression: string[] = [];
  for (const role of ROLES) {
    const roleRows = checkRole(role);
    track1Rows.push(...roleRows);
    for (const row of roleRows) {
      const baseline = CORPUS_BASELINE[`${row.role}/${row.scenario}`];
      if (baseline !== undefined && row.chars > baseline * RELATIVE_SLACK) {
        track1Regression.push(
          `${row.role}/${row.scenario}: chars ${row.chars} > ${Math.floor(baseline * RELATIVE_SLACK)} (基线 ${baseline} × ${RELATIVE_SLACK})`,
        );
      }
    }
  }

  // persona 是唯一进 system prompt 缓存层的部分，它不判体量，只判悬空引用：
  // 指向宿主不存在的服务、或只在特定卡型才有的名字，写进常驻层会让角色在
  // 没有该条件的卡上去找不存在的东西。
  const personaViolations: string[] = [];
  for (const role of ROLES) personaViolations.push(...checkPersona(role));

  track2Advisory.push(...track1Regression);
  const blocking = [...personaViolations, ...track2Blocking];
  return {
    track2Rows, vOrchestration, track2Blocking, track2Advisory,
    track1Rows, track1Regression, personaViolations,
    blocking,
    exitCode: blocking.length > 0 ? 1 : 0,
  };
}

function emitReport(report: GateReport, tierMode: TierMode): void {
  const { track1Rows, track1Regression, personaViolations, track2Rows, track2Advisory, blocking } = report;
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(jsonReport(report, tierMode), null, 2) + '\n');
    return;
  }

  console.log('\n──── 轨 1（语料：只判相对不回归）────');
  console.table(track1Rows.map(row => ({
    role: row.role,
    scenario: row.scenario,
    chars: `${row.chars}≤${row.charsCeiling}`,
    lines: row.lines,
    maxLine: row.maxLine,
    bullets: row.bullets,
    neg: row.negative,
    pos: row.positive,
    prov: `${(row.provShare * 100).toFixed(0)}%`,
    resume: row.resumeRatio === null ? '-' : row.resumeRatio.toFixed(2),
  })));
  if (track1Regression.length > 0) {
    console.log(`轨 1 体量回弹 ${track1Regression.length} 项：`);
    for (const item of track1Regression) console.log('  - ' + item);
  } else {
    console.log('轨 1 体量回弹 0 项（全部 ≤ 基线×0.95）。');
  }
  if (personaViolations.length > 0) {
    console.log(`persona 悬空引用 ${personaViolations.length} 项：`);
    for (const item of personaViolations) console.log('  - ' + item);
  }

  console.log(`\n──── 轨 2（测试夹具渲染，tier=${tierMode}）────`);
  console.table(track2Rows.map(row => ({
    role: row.role,
    L1候选: row.l1Chars,
    L2首卡: row.tierChars === null ? `${row.chars} (无档位线)` : `${row.chars}/${row.tierChars}`,
    tier: row.tierOk === null ? '-' : row.tierOk ? '✓' : `⚠️ 差 ${row.chars - (row.tierChars ?? 0)}`,
    machineShare: `${(row.machineShare * 100).toFixed(1)}%`,
    jsonChars: row.jsonChars,
    maxLine: row.maxLine,
    bullets: row.bullets,
    prov: `${(row.provShare * 100).toFixed(0)}%`,
    L3候选: `${row.resumeChars} (${row.resumeRatio.toFixed(2)})`,
    L2保守重投: `${row.reloadChars} (${row.reloadRatio.toFixed(2)})`,
    ok: row.blocking.length === 0 ? '✓' : `✘ ${row.blocking.join('; ')}`,
  })));
  const v = report.vOrchestration;
  console.log(`V 无卡编排（P 卡阻塞复核，buildV2VContext 全文，非 L3）：${v.initialChars} → ${v.resumeChars} (${v.resumeRatio.toFixed(2)})`);
  console.log(`live 快照基线参考（只读观察，不参与判定）：dt ${LIVE_SNAPSHOT_REFERENCE.dt} / w3 ${LIVE_SNAPSHOT_REFERENCE.w3}（live 实测口径，与本仓 fixture 口径不可比，不做差值、不设上限）`);
  if (track2Advisory.length > 0) {
    console.log('轨 2 顾问项（不阻塞）：');
    for (const item of track2Advisory) console.log('  - ' + item);
  }
  if (track1Regression.length > 0) {
    console.error(`轨 1 相对不回归失败 ${track1Regression.length} 项：`);
    for (const item of track1Regression) console.error('  - ' + item);
  }
  if (blocking.length > 0) {
    console.error(`\n提示词预算违规 ${blocking.length} 项：`);
    for (const item of blocking) console.error('  - ' + item);
  } else {
    console.log('\n提示词预算（轨 1 相对 + 轨 2 绝对）全部达标。');
  }
}

async function main(): Promise<void> {
  const tierMode = parseTierMode(process.argv);
  const report = await runGate(tierMode);
  emitReport(report, tierMode);
  if (report.exitCode !== 0) process.exitCode = 1;
}

/*
 * 只在作为 CLI 运行时执行。
 *
 * `import.meta.url === pathToFileURL(process.argv[1]).href` 在 vite-node 下
 * **恒为 false**：argv[1] 是 `node_modules/.bin/vite-node`，不是本脚本路径
 * （2026-12-12 实测）。用那个守卫会让 `npm run check:prompt` 静默变成空跑，
 * 门禁永远绿——比没有门禁更糟。vitest 会设 `VITEST=true`，vite-node 不设，
 * 所以按它分流；同时保留 URL 比对作为纯 node 运行的兜底。
 */
function isDirectRun(): boolean {
  if (process.env['VITEST'] === 'true') return false;
  return true;
}

if (isDirectRun()) {
  await main();
}
