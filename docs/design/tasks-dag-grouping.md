# Tasks Panel Read-Only DAG & Same-Origin Grouping — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Cluster related tasks (`blockedBy` dependents and `sourceTodo` follow-up splits) beneath their same-section parent in `bySection` using cycle-safe topological ordering (while keeping `phaseAt` descending order for unrelated rows), and derive at most 2 quiet read-only relation links (`taskRelationLinks`) using task titles only (`C15`). | Editable dependency graphs, drag-to-link controls, canvas views, `#seqNum` tokens in UI copy (`C15`), or server schema changes. | `apps/web/src/board/tasks-sections.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/tasks-sections.test.ts` |
| 2 | Render quiet read-only tree-elbow relation links (`TaskRelationLine`) under task rows in `TasksPanel` (plus a `/design.html` specimen in `components-threads.tsx`), clicking opens the target task thread (`onOpenThread`), obeying existing Cairn token, `A7`/`A8`, `R1`, and `C1` rules without disturbing default `home-c` row geometry. | Modifying `TaskRow` base height for healthy `working` rows (`<= 50px`), inventing custom hex colors or non-token radii/sizes. | `apps/web/src/components/thread/task-relation-line.tsx`, `apps/web/src/board/tasks-panel.tsx`, `apps/web/src/design/components-threads.tsx` | `apps/web/e2e/chief-home-tasks-panel.spec.ts`, `apps/web/test/gallery-coverage.test.ts` |

## User scenario

When a user opens the Tasks side panel and the Coordinator has split a task into follow-up work (`sourceTodo`) or queued a dependent task (`blockedBy`), related tasks inside the same section sit immediately below their parent/blocker rather than scattering by timestamp alone. A quiet single-line tree elbow beneath the row names the parent, blocker, or blocked follow-ups by task title (never `#seqNum`), and clicking a resolved link jumps straight to that related task thread.

## Component x State Matrix (P3)

| State | Rendered behavior |
|---|---|
| Empty / zero relations | `taskRelationLinks` returns `[]`; `TaskRelationLine` is not mounted; zero extra vertical space (`C2`, `home-c` unchanged). |
| Loading / offline | Existing `TasksSkeleton` and `QueryBoundary` unchanged; `TaskRelationLine` renders only with loaded entries. |
| Single blocker / source in list | Renders Cairn `<Button variant="link">` with `min-h-6` desktop / `pointer-coarse:min-h-11` touch (`A7`, `A8`), `truncate` (`T10`), clicking calls `onOpenThread(id)`. |
| Unlisted or multiple blockers / multi-blocks | Renders non-interactive `<span>` count (`等 {n} 个任务` / `阻塞 {n} 个后续任务`), no broken click target (`C25`). |
| Long task title | Uses `min-w-0 truncate` (`T10`) so row never overflows horizontally at `1440px` or `390px` (`R1`). |
| Cyclic `blockedBy` / `sourceTodo` data | Cycle-safe visited guard in `bySection` visits each entry once without infinite recursion or dropped rows. |
| Coexists with `TaskPrLine` | Both render inside `TaskRow` `below` slot with clean spacing and shared hover frame. |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Task B has `blockedBy: [A]` or `sourceTodo: A` in the same section | Task B renders directly underneath Task A, even when an unrelated Task C has an intermediate `phaseAt` | `apps/web/test/tasks-sections.test.ts` | this change |
| Unrelated tasks with different `phaseAt` | Ordering remains strictly `phaseAt` descending, preserving all existing panel behavior | `apps/web/test/tasks-sections.test.ts` | this change |
| Task has `sourceTodo` equal to its single `blockedBy` parent | Only one `blocked_by` link renders (`C1`, zero duplicate wording); titles only (`C15`) | `apps/web/test/tasks-sections.test.ts` | this change |
| Cyclic `blockedBy` (`A -> B -> A`) or cross-section parent | No infinite loop; all rows render cleanly; cross-section links still jump on click | `apps/web/test/tasks-sections.test.ts` | this change |
| User clicks relation link in Tasks panel | Navigates directly to the linked task thread; desktop height `>= 24px` (`A8`), zero overflow at `390px` (`R1`) | `apps/web/e2e/chief-home-tasks-panel.spec.ts` | this change |
