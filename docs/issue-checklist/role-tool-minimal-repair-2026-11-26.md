# Role tool minimal repair — 2026-11-26

## Implemented

- D Git errors now identify `commit_hash`, `branch`, or `worktree_dir`, instead of nonexistent `metadata.git`. The descriptor advertises absolute worktree paths.
- W2/W3 completion derives omitted `page_path`, `kb_url`, and `publication` from the task's durable publication record. Preflight and formal completion share this restoration. Explicit caller values still undergo validation. Missing publication records cannot authorize completion.
- W3 shares W2 pending-publication recovery. Changed retry notes cannot trigger a second write while the previous request is uncertain. Recovery requires matching current source refs, a durable written receipt, and matching original-page content. Unknown original-page reads remain rejected.
- Local and remote publication tools describe the reduced completion input. D/DT evidence and role permissions remain enforced.

## Minimal W2/W3 input

First publish through the task-bound publication tool:

```json
{"content":"<publication content>"}
```

After publication succeeds:

```json
{"taskId":"<bound W task ID>","summary":"Published","metadata":{}}
```

Optional W3 `report` remains optional. Three echo fields leave the caller's obligations but remain in the persisted handoff and audit record.

## Fresh verification

Initial regression: 51/55 tests succeeded, exit 1. Three failures reproduced generic D Git paths. One reproduced a second W3 write after changed retry notes.

Eight-file regression after repairs:

```text
Test Files  8 passed (8)
Tests  299 passed (299)
```

Exit 0. Covers delivery contracts, role descriptors, publication coordinator, completion preflight, runtime identity rebinding, role tools, kanban tools, and wiki tools.

After adding the W3 unknown-write rejection case, publication-suite rerun:

```text
Test Files  1 passed (1)
Tests  32 passed (32)
```

Exit 0. Separate rerun; not 32 additional tests.

- `node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`: no output, exit 0.
- `node node_modules/typescript/bin/tsc -p tsconfig.build.json`: no output, exit 0.
- `node scripts/build-client.mjs`: `build:client -> /Users/jc/Documents/awsome-dsh-plugins/dsh-swarm/lib/client.js (489778 bytes)`, exit 0.
- `git diff --check`: no output, exit 0 before this report was added.
- Generated lib contains the receipt restoration, shared recovery and corrected Git error mapping.

## Live acceptance blocked

Read-only GET of existing 3080 `/kanban/board` returned lastSeq 2697. Its board contains neither chain `ch_2_mwwygr9j` nor task `t_4_mwwygztf`. Latest events belong to `ch_1_mwuiceks`; seq 2697 is a D creation failure. This cannot establish badge-chain status.

The Web profile package link resolves to this checkout. That proves artifact placement, not running-process loading. The 3080 process cwd is `/Users/jc/Documents/openProject/awesome-agents/agent-swarm`; cwd alone does not identify storage configuration. Historical files under `/Users/jc/storages` and `/Users/jc/.dsh/storages` cannot substitute for the target runtime's evidence.

No fresh production reproduction of `stale-attempt` was established. Existing rebinding tests reported 5/5 in the combined run; live recovery remains unverified. No current V2 D/DT/W3 incident is asserted.

## Next acceptance

1. Identify the runtime/profile/storage containing the badge chain.
2. Reload built lib there and verify the loaded artifact.
3. Resume under a fresh current attempt; inspect paired tool calls/results.
4. Finish real D → DT → W3; verify one publication write and persisted completion receipt.
5. Investigate any D creation failure from that chain's own events before changing orchestration.

## Lessons

Each fact has one owner. Services own identity and receipts; models supply judgments and new evidence. Preserve artifact, role, review, source and publication gates. Verify the actual tool boundary. Rebuild lib after source edits. Report source tests and live acceptance separately.
