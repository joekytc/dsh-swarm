/** 执行闸判据纯函数（零 IO）：把一次命令执行的客观事实（退出码/信号/超时/输出）判成
 *  `pass` / `fail` / `env` 三态。设计取向是**逆向法**——找失败信号，而非要求成功信号：
 *  无失败信号即通过（D 的语言/框架五花八门，成功信号无法枚举）。
 *  三态语义：
 *   - pass：真通过；
 *   - fail：**算 D 的账**（计入 bounces，打回重跑）；
 *   - env：环境类不可用（超时、命令根本没跑起来、执行器没返回结果）→ **不计账**，
 *     留痕告警放行，避免把宿主环境问题算到 D 头上。
 *
 *  **判据顺序（结构性事实优先，2026-10-17 复审裁决 F1）——顺序即优先级**：
 *   1. `timedOut === true` → env（超时是执行器的结构性事实）；
 *   2. `exitCode === null`：`signal` 非空 → fail（进程被杀，如 SIGSEGV/SIGKILL）；
 *      `signal` 也为 null → env（执行器没拿到结果，不是 D 的错）；
 *   3. `exitCode !== 0`：`126/127` 或输出命中「命令不可用」标记 → env（命令根本没跑起来）；
 *      否则 → fail；
 *   4. `exitCode === 0`：输出命中失败标记 → fail；否则 → pass。
 *  为什么退出码优先于输出文本：输出文本**可被被审查方影响**——D 的测试代码自己能打印
 *  `ENOENT` / `permission denied` / `MODULE_NOT_FOUND` / 网络词；若让这些词覆盖退出码，
 *  真失败（exit 1）会被判成 env → 不计账 → 打回预算永不消耗 → 可无限重交永不被 block。
 *  退出码才是结构性事实：**输出里的环境词一律不再覆盖退出码**，环境类只保留「命令没跑起来」
 *  这一种可信形态（126/127 / `command not found` / `no such file or directory`）。 */
export type RunVerdictKind = 'pass' | 'fail' | 'env';
/** 一次执行的事实（与执行器实现无关）。 */
export interface RunFacts {
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    /** stdout + stderr 合并后的输出文本（越完整越好；判据只看失败/环境标记）。 */
    output: string;
}
export interface RunVerdict {
    kind: RunVerdictKind;
    reason: string;
}
/** 失败标记（严格形态）：命中即视为"输出里有明确错误"。**只用于 `exitCode === 0` 的补充判据**
 *  （退出码非 0 时由退出码裁决），避免同一事实双重计数。
 *  形态刻意收窄，`0 failed` / `no errors` 天然不命中（`[1-9]\d*\s+failed\b` 排除 0 计数；
 *  `\b(?:FAIL|FAILED|Fatal)\b` 大小写敏感且不命中小写 `failed`/`errors`），
 *  故**不再需要"整行丢弃"的排除规则**——那种粗做法会把 `Tests  1 failed | 0 errors` 整行丢掉导致漏判。 */
export declare const RUN_FAIL_MARK_RE: RegExp;
/** 「命令不可用」标记——**收窄后只服务 `exitCode !== 0` 分支的环境判定**：命令根本没跑起来的证据。
 *  只认两类可信形态：
 *   ① `command not found`（各 shell / npx 的诊断文案）；
 *   ② **shell 自己报的** `no such file or directory`——限定为 `bash:`/`sh:`/`dash:`/`zsh:`/`ksh:`/`env:`/`exec:`
 *      开头的诊断行（`bash: ./run.sh: No such file or directory`、`zsh: no such file or directory: ./x`），
 *      即"要执行的那个东西不在"。
 *  裸的 `ENOENT: ... open /tmp/x`、`cat: /tmp/x: No such file or directory` 是**数据文件缺失**，
 *  与被审查方随时能打印的 `permission denied` / `MODULE_NOT_FOUND` / 网络词一样**不算环境证据**（F1：
 *  这些词不能翻退出码的案）。POSIX 下"命令不存在/不可执行"本就以退出码 126/127 表达
 *  （见 CMD_UNAVAILABLE_EXIT_CODES），本标记只是壳层把退出码改写后的兜底。 */
export declare const RUN_ENV_MARK_RE: RegExp;
/** 判据（顺序即优先级，见文件头）：超时 → 无退出码（信号/执行器无结果）→ 退出码非 0 → 退出码 0 的输出标记。 */
export declare function classifyRunVerdict(facts: RunFacts): RunVerdict;
