---
name: dsh-swarm-history-session-link-repair
description: Trace and safely repair missing historical dsh-swarm chain-to-main-Agent SessionId links. Use when an old demand-chain header cannot open its originating conversation, its ownerSessionId is session_main, or an agent is asked to backfill legacy chain session links. Never infer a mapping from titles, workspaces, timestamps, task sessions, or V orchestration sessions.
---

# Repair historical dsh-swarm session links

Repair a legacy chain's owner link only when there is trustworthy evidence identifying the exact top-level main-Agent SessionId. A successful binding changes navigation metadata only; it must not change chain or task lifecycle state.

## Establish the source of truth

1. Read the repository's `AGENTS.md`, current `src/domain/types.ts`, `src/domain/projection.ts`, `src/domain/kanban-service.ts`, and `src/routes/kanban-http.ts`. Check the worktree and index before changing files. Preserve existing edits and use the deployed plugin's supported API.
2. Read the current board snapshot through the existing authenticated 3080 profile. Record only chain IDs, current owners, titles needed for exact optimistic validation, statuses before binding, and event metadata relevant to the link.
3. For each legacy chain whose owner is `session_main`, inspect its persisted chain events for an explicit real owner SessionId. The board snapshot includes events; `chain/created` commonly contains only the alias. Do not treat absence of an owner field as permission to guess.
4. Read Host `session/list` metadata only when it can establish a direct relation. Distinguish ordinary main sessions from role sessions. `kbn-t_<taskId>` identifies a task session; `kbn-v-<chainId>` identifies V orchestration. Neither is the originating main-Agent chat. A matching workspace, cwd, timestamp, session title, or chain-ID-shaped V session is not proof of the owner link.
5. Use a parent-session relation only when the Host metadata directly links the chain's own persisted task session to one unambiguous top-level session and the relation is corroborated by the chain's creation/dispatch records. `parentSessionId: null` provides no link.
6. If the Host session-content search service is disabled, report the exact failure and stop content-search attempts. Do not bypass the disabled search index by bulk-reading unrelated session transcripts. A user-provided exact chain-to-SessionId pair is valid evidence for that chain only.

## Evidence threshold

Bind only when one of these proves both the exact `chainId` and the exact top-level main `SessionId`:

- a durable creation or association record explicitly carries both identities;
- a trustworthy Host parent/dispatch record unambiguously traces the chain's own execution back to one root main session; or
- the user explicitly supplies the exact pair for that chain.

If evidence is only a title resemblance, shared cwd/workspace, nearby creation time, `kbn-t_…`, `kbn-v-…`, or a `session_main` alias, leave the chain unchanged and report it as unresolved. Never map to the currently open session merely because it is available.

## Bind one proven legacy chain

Use only the supported authenticated route in the already running 3080 instance. Never write directly to the event file or start another DSH writer.

Before the write, verify all of the following from the current board snapshot and Host roster:

- the exact chain still exists and its title is the expected title;
- `ownerSessionId` is still exactly `session_main`;
- the chain is legacy/non-V2 and the target ID is a real top-level Host session, not `kbn-t_…`, `kbn-v-…`, or a subagent;
- the evidence record identifies this same chain and target session;
- the user authorized this specific binding or supplied the pair.

Post the one-time action using the existing browser's authenticated same-origin request:

```js
await fetch('/kanban/action', {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    type: 'bind-owner-session',
    chainId,
    expectedTitle,
    expectedOwnerSessionId: 'session_main',
    sessionId,
  }),
});
```

The route must use `connection.admit(req)` and bind the authenticated browser peer. Do not bypass admission or invoke the service using a fabricated actor. The service validates the exact title and old owner, rejects V2 chains, persists `chain/owner-session-bound`, and treats a repeat of the same binding idempotently. Do not overwrite a different real owner.

## Verify and report

After a successful response:

1. Fetch `/kanban/board` again and verify the chain's `ownerSessionId` equals the target ID.
2. Verify chain and task statuses are unchanged from the pre-write snapshot.
3. Verify the durable `chain/owner-session-bound` event is present and replay produces the same owner.
4. If user-facing navigation is part of the request, click only that chain's title 「会话」 control and confirm the active Host session ID and 对话 tab. Do not run or advance the chain.
5. Record the evidence source, before/after owner and status, HTTP result, and navigation result without copying unrelated session content. List unresolved chains separately with the reason no safe mapping was available.

## New chains

New `/openspec:` chain creation must persist `planningSessionPrincipal(exec)`, the authenticated top-level main-Agent SessionId. Keep the internal `planningBySession` routing key separate; never persist the sentinel `session_main` as the chain owner. Verify the creation-path test and the built client/server artifacts before reporting the behavior as available in a runtime profile.

## Recovery after an interrupted attempt

If a binding request partially runs or a browser action has an unexpected side effect, stop and inspect the actual response and current state. Restore only the exact reversible side effect caused by that action, verify the restored state, and record both the incident and correction. Never retry a different target based on the same stale page snapshot.