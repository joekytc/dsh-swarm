#!/usr/bin/env bash
# 提示词重构验收探针（Wave 3 用，只读，不改任何源码）。
#
# 用法：bash scripts/prompt-refactor-probes.sh [--json]
# 退出码：0 全部探针达标；1 有探针未达标。
#
# 探针清单对应 docs/2026-12-12-prompt-architecture-refactor-v2.md §12 与 §18.7。
# 每条探针都打印原始命中行，不做「通过/失败」的口头结论。
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2

fail=0
section() { printf '\n===== %s =====\n' "$1"; }

# 1. provenance 机械标记必须从模型可见文本消失（改 <prov refs="N" />）
section "P1 prompt-focus.ts 的 sourceField= 零命中"
if hits=$(grep -rn 'sourceField=' src/dispatcher/prompt-focus.ts); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

# 2. 三处渲染期 JSON dump 必须消失（其余合法用途保留，故按行号前缀定位）
section "P2 contract-context.ts 不再 dump shape example JSON"
if hits=$(grep -n 'JSON.stringify(descriptor.examples' src/dispatcher/contract-context.ts); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

section "P3 contract-view.ts 不再 dump plan body JSON"
if hits=$(grep -n 'body=\${JSON.stringify' src/dispatcher/contract-view.ts); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

section "P4 contract-view.ts 不再 dump policy body JSON"
if hits=$(grep -n 'body=\${JSON.stringify(resolved.value.policy.body)}' src/dispatcher/contract-view.ts); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

# 3. 编排去抖动
section "P5 rewake-nonce 零命中（baseline 快照除外）"
if hits=$(grep -rn --exclude-dir=baseline 'rewake-nonce' src/ tests/); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

section "P6 'Worker task body headings' 零命中（baseline 快照除外）"
if hits=$(grep -rn --exclude-dir=baseline 'Worker task body headings' src/ tests/); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

# 4. C 的 policyTargets 必须真的进了 p 的可见文本
section "P7 contract-view.ts 渲染 policy targets（Lane C）"
if hits=$(grep -n 'policyTargetSummary' src/dispatcher/contract-view.ts); then
  printf '%s\n' "$hits"
else
  echo "(no match — Lane C 未落地)"; fail=1
fi

# 5. delegation fail-open 必须消失。
#    只认 validateDelegationContract 函数体内、紧跟形状判定之后的 `return [];`
#    —— 同文件其它函数（如 review evidence 校验）返回空数组是合法语义。
section "P8 validateDelegationContract 不再静默返回空数组"
if python3 - <<'PY'
import re, sys
src = open('src/domain/delivery-contract.ts', encoding='utf-8').read()
m = re.search(r'export function validateDelegationContract\b.*?\n\}\n', src, re.S)
if not m:
    print('validateDelegationContract not found'); sys.exit(2)
body = m.group(0)
# 形状判定的 fail-open 形态：条件里出现 packages/attempts/recovery/takeover 之一，且直接 return []
for line_no, line in enumerate(body.splitlines(), 1):
    if 'return [];' in line and ('packages' in line or 'attempts' in line or 'recovery' in line or 'takeover' in line):
        print(f'fail-open at function line {line_no}: {line.strip()}'); sys.exit(1)
print('(no fail-open shape guard)'); sys.exit(0)
PY
then :; else fail=1; fi

# 6. 段落四段结构
section "P9 contract-context.ts 四段标题"
grep -n "## 本轮任务\|## 规则\|## 交付\|## 依据与审计" src/dispatcher/contract-context.ts || { echo "(missing)"; fail=1; }

# 7. 死代码
section "P10 MATRIX_NAVIGATION_CUES 与 slimParentMetadata 已删"
grep -rn --exclude-dir=baseline 'MATRIX_NAVIGATION_CUES' src/ tests/ && fail=1 || echo "(MATRIX_NAVIGATION_CUES: no match)"
grep -rn 'slimParentMetadata' src/ && fail=1 || echo "(slimParentMetadata: no match)"

# 8. 门禁双轨
section "P11 prompt-budget-check 轨 1 与轨 2"
if node_modules/.bin/vite-node scripts/prompt-budget-check.mts --json >/tmp/probe-budget.json 2>/tmp/probe-budget.err; then
  echo "exit=0"
else
  echo "exit=$? (见 /tmp/probe-budget.json 与 /tmp/probe-budget.err)"; fail=1
fi
python3 - <<'PY' || fail=1
import json
try:
    d = json.load(open('/tmp/probe-budget.json'))
except Exception as exc:
    print('cannot read budget json:', exc); raise SystemExit(1)
t1 = d.get('track1')
t2 = d.get('track2')
print('track1 present:', bool(t1), '| track2 present:', bool(t2))
if not t2:
    print('track2 missing — 双轨未接线'); raise SystemExit(1)
print('track2 tier:', t2.get('tier'))
print('productionChars:', t2.get('productionChars'))
for key in ('machineShare', 'jsonChars', 'maxLine', 'resumeRatio'):
    print(f'  {key}:', t2.get(key))
PY

# 9. persona 悬空引用
section "P12 persona 悬空引用零命中"
if hits=$(grep -nE 'runnerConstraintKinds|ToolGuard|completion descriptor|Ask Me' personas/persona-*.md); then
  printf '%s\n' "$hits"; fail=1
else
  echo "(no match)"
fi

printf '\n===== 汇总 =====\n'
if [ "$fail" -eq 0 ]; then echo "全部探针达标"; else echo "存在未达标探针（见上方命中行）"; fi
exit "$fail"
