# Archived channel retarget — plan, 2026-11-29

## User scenario

A newcomer installs Cairn, creates a project, and the project gets its own Coordinator channel at `/app?project=<id>`. They leave the channel open, type half a sentence, and switch to another device where they archive the project (or a teammate on the same account does). Back on the first device the page must still be that project's channel: it turns read-only with the existing "Unarchive" action, the half-typed sentence stays in that channel's draft, and the message box is gone. Today the page can instead become the main Coordinator conversation, and the next message they send lands in the owner's main conversation and starts a Coordinator turn there; on a second client the open page also never learns about the archive and keeps offering a working composer. Nothing in this change asks for new accounts, keys, or payments; the archive state is already stored and the unarchive button already exists.

## Why

Three lanes hit the same retarget on 2026-11-28/29 (wPC, wP2, wNE; wNE's deviation note in `~/Pictures/cairn-review/coordinator-settings/done-wNE.md`). The mechanism is one class in three places:

- The web decides a page's conversation from `?project=`/`?chief=` and the thread list. When the named channel thread is missing from that list (archived, deleted, stale after a refetch) the page falls back to the main Coordinator thread, and the composer sends there. A `?chief=<channel>` deep link that no longer resolves is consumed and silently becomes `/app`.
- `POST /api/teams/:id/chief/threads` with a `projectId` and no thread id posts to the main thread (`coordinatorThreadRow`) with the project only as a tag, so a stale page or an older client reaches the owner's main conversation for a project message.
- A project archive made by another client publishes no team-stream event and the client does not refetch on window focus, so an open page keeps a writable composer for an archived project until a send fails.

## Scenarios

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| Project archived on another device while its channel is open | The channel stays on screen, read-only, with Unarchive; no composer; the draft is kept | `project.updated` invalidates projects and Coordinator threads; the bar replaces the composer | One event round-trip, no reload |
| Send attempted from a channel page whose thread is missing (stale or archived) | A refusal toast; nothing is sent | The client refuses, the server never receives a project message aimed at the main thread | Immediate |
| `?chief=<channel thread>` where the thread is archived | That channel's history, read-only, with Unarchive when its project is archived | The thread is resolved by id, including archived threads | One request |
| `?chief=<thread>` that does not exist | "the conversation does not exist" with a way back to the Coordinator; no composer | Explicit missing state, no send | One request |
| Older client sends a project message with no thread id | The message appears in that project's channel | The composer route finds or creates the channel thread; archived project → 409; missing project → 404 | One request |
| IM message | Main Coordinator conversation, as today | Unchanged: IM has no project scope | Unchanged |

## Scope

1. `project.updated` team-stream event published by the shared action path for project archive, unarchive, delete and an undo of archive/unarchive (web, Coordinator tool and connector all pass the hub); the web client invalidates `projects`, `chiefThreads` and the single-thread query on it.
2. Composer target: `POST /api/teams/:id/chief/threads` with a `projectId` uses that project's existing channel thread when it has one, reviving an archived one, instead of the global thread; `POST /api/conversations/:id/messages` on the main thread with a `projectId` does the same. A project that has no channel thread keeps today's main-thread tag (tool and older-client compatibility). An archived project answers 409 and a missing project 404.
3. `GET /api/teams/:id/chief/threads/:tid` returns one thread view, including an archived thread, for the owner's team and Coordinator; side threads 404.
4. Web: a page that names a channel resolves to exactly one of channel thread (active or archived), pending, or missing; it never renders the main conversation, and `onSend` refuses when the named channel has no thread. An archived channel shows the existing `ArchivedProjectBar` (with Unarchive when its project is archived) or a read-only conversation note when only the thread is archived. A missing thread shows a "the conversation does not exist" state with no composer.
5. Deep-linked channels use that channel's project for the draft key, placeholder and task scope instead of the main draft.
6. A send that still gets the archived 409 from a stale page refreshes the project query so the page turns read-only; it never retries into another thread.
7. Stays unchanged: the main Coordinator conversation and its composer; IM inbound routing to the main thread; MCP `start_thread`, `reply_thread` and orchestration prompts that name a project on an explicit thread; project archive and unarchive actions themselves; the existing `cancel/withdraw/stop` actions on an archived channel (already absent).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Composer sends a project message with no thread id while that project has a channel | It lands in that project's channel; main stays empty | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| A project has no channel thread | The existing main-thread tag is kept; no channel is created behind the user's back | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Composer targets the main thread while naming a project | It lands in that project's channel and is published there, not on main | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Project archived between page load and send | 409, refused, main untouched; the page refreshes to read-only | `apps/web/e2e/archived-channel-retarget.spec.ts` | this change |
| Another client archives the open project | The bar appears without a reload; composer gone; unarchive restores the composer and draft | `apps/web/e2e/archived-channel-retarget.spec.ts` | this change |
| Deep link to an archived channel thread, cold load before any event | Read-only conversation with its history; no composer | `apps/web/e2e/archived-channel-retarget.spec.ts` | this change |
| Deep link to a missing thread | Explicit unavailable state; no composer; nothing sent to main | `apps/web/e2e/archived-channel-retarget.spec.ts` | this change |
| Deep link resolution fails with a server error | The existing conversation-load error with retry; no composer and no retarget | `apps/web/e2e/archived-channel-retarget.spec.ts` | this change |
| Route decision for channel/pinned/main targets | Channel or missing, never the main thread while a channel is named; an unknown project is not left pending | `apps/web/test/archived-channel-route.test.ts` | this change |
| Stream event for a project archive | `projects` and `chiefThreads` refetch, unrelated queries do not | `apps/web/test/sse-team-events.test.ts` | this change |
| Single-thread read of an archived channel | 200 with `archived: true` and its project id | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Thread id of another team or a side thread | 404, so nothing of another team is shown | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Composer send for a project outside the team | 404, main untouched | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Only the channel thread is archived while the project is active | The send revives that same thread; no second history for one project | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| Archive, unarchive, delete and undo of either | Each publishes `project.updated`, so no writer is forgotten | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| A project is deleted while its channel is open | The project page becomes not-found; an open deep link to its archived channel says the conversation does not exist; nothing is sent to main | `apps/server/test/coordinator-channel-retarget.test.ts` | this change |
| A channel message names a different project | Refused, nothing is written into either thread | `apps/server/test/coordinator-project-channels.test.ts` | this change |
| IM inbound message | Main Coordinator conversation, as before | `apps/server/test/im-core.test.ts` | later: unchanged behavior |
| MCP `start_thread` / orchestration with a project tag | Main thread as before (tool path keeps its explicit thread) | `apps/server/test/mcp-entry.test.ts` | later: unchanged behavior |

## Out of scope

- Archiving a project does not archive its `chief_thread` row (the project stays the read-only switch); deleting a project still archives the thread.
- No change to IM routing, iOS, or MCP tool targeting.
- No new settings, no schema or migration, no change to archive/unarchive authorization.

## Review

- Verdict: CONCERNS
- Plan-SHA256: fe5305bddaeb5b05db02de49c3b9ab58da775868109bc4df14e47b563eed1863
- Author-Model: deepseek-v4.1-flash
- Reviewer: fresh-context Pi review
- Reviewer-Model: anthropic/claude-opus-5-5
- Findings: 4 blocking/should-fix classes and 6 notes: the conversation route published on the old conversation; undo wrote the flag without the event; an archived-only channel thread created a second history; the e2e slept and sent both events; the 409 refresh, missing-project 404, delete, cold deep link and pending-forever rows were unproven. All are fixed in this change: publish goes to the landed thread, undo/delete publish, an archived channel is revived, the e2e waits on the bar and covers project.updated alone, a cold deep link, a 409 refresh and a resolution error, and the table names the missing-project, delete and undo rows.
- Fix-check: PASS
- Fix-check-Plan-SHA256: d1ba81063edc1a64a187e7c3e13bc8603ccc30ab7244a1a498df40e79b9f2841
