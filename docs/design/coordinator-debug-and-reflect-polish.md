# Coordinator Inspect-Run Detail Hint & Reflect Notify Polish — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Return `trace.detailHint` from `inspectRun` whenever a build/run has `failedItemIds` or `truncatedItemIds` so callers immediately see the exact omitted `itemId`s and instruction to call `inspect_run(id, itemId)` before concluding. | Changing `run-trace` schema, redaction logic, or `eval/**` files. | `apps/server/src/services/inspect-run.ts` | `apps/server/test/inspect-run.test.ts` |
| 2 | Clarify `Scheduled run policy` in `chiefTurnContext` so actionable anomalies or waiting `needs_input` tasks alert once via `notify_user` instead of opening duplicate `ask_user` cards. | Changing `schedule_no_update` server enforcement, schedule persistence, or `eval/**` files. | `apps/server/src/services/coordinator-steps.ts` | `apps/server/test/reflect-silence.test.ts` |

## User scenario

When a user asks why a failed build stalled or broke and the failure line sits past the 4,000-character truncation threshold, `inspect_run` highlights `trace.detailHint` naming the failed/truncated `itemId`s so the Coordinator reliably drills down with `inspect_run(id, itemId)` instead of stopping at the wrapper exit error. Meanwhile, scheduled reflection runs remind waiting `needs_input` tasks once via `notify_user` without spawning redundant `ask_user` interruptions.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Build trace contains a failed and/or truncated tool item (`tc-deep-bash`) | `trace.detailHint` is non-null, lists `tc-deep-bash`, and directs caller to call `inspect_run` with `id` and `itemId` | `apps/server/test/inspect-run.test.ts` | this change |
| Healthy or non-truncated build with zero failed tool items | `trace.detailHint` is `null` cleanly | `apps/server/test/inspect-run.test.ts` | this change |
| Scheduled Coordinator turn with a pending `needs_input` task | Turn policy directs reporting via `notify_user` once without opening duplicate `ask_user` cards | `apps/server/test/reflect-silence.test.ts` | this change |
