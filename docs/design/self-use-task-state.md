# One task state machine (self-use Phase 1) — plan, 2026-12-04

Phase 1 of `self-use-convergence.md`. It applies owner decisions 2 and 4 recorded there, and removes the three ways a task stalls without telling the user: a retry loop with no end, a wait with no visible reason, and a model switch the user did not pick. Each row lands on its own, with its red test, through pre-flight and production verification.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Retry cap. A task whose automatic attempts fail with the same reason code three times in a row, with no step finished between them, parks with `retries_exhausted`: it enters Needs You with the original error, the retry-now action and the task model picker. A person's rerun or message starts a fresh count. Permanent (configuration) failures keep stopping on the first failure. | Backoff timing; quota and rate-limit holds; Coordinator turns; the existing copy for `retries_exhausted`, which is reused. | `apps/server/src/services/retry-parking.ts`, `apps/server/src/services/retry-policy.ts`, `apps/server/src/db/schema/builds.ts` | `apps/server/test/retry-backoff.test.ts` |
| 2 | ACP setup failures carry a code. A protocol or parameter error during `initialize` or session setup (`Invalid params`, version mismatch, authentication) fails with `config` and stops on the first failure, showing the agent's own message; a transport loss during setup stays `runtime_exited`. | Other runtimes' startup; in-turn ACP errors. | `apps/daemon/src/backend/acp/session-negotiation.ts`, `packages/shared/src/task-failure.ts` | `apps/daemon/test/acp-failure-codes.test.ts` |
| 3 | No automatic model switch for tasks. A step runs the task's own model choice, or else the team's `session` rule, and nothing else: no difficulty tiers, no provider swap after a model is marked dead. A model that is unavailable parks the task with `model_unavailable`, naming the model, with the model picker. | The Coordinator, which already never falls back; the picker UI, which exists. | `apps/server/src/services/routing-rules.ts`, `apps/server/src/services/step-route.ts`, `apps/server/src/services/machine-finish-step.ts`, `apps/server/src/services/agent-turn-kernel.ts` | `apps/server/test/model-fallback.test.ts`, `apps/server/test/tier-routing.test.ts` |
| 4 | One waiting reason. A pending step's reason comes from one function, used by the claim path, the step-queue projector and the task read; the GitHub repository lookup hold is one of its reasons and shows that it waits for the GitHub lookup and when it tries again. The lookup hold no longer adds to the quota hold's backoff counter. | The routing rules themselves; runner selection. | `apps/server/src/services/step-queue.ts`, `apps/server/src/services/machine-claim.ts`, `apps/server/src/services/todo-read.ts`, `apps/web/src/api/mappers.ts` | `apps/server/test/waiting-reason.test.ts` |
| 5 | The board follows the step. A task whose step went back to pending (runner gone, hold, no computer) sits in Up next with its reason from row 4, not in Working, and does not count toward the Needs input badge; it enters Needs input only when ownership moves to the owner. | Phase values and transitions, which stay as `todo-state-machine.md` defines them; section names. | `apps/server/src/services/owner-state.ts`, `apps/server/src/services/todo-read.ts`, `apps/web/src/board/tasks-sections.ts`, `apps/web/src/board/tasks-panel.tsx` | `apps/server/test/needs-you.test.ts` |
| 6 | One failure classifier. `classifyStepFailure`, `classifyAgentFailure` and the reliability report's `classifyBuildCause` become views of `classifyRetryFailureWithCode`, so one error string gets one answer everywhere; the 2026-12-04 production failure messages are the fixture. | Wording of failure cards. | `packages/shared/src/task-failure.ts`, `apps/server/src/reliability-report.ts` | `packages/shared/src/task-failure.test.ts` |

## Owner decisions

2026-12-04, about model fallback: "No need to switch automatically, right? The user chose it" (translated). Asked whether that also covers tasks, meaning difficulty-based model picks and moving to another provider after a model is marked dead, with the scenario "you picked Sonnet 5.5, it once reports unavailable; today the next run may quietly use another provider's model; after the change the task stops, says Sonnet 5.5 is unavailable and lets you pick", the owner answered "agree with both" (translated). Row 3 applies this: a step runs the task's own model choice or else the team's `session` rule, and nothing else. Model health (`markModelDead`) stays as a signal for pickers and for the Coordinator, and no longer steers a task to another model.

## User scenario

Someone who installed Cairn today connects one model provider and one computer and starts a task. They meet this change when something goes wrong:

- The provider endpoint is down. Today the task retries every few minutes for as long as it fails (one owner task retried 28 times in 12 hours). After row 1 it tries three times, then stops in Needs You with `Connection error.`, the retry-now action and the model picker.
- The agent runtime rejects its own setup (`ACP initialize failed … Invalid params`). Today that retries forever as an unknown error; after row 2 it stops at once and shows the agent's message.
- They picked a model. Today a failing or "hard" task can run on another model or provider they never chose; after row 3 it runs only the model they picked, and if that model is unavailable the task says so and offers the picker.
- The task waits. Today it can read Working while nothing runs, or wait on a GitHub lookup with no word about it; after rows 4 and 5 it shows one reason and when it will try again.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `Connection error.` on three automatic attempts in a row | Parked in Needs You with the existing `retries_exhausted` copy (three automatic retries), the original error and retry-now | `apps/server/test/retry-backoff.test.ts` | this change |
| Two network failures, then a step finishes, then a network failure | Still retrying: the finished step resets the count | `apps/server/test/retry-backoff.test.ts` | this change |
| Network failure, then server error, then network failure | Still retrying: the cause changed | `apps/server/test/retry-backoff.test.ts` | this change |
| Parked task, person presses retry-now | New run with a fresh count | `apps/server/test/retry-backoff.test.ts` | this change |
| Parked task, person changes the model in the picker | The change applies to the next run; no run starts by itself | `apps/server/test/retry-backoff.test.ts` | this change |
| Retry pending when the server restarts | The count survives; the next failure still counts toward three | `apps/server/test/retry-backoff.test.ts` | this change |
| A retry reuses the build instead of creating one | The count carries over on the same row | `apps/server/test/retry-backoff.test.ts` | this change |
| Rate-limit hold with a provider reset time | Waits for the reset; not counted toward the cap | `apps/server/test/retry-backoff.test.ts` | this change |
| `ACP initialize failed (protocolVersion client=1, agent=1): Invalid params` | Stops on the first failure with that message; no retry | `apps/daemon/test/acp-failure-codes.test.ts` | this change |
| Agent process exits during `initialize` | Retried as `runtime_exited`, counted by row 1 | `apps/daemon/test/acp-failure-codes.test.ts` | this change |
| Devin advertises only `swe-2-1-medium` and the task runs `swe-2-1-xhigh` | Setup succeeds: the advertised model is selected and the thinking level is set to `xhigh` | `apps/daemon/test/acp-failure-codes.test.ts` | this change |
| Invalid params from a later setup call (model, thinking level, mode) | Stops on the first failure; the message names the failed setup step and carries the agent's text | `apps/daemon/test/acp-failure-codes.test.ts` | this change |
| Session rule names a model, task has no choice, task looks hard | Runs the rule's model, even when that model was marked unavailable | `apps/server/test/tier-routing.test.ts` | this change |
| The picked model returns `model_not_found` | Parked with `model_unavailable` naming the model; no other model runs, and the next task on the same rule still runs that model | `apps/server/test/tier-routing.test.ts` | this change |
| The picked provider's computer is offline | Waits with the existing no-computer reason; never moves to another provider | `apps/server/test/tier-routing.test.ts` | this change |
| GitHub lookup rate-limited at claim | The GitHub lookup wait and its next try time, on the row and in the thread | `apps/server/test/waiting-reason.test.ts`, `apps/web/test/thread-copy.test.ts` | this change |
| GitHub lookup held four times, then a quota hold | The quota hold starts at its first backoff step | `apps/server/test/waiting-reason.test.ts` | this change |
| Claim, queue projector and task read asked about the same pending step | The same reason from all three | `apps/server/test/waiting-reason.test.ts` | this change |
| The default Runner is offline while another Runner is online | The row names the default Runner it waits for; the other Runner does not take the step | `apps/server/test/waiting-reason.test.ts`, `apps/web/test/thread-copy.test.ts` | this change |
| The only online Runner, the default, lacks the GitHub login the step needs | The row and the thread give the same reason: that Runner cannot push to the repository | `apps/server/test/waiting-reason.test.ts`, `apps/web/test/thread-copy.test.ts` | this change |
| Runner disappears mid-step; the step returns to pending | The task leaves Working for Up next (`up_next` section) and shows the waiting reason; it is not counted in the Needs input badge and returns to Working when the Runner is back. Ownership is unchanged, so no Needs You notification fires | `apps/server/test/needs-you.test.ts` | this change |
| A pending step held for quota or for the GitHub lookup | The task sits in Up next with the reason and the retry time, outside the badge | `apps/server/test/needs-you.test.ts`, `apps/web/test/thread-copy.test.ts` | this change |
| A waiting task that then asks the owner a question | It moves to Needs input and counts toward the badge, like any task the owner must answer | `apps/server/test/needs-you.test.ts` | this change |
| A task waits for a Runner that the tray lists | The tray shows it under that Runner, not in Waiting on you; a task the owner must answer stays in Waiting on you even while its step is queued on a Runner | `apps/web/test/tray-groups.test.ts` | this change |
| Each 2026-12-04 production failure message | One class and one reason code from every classifier; the report's cause follows that reason code | `packages/shared/src/task-failure.test.ts`, `apps/server/test/reliability-report.test.ts` | this change |
| A message the daemon sends with a failure code (ACP setup `Invalid params`, ACP initialization timeout, stream timeout, silent no-op) | Its text alone gives the same reason code, so views that see only the text agree with the retry policy | `packages/shared/src/task-failure.test.ts` | this change |
| A parked task whose last error was a connection failure | The task card and the report read the last error's kind (network), while the retry policy keeps it parked | `packages/shared/src/task-failure.test.ts`, `apps/server/test/reliability-report.test.ts` | this change |
