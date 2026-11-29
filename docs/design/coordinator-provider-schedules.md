# Coordinator schedules and the web tool surface — plan, 2026-11-29

## User scenario

A first-time user asks Cairn's Coordinator, "remind me tomorrow at 9", on whichever runtime their Coordinator uses. They expect one reminder that appears in Cairn's Schedules and brings its result back into the conversation. If the Coordinator instead created a job in the model vendor's cloud account, the reminder would run somewhere they cannot see, never appear in Cairn, and never report back. The same user asks an agent to look something up on the web; `web_search` is the one Cairn-owned web tool, and the runtime's own browsing covers reading a specific page.

No account, key, storage or billing change. The Coordinator keeps the same provider account; only the scheduling destination changes.

## Scope

1. Every runtime's Coordinator guidance states that a schedule goes through Cairn's schedule operation (`schedule_todo`, `schedule_create`/`schedule_update`) and never the provider's own scheduler, on every runtime (Claude Code, pi, Devin, Antigravity, doubao, Codex).
2. Provider scheduling actions are denied by exact name at every boundary Cairn controls: Claude Code SDK `disallowedTools`, the Claude ACP session meta, and generic ACP permission decisions. The shared name list covers `CronCreate`, `CronDelete`, `CronList`, `ScheduleWakeup`, `RemoteTrigger`, `Workflow`, doubao's `create_cron_job`/`update_cron_job` family, and scheduler-shaped names from other ACP vendors.
3. Where a runtime cannot block a server-side vendor tool (doubao and Devin run normal turns with a permissive mode; Codex's API transport exposes only Cairn's tool list), the server inspects the finished Coordinator turn's tool-call rows: a provider create/wakeup call becomes a Cairn schedule on the same thread, and a visible message tells the user what was replaced. A provider read/list/delete call is reported but not converted. Existing provider jobs are never deleted by Cairn.
4. `web_fetch` is removed as a Cairn tool. `web_search` stays with its Exa/Brave routing, key hiding and monthly budget. A runtime's native page-reading remains available; Cairn no longer ships its own fetch/plain-GET path.
5. The retired term `web_fetch` is recorded in `scripts/doc-retired-terms.json` so it cannot be copied back into living docs.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Coordinator asks for a reminder on doubao and doubao calls `create_cron_job` with `schedule_type: at` | One Cairn schedule on the thread at the parsed time and a message saying the vendor job was replaced | `apps/server/test/coordinator-provider-schedules.test.ts` | this change |
| Provider call carries a cron expression | One Cairn `cron` schedule with the same expression | `apps/server/test/coordinator-provider-schedules.test.ts` | this change |
| Provider call has no readable time | No wrong schedule is invented; a visible message asks the user to set it in Cairn | `apps/server/test/coordinator-provider-schedules.test.ts` | this change |
| Provider list/get/delete call, not a creation | A visible note only; no Cairn schedule is created | `apps/server/test/coordinator-provider-schedules.test.ts` | this change |
| Old turn rows from before this turn | Not converted; only rows created during the finished step are inspected | `apps/server/test/coordinator-provider-schedules.test.ts` | this change |
| Claude Code SDK normal, resumed, read-only and relay-only turns | Provider schedule names stay in `disallowedTools`; the existing tool surface is otherwise unchanged | `apps/daemon/test/coordinator-normal-permissions.test.ts` | this change |
| ACP permission request for a provider scheduler tool | Denied with a Cairn reason, in normal and restricted turns | `apps/daemon/test/acp-permission-gate.test.ts` | this change |
| A web-capable task with an Exa or Brave key | Only `web_search` is offered; no `web_fetch` | `apps/daemon/test/web-search.test.ts` | this change |
| A web-capable task with no provider key | No Cairn web tool is offered; the runtime's own browsing is the single path | `apps/daemon/test/web-search.test.ts` | this change |
| Old docs, prompts or tests naming `web_fetch` | The retired-term gate rejects the living doc and the vocabulary tests name the shrunken list | `packages/shared/test/vocabulary.test.ts` | this change |
| A Coordinator on a runtime with no vendor tool surface (Codex API, pi) | Its tool list contains only Cairn tools; `schedule_todo` is present and no provider scheduler name is | `packages/shared/test/provider-schedules.test.ts` | this change |

## Out of scope

- No call into any provider console or API to list, edit or delete a user's existing vendor jobs. The user is told to remove the vendor job themselves.
- No UI change to the Schedules page, no new schedule kind, no persisted-schema change.
- No change to `web_search`'s providers, pricing, budget or key handling.
- No change to Claude's native `WebSearch`/`WebFetch`, doubao's own browser skills, or any runtime's native browsing.
- No owner-specific workflow text in product prompts.

## Review

The owner's 2026-11-29 rule retires independent plan review: this plan records the boundaries and proving tests, and was not sent to a reviewer model. The plan gate's review requirement is being retired by a separate lane; if the gate blocks a commit for lack of a review, that block is reported rather than worked around with a model review.
