# A quota wait never outlives the user's model choice, and never sits out a week in silence — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A quota block that states a wait longer than a short bound keeps the existing fallback attempt; a block that states a wait at or under the bound parks the step and waits instead of switching models for a few minutes. When a long wait parks because no other configured model can host the step, the task thread posts one plain-words notice naming the provider, saying no other model is available, and telling the user where to switch one so the task starts at once. | The capacity, auth, network and provider-outage triggers; the banner's look, placement and wording in `quota-notice.tsx`; the `立即重试` action; the probe cadence (`quota-wait-reprobe` lane); a per-task model picker. | `apps/server/src/services/model-fallback.ts`, `apps/server/src/services/quota-wait.ts`, `apps/server/src/services/stall-monitor.ts`, `packages/shared/src/i18n/server-notice.ts`, `packages/shared/src/records/message.ts` | `apps/server/test/model-fallback.test.ts`, `apps/server/test/quota-wait.test.ts` |
| 2 | Changing the Coordinator's or the task's model clears every quota wait tied to the model it replaced: the step leaves `waiting_quota`/`holdReason=quota`, loses its quota row, fallback model and subscription pin, publishes the new status, and the team is woken. A Coordinator switch also rewrites the task rule, so task waits tied to the old task model clear with it. Tasks that picked their own model at creation keep their wait. | The project-level Coordinator override (already releases its own parked Coordinator turns); the task's own creation-time model; the Coordinator turn itself. | `apps/server/src/services/quota-wait.ts`, `apps/server/src/services/routing-rules.ts`, `apps/server/src/routes-core.ts` | `apps/server/test/quota-wait.test.ts` |
| 3 | The home quota banner ignores a task whose project is archived, so a sandbox project archived by a production check stops counting there; the task stays readable through the board feed and its project page, exactly as the archived-project rules already say. | Changing `/api/todos` or `/api/tasks` visibility, cascading a real task archive when a project is archived (unarchiving would then lose the tasks), the banner's look and placement. | `apps/web/src/board/quota-notice.tsx`, `apps/web/src/routes/board-page.tsx` | `apps/web/test/quota-banner-copy.test.ts` |

## User scenario

A first-time Cairn user runs a task on a subscription model whose free quota just ran out. The provider says it returns on 5 December, six days away. Today the task sits on `等待额度 · 12月5日 04:20 恢复` even though the user has another model configured and healthy, and when they switch to it the task keeps sitting there. What they need instead: while the wait is short (a few minutes) the task simply waits; when the wait is long the system moves the task to another configured model by itself and says once which model took over; if no other model exists it says so and tells them that switching a model in Settings > Model continues the task at once. The moment they switch the task's or the Coordinator's model, anything parked on the replaced model starts again. A sandbox project they archived stops showing its tasks on the board and in the banner, so an abandoned verification task cannot sit there for hours.

Nothing new is asked of them: no account, key or setting. The wait and the model are already stored on the step; the switch re-uses the existing routing and fallback code.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The provider states a resume time two minutes away | The task waits those two minutes on its own model; no model switch, no notice about a switch | `apps/server/test/model-fallback.test.ts` | this change |
| The provider states a resume time six days away, another model is configured and healthy | The task continues at once on that model; the thread says once which model took over | `apps/server/test/model-fallback.test.ts` | this change |
| The provider states a resume time six days away, no other model can host the step | The task parks; the thread says once that no other model is available and where to switch one | `apps/server/test/quota-wait.test.ts` | this change |
| The provider states no resume time | Treated as a long wait: another configured model takes over, as today | `apps/server/test/model-fallback.test.ts` (X1, existing) | this change |
| The user switches the task model while a task is parked | The task leaves the wait and is claimable at once, on the new model | `apps/server/test/quota-wait.test.ts` | this change |
| The user switches the Coordinator model while a task is parked on the old task model | The Coordinator switch rewrites the task rule; the task leaves the wait too | `apps/server/test/quota-wait.test.ts` | this change |
| A task picked its own model at creation and waits on it | The task keeps its wait through a session-rule switch | `apps/server/test/quota-wait.test.ts` | this change |
| A task waits in a project the user archived | No banner; the task stays readable on the board feed and its project page, and unarchiving brings the banner back if it is still waiting | `apps/web/test/quota-banner-copy.test.ts` | this change |
| The step is stopped or archived while waiting | The existing stop/archive paths win; no wait is re-applied and no notice is posted | `apps/server/test/quota-wait.test.ts` (W6, existing) | this change |
| An old daemon reports a quota block without a resume time | Falls back or parks exactly as before; the bound only reads a stated time | `apps/server/test/quota-wait.test.ts` (W8, existing) | this change |
| A retirement source (research intake) waits on quota | Stays dormant through the sweep; a model switch does not wake it | `apps/server/test/quota-wait.test.ts` (existing) | this change |

## Out of scope

- The banner's text, date format and placement: an Opus builder owns moving it to the composer slot; this change only stops the banner counting tasks it should not count.
- The probe cadence of a parked quota step: lane `quota-wait-reprobe` (wQF) owns it; this change keeps `probeAt` as that lane leaves it.
- A per-task model picker in the UI, and any new visible control next to the notice.
- Claude rate-limit parks refreshed from the machine's own windows: they keep their own machinery.
