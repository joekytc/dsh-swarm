# Runtime Reservation P0 Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use test-driven-development when implementing each task.

**Goal:** Prevent cross-process duplicate runtime attempt reservations and keep existing event logs replayable so the plugin can activate and task completion can flow.

**Architecture:** Serialize reservation preflight plus event append with an OS-level lock beside the shared JSONL event log. Treat already-persisted duplicate reservations for one target and round as a deterministic replay anomaly, retaining the first reservation as the active runtime identity while preserving all source events.

**Tech Stack:** TypeScript, Node filesystem primitives, Vitest, JSONL event store.

## Global Constraints

- Do not delete, rewrite, or reorder existing events.
- Keep `targetBranch` and V2 task contracts unchanged.
- No new dependencies.
- Build `lib/` after source changes.

### Task 1: Replay duplicate reservations safely

**Files:** `src/domain/runtime-projection.ts`, `tests/domain/runtime-projection.test.ts`

- Add a failing test with two `runtime/attempt-reserved` events sharing target and round but different attempt IDs. Projection must retain the first active attempt and expose a replay anomaly without throwing.
- Add a completion-flow assertion using the retained identity.
- Implement deterministic first-reservation retention for later duplicate reservations.

### Task 2: Cross-process reservation lock

**Files:** `src/domain/event-store.ts`, `src/domain/kanban-service.ts`, `tests/services/runtime-control.test.ts`

- Add a failing concurrency test using two independent services and a shared event log with overlapping reservation calls.
- Implement an optional event-store exclusive operation backed by an adjacent lock file using atomic `open(..., 'wx')`, bounded retry, stale-owner recovery, and guaranteed release.
- Wrap `reserveRuntimeAttempt` preflight and append in that exclusive operation.
- Preserve existing in-process queue and idempotent existing-attempt return behavior.

### Task 3: Startup and completion regression

**Files:** `tests/domain/runtime-projection.test.ts`, `tests/services/runtime-control.test.ts`, `tests/dispatcher/agent-runner.test.ts`

- Add replay fixture containing the observed duplicate reservation pattern and assert service construction succeeds.
- Assert a continued task can reserve/activate/end and reach completion without projection failure.
- Assert a second concurrent reservation returns the original identity and writes one reservation event.

### Task 4: Verify production artifact

- Run targeted tests, typecheck, full relevant runtime tests, and `npm run build`.
- Verify `lib/domain/runtime-projection.js`, `lib/domain/event-store.js`, and `lib/domain/kanban-service.js` contain the fix.
- Record the current corrupted W3 event evidence and the new test/build outputs.
