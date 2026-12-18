#!/usr/bin/env python3
# Aggregate the paired real-provider runs of the V2 recovery change (M02).
#
# Reads two baseline runs (pre-change commit f1e4460) and two runs of the
# current tree, prints the per-run table with the delta, and writes
# .recovery-evidence/m02-paired.json.
#
# Usage: python3 scripts/m02-paired-aggregate.py

import json
from pathlib import Path

runs = [
  ("baseline-1", ".recovery-evidence/m02-baseline-evidence-1.json"),
  ("baseline-2", ".recovery-evidence/m02-baseline-evidence-2.json"),
  ("current-1", ".recovery-evidence/round17-live-evidence.json"),
  ("current-2", ".recovery-evidence/round18-live-evidence-2.json"),
]

rows = []
for label, path in runs:
    data = json.load(open(path, encoding="utf-8"))
    for record in data["rounds"]:
        rows.append({
            "run": label,
            "phase": record["phase"],
            "status": record.get("status"),
            "durationMs": record.get("durationMs"),
            "adapterRequests": record.get("adapterRequests"),
            "calls": record.get("calls"),
            "input": record.get("input"),
            "cached": record.get("cached"),
            "out": record.get("out"),
            "promptChars": record.get("promptChars"),
        })

def agg(label):
    items = [r for r in rows if r["run"].startswith(label)]
    return {
        "rounds": len(items),
        "adapterRequests": sum(r["adapterRequests"] or 0 for r in items),
        "calls": sum(r["calls"] or 0 for r in items),
        "durationMs": sum(r["durationMs"] or 0 for r in items),
        "input": sum(r["input"] or 0 for r in items),
        "out": sum(r["out"] or 0 for r in items),
        "cached": sum(r["cached"] or 0 for r in items if isinstance(r["cached"], int)),
        "statuses": sorted({r["status"] for r in items}),
    }

baseline = agg("baseline")
current = agg("current")

def ratio(key):
    b = baseline[key]
    c = current[key]
    return None if not b else round((c - b) / b, 4)

summary = {
    "model": "group/never-stuck",
    "task": "same V2 chain fixture, same environment, same acceptance conditions",
    "baseline": baseline,
    "current": current,
    "delta": {key: ratio(key) for key in ("adapterRequests", "calls", "durationMs", "input", "out")},
    "rows": rows,
}
Path(".recovery-evidence/m02-paired.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
print(json.dumps({k: summary[k] for k in ("baseline", "current", "delta")}, ensure_ascii=False, indent=1))