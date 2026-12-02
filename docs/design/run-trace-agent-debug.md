# Run trace metadata, linked runs, and inspect_run item drill-down — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Exclude `chief-background-*` side threads from `listRuns`, `readRunTrace`, and `inspectRun`; add `runPath`, `promptMeta`, and bidirectional `linkedRuns` (`Coordinator turn <-> Task build`) to `RunTrace` and `runPath` to `RunListRow`. | DB schema migrations or UI layout changes. | `packages/shared/src/run-trace.ts`, `apps/server/src/services/run-trace.ts` | `apps/server/test/run-trace.test.ts` |
| 2 | Add optional `itemId` drill-down to `inspect_run` returning full untruncated (redacted, bounded with head+tail slice over 24 KiB) `{ kind: 'run-item', runId, runPath, item }`, plus `runPath`, `promptMeta`, `linkedRuns`, `failedItemIds`, and `truncatedItemIds` on `traceSummary`. | Changing the existing 24 KiB `inspect_run` output cap or adding LLM judges. | `packages/shared/src/protocol/chief-tools.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/inspect-run.ts` | `apps/server/test/inspect-run.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator why a task failed when the real root-cause error sits past the 4,000-character preview cap of a failing command log. Today both the human run trace and `inspect_run` clip or summarize that output away, forcing guesswork, while Coordinator turns and spawned task builds lack direct cross-links (`linkedRuns`) and `/app/runs/<id>` links (`runPath`), and `chief-background-*` internal side threads can still leak into run queries.

After this change, `inspect_run` and `RunTrace` return `runPath`, `promptMeta` (`promptSha256`, sorted `toolNames`, `toolCount`, `truncatedItemCount`), bidirectional `linkedRuns`, `failedItemIds`, and `truncatedItemIds`. The Coordinator (or any caller) can call `inspect_run(id, itemId)` to pull the full redacted arguments and output (with head+tail preservation over 24 KiB) from local database records without any external account, API key, or telemetry backend, and quote direct `/app/runs/<id>` links in its reply; unknown `itemId`s or `chief-background-*` threads return 404.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `chief-background-*` side thread queried via runs list, run detail, or `inspect_run` | Excluded from runs list and 404 on run detail or `inspect_run` | `apps/server/test/run-trace.test.ts` | this change |
| Coordinator turn spawns a task via `create_todo` | `runPath`, `promptMeta` (`promptSha256`, sorted `toolNames`, `toolCount`, `truncatedItemCount`), and bidirectional `linkedRuns` on both Coordinator and task runs | `apps/server/test/run-trace.test.ts` | this change |
| Failed bash tool call with >4,600-char output hiding the real error and a secret past `RUN_TRACE_VALUE_CAP` | Summary returns `runPath`, `failedItemIds`, `truncatedItemIds`, and `promptMeta`; `inspect_run(id, itemId)` returns full redacted error with secret stripped | `apps/server/test/inspect-run.test.ts` | this change |
| Unknown `itemId` or `chief-background-*` thread id passed to `inspect_run` | 404 error without leaking internal records | `apps/server/test/inspect-run.test.ts` | this change |
| Scheduled Coordinator self-review across recent runs | Proposal on a schedule | `apps/server/test/run-review.test.ts` | later: slice 3 |
