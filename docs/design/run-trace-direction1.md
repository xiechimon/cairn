# Run trace Direction 1 redesign & top-right entry — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Top-right `ScrollText` icon entry beside Tasks/Made/Machines with error dot, `ScopePicker` in `RouteDialog` header beside `运行记录`, single `Export JSON` in dialog header, newest-first run order, soft rounded row selection (no left black bar), destructive semantic badges for issues, concise `toolTarget` step titles, auto-scroll active step into view, compact header `TurnFacts` + caption-free `DurationStrip` (omitted on 0/1-step turns), error-first inspector, quiet-wake row folding | Server `run-trace` schema/capture pipeline, Langfuse OTLP exporter, Coordinator streaming/compaction internals | `apps/web/src/overlay/route-dialog.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/runs/run-trace.tsx`, `apps/web/src/runs/run-items.ts`, `apps/web/src/i18n/en.ts`, `apps/web/src/fixtures/run-trace.ts` | `apps/web/test/run-trace-layout.test.ts`, `apps/web/test/run-trace-model.test.ts`, `apps/web/e2e/run-trace.spec.ts` |

## User scenario

A Cairn user on the Coordinator workbench notices the top-right header icons (Tasks, Made, Run Log, Machines) and sees an error dot on the Run Log icon (`trace-toggle`) when errors exist. Opening the dialog lands in a two-pane master-detail layout (`运行记录`): consecutive settled quiet wakes collapse into one expandable row, switching Coordinator/project scope happens inside a header dropdown showing explicit `异常 N` counts, and selecting any turn shows model/duration/token facts, a single proportional duration strip (omitted on 1-step turns), clickable steps, and an inspector beside the ledger (or single-pane navigation at 390px).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Consecutive settled quiet wakes vs pinned active wake, failed/running wake, or user turn | 2+ consecutive settled quiet wakes fold into one expandable row unless pinned; clicking expands them cleanly | `apps/web/test/run-trace-layout.test.ts` — quiet wake folding & pinning; `apps/web/e2e/run-trace.spec.ts` — wake fold expansion | this change |
| Single-step turn, multi-project scope switch, narrow 390px sheet, empty state | 1-step turns omit `DurationStrip`; `ScopePicker` switches conversations cleanly; clicking runs updates inspector without collapsing; 390px switches panes cleanly | `apps/web/e2e/run-trace.spec.ts` — top-right entry, scope switcher, 1-step strip omission, and 390px pane flow | this change |
