// src/dispatcher/context-dedup.ts
/**
 * 注入去重的遗留实现已删除（§18.7 P10）：仓库内零调用方，父链 metadata 现在
 * 由角色合同视图按字段投影，不再对整块 metadata 做通用瘦身。
 *
 * 文件路径暂时保留为空模块：`tests/fixtures/prompt-attention-baseline.json`
 * 的 productionTs 清单按冻结提交的 `git ls-tree` 校验完整性，删掉这个路径会让
 * 该清单校验失败。基线轮换（Lane B / E2）时连同文件一并删除。
 */
export {};
