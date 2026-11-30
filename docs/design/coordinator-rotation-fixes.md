# Coordinator rotation and context fixes — plan, 2026-11-30

Diagnosis: a Devin Coordinator session rotated past compaction, and the next first request carried 44,492 characters. About 16K of that was replayed history and about 13.5K was a turn_state listing every open probe and sandbox project. A message the owner queued while a turn ran was answered as if that turn's reply did not exist. The fresh session did not know it had Cairn tools. Every gate rejection reached the model as "User rejected this tool call". The background summary of idle in-server conversations failed on every attempt with "Model ... is not available".

Owner scope, 2026-11-30: compaction must stay invisible to the user, with no status line or UI that reveals it. Ship A, B and F. Delete the idle summary mechanism outright instead of repointing it at another model (H). Its replacement is not part of this change, because the owner is still deciding the compaction design. Turn-state deltas (C), the compact history replay (D), tool output caps (E) and the pi compaction timeout (I) are held for the owner. The rotation status line (J) is dropped. G is not shipped, because Devin gives a client no channel for a rejection reason (see Decisions).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| A | The history replay of a new session includes the Coordinator's replies written after the claimed message was queued, so a queued message sees the reply to the turn it waited behind | Which user messages are replayed; replay size and format (held under D) | `apps/server/src/services/chief-claim-history.ts` | `apps/server/test/chief-claim-history.test.ts` |
| B | Turn state lists open projects only: the channel's project first, then the most recently active ones, at most eight, plus one line pointing at the `projects` tool for the rest | Turn-state deltas between turns (held under C); the `projects` tool itself | `apps/server/src/services/chief.ts` | `apps/server/test/chief-router-tools.test.ts` |
| F | The Runner's `cairn` MCP server sends `instructions` naming itself as the Coordinator's own tools and listing them, so a fresh Devin session knows it has them | Devin's built-in lazy discovery (`mcp_list_tools` before the first call), which no client option changes; other bridged MCP servers | `apps/daemon/src/backend/acp-tools.ts` | `apps/daemon/test/acp-tools.test.ts` |
| H | Delete the in-server idle and cache-expiry compaction sweep: its scheduler hook, its pinned summary route, its runtime entry point, its failure stages and its tests; register the retired name | Turn-path compaction and its summary route; idle memory extraction; Claude Code's own `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` | `apps/server/src/coordinator/index.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/credentials.ts`, `apps/server/src/coordinator/runtime/failure-report.ts`, `scripts/doc-retired-terms.json` | `apps/server/test/coordinator/no-idle-compaction.test.ts` |

## User scenario

A newcomer meets this change only through the Coordinator's answers. They need no new account, key or setting, and nothing new is stored. When they send a second message while the Coordinator is still answering the first, the second answer now builds on the first instead of repeating or contradicting it. When they have dozens of projects, the Coordinator's notes name the project they are in and a few recent ones, and it fetches the rest only when asked. It no longer reads a long list of archived probe projects on every turn. After a long Devin conversation rotates to a fresh session, the Coordinator still uses its Cairn tools at once instead of saying it cannot reach them. When a conversation sits idle, nothing runs behind the user's back any more: the failing background summary request and its error log are gone, and a long conversation is compacted only on the turn path, as before.

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| Second message queued behind a running turn on a rotated Devin session | The reply accounts for the previous answer | Replay includes Coordinator rows newer than the queued message | None |
| Team with 30 open projects, channel bound to one | Turn notes name that project and up to seven recent ones, plus a pointer to `projects` | Turn state is capped; `projects` lists all on demand | Fewer prompt tokens per turn |
| Archived projects | Never listed in turn notes | Filter `archivedAt is null` | None |
| Fresh Devin session after rotation | Coordinator calls Cairn tools without asking the user | MCP `instructions` describe the `cairn` server and its tools | One `mcp_list_tools` call, as before |
| In-server conversation idle for ten minutes | Nothing | No background summary request | No idle model calls |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A message was queued while the previous turn ran; the new session replays history | The reply to the earlier turn is in the replay, and the queued message is not duplicated | `apps/server/test/chief-claim-history.test.ts` | this change |
| Archived projects exist alongside open ones | Turn state lists only open projects | `apps/server/test/chief-router-tools.test.ts` | this change |
| More open projects than the cap; channel bound to the oldest | The channel project is listed first, at most eight lines, plus the `projects` tool pointer | `apps/server/test/chief-router-tools.test.ts` | this change |
| A fresh Runner session initializes the `cairn` MCP server | The server's `instructions` name Cairn, its tools and `mcp_list_tools` | `apps/daemon/test/acp-tools.test.ts` | this change |
| A long in-server conversation is idle past the window with a large last turn | No summary request is sent on the sweep | `apps/server/test/coordinator/no-idle-compaction.test.ts` | this change |

## Decisions

- G (real gate reason to the model) is not shipped. On 2026-11-30, a real Devin 3000.15.14 ACP probe answered a permission request with `reject_once` four ways: plain; `_meta` `cognition.ai/reason`; `_meta` `cognition.ai/permissionReason`; and `cognition.ai/approved: false` plus a reason on both the outcome and the result. Every time, the model saw only "Tool execution was rejected: User rejected this tool call". A mid-turn `session/prompt` carrying the reason reached the model in one run and lost the race to the rejection in the next. That is not a single reliable path. The remaining channel is Devin's own tool hooks, which is a new mechanism, so it goes to the owner.
- H deletes rather than repoints. The owner rejected pinning idle compaction to another model, and the sweep failed on every production attempt. Deleting it loses no working behaviour.
