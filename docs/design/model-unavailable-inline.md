# Model unavailable, decided in the thread — plan, 2026-11-30

Owner decision, 2026-11-30: Cairn never switches models on its own. When the model a turn or task runs on cannot answer (quota, rate limit, spend limit, invalid key, model gone), the thread says why in one line and offers up to three favorite models (`常用模型`) that can run now, beside the task's existing `到点继续`. Nothing changes model without a press. The notice and `到点继续` are the ones the automatic-retry change already ships (the transcript quota `NoticeLine`, the thread action row in `thread-actions.tsx`, `ChiefOutageBanner`, `TurnFailureCard`); this change adds the model buttons to them and deletes the backup chain.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Drop the stored `routing_rule.fallbackModels` column; every other row and column survives the upgrade | Routing rules, work policies and favorites keep their data | `apps/server/drizzle/0284_drop_fallback_chain.sql`, `apps/server/src/db/schema.ts`, `packages/shared/src/records/routing-rule.ts` | `apps/server/test/drop-fallback-chain-migration.test.ts` |
| 2 | Delete the Settings → `模型` `不可用时，依次使用` editor | The Coordinator model row and the favorites list stay | `apps/web/src/resources/routing-settings-page.tsx`, `apps/web/src/components/settings/fallback-chain.tsx` | `apps/web/e2e/settings-routing.spec.ts` |
| 3 | Delete every automatic model switch for tasks: a quota or rate limit parks on the same model, a model rejection fails without trying another | Same-model automatic retry, zero-usage retry and routing at creation time stay | `apps/server/src/services/machine-finish-step.ts`, `apps/server/src/services/model-fallback.ts`, `apps/server/src/services/stall-monitor.ts`, `apps/server/src/services/machine-claim.ts` | `apps/server/test/model-fallback.test.ts` |
| 4 | Delete the Coordinator backup model: a turn stays on its model and parks or fails | The outage notice and the hold that retries at the reset time stay | `apps/server/src/services/agent-turn-kernel.ts`, `apps/server/src/services/chief.ts`, `apps/server/src/services/chief-model-switch.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |
| 5 | A task stopped on its model lists usable favorites and reruns only that task on the pressed one | Tasks stopped for other reasons offer no model; the team model never changes | `apps/server/src/services/model-pick.ts`, `apps/server/src/routes-builds.ts`, `apps/server/src/services/quota-wait.ts` | `apps/server/test/model-fallback.test.ts` |
| 6 | A Coordinator turn stopped on its model lists usable favorites and reruns only that turn on the pressed one | Other threads keep their model | `apps/server/src/services/model-pick.ts`, `apps/server/src/routes-chief.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |
| 7 | The task's thread action row (beside `到点继续` on a quota hold, beside `立即重试` on a model failure), the Coordinator outage notice and the failed-turn card show the favorite buttons | No second notice component; no new `到点继续` | `apps/web/src/board/model-choice-chips.tsx`, `apps/web/src/api/model-choices.ts`, `apps/web/src/board/thread-actions.tsx`, `apps/web/src/chief/chief-outage-banner.tsx`, `apps/web/src/chief/turn-failure.tsx` | `apps/web/test/model-stopped-notice.test.ts` |

## User scenario

A newcomer installs Cairn, connects one provider, and marks two or three models as `常用模型` in Settings → `模型`. One afternoon the Claude subscription runs out. Before this change a task could quietly continue on a model from a backup list the user never set, and Settings carried a second row `不可用时，依次使用` that few people understood. Now the task stays on Claude and its thread shows one line, `Claude：额度用完 · 15:00 恢复`, with `到点继续` and up to three `改用 GLM-5`-style buttons for favorites that can run right now. Pressing a model reruns only that task on it in a fresh session; pressing `到点继续` arms the resume at 15:00 and pressing it again disarms it; pressing nothing leaves the task waiting. The Coordinator behaves the same way: its outage line or failed-turn card carries the same buttons. Nothing new is asked of the user: favorites already live in Settings → `模型`, and the reset time is the one the provider stated. If no other favorite can run, the line shows no model buttons and the Coordinator keeps its `给 Coordinator 换模型` link.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A task runs out of quota and the user has a usable favorite on another provider | One notice line with the reason and reset, `到点继续`, and `改用 <model>`; the task waits | `apps/server/test/model-fallback.test.ts` | this change |
| The same, rendered in the thread | The action row carries `到点继续` and the favorite button | `apps/web/test/model-stopped-notice.test.ts` | this change |
| A favorite runs on a subscription runtime such as Devin or Claude Code | It is offered only while that subscription is active, and a press runs the task on it | `apps/server/test/model-fallback.test.ts` | follow-up fix |
| No other favorite can run | No model button; the task keeps waiting and a forged pick is refused | `apps/server/test/model-fallback.test.ts` | this change |
| A task failed on its model | The retry row offers `立即重试` and the favorite buttons; a task failed for another reason offers no model button | `apps/web/test/model-stopped-notice.test.ts` | this change |
| The user presses a favorite on a waiting task | Only that task reruns on the pressed model in a fresh session; the routing rule keeps its model | `apps/server/test/model-fallback.test.ts` | this change |
| The user presses a favorite on a task that failed on its model | The task restarts on the pressed model | `apps/server/test/model-fallback.test.ts` | this change |
| The user presses `到点继续` twice, then a model | The second press disarms the resume; a model press clears an armed resume | `apps/server/test/model-fallback.test.ts` | this change |
| An unattended task hits a quota and nobody presses | It stays waiting on its own model; nothing claims it on another model | `apps/server/test/model-fallback.test.ts` | this change |
| A task fails for a reason other than its model | No model buttons; a pick is refused | `apps/server/test/model-fallback.test.ts` | this change |
| A Coordinator turn parks on quota | The outage line offers the favorites in place of the settings link; a press runs only that turn on the pick | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| A Coordinator turn fails on its model | The failed-turn card offers the favorites; a press reruns the owner's message on the pick | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| The Coordinator outage with no usable favorite | The settings link stays | `apps/web/test/model-stopped-notice.test.ts` | this change |
| An existing install upgrades | Only `routing_rule.fallbackModels` is dropped; every row and other column is kept | `apps/server/test/drop-fallback-chain-migration.test.ts` | this change |
| Settings → `模型` is opened | No `不可用时，依次使用` row | `apps/web/e2e/settings-routing.spec.ts` | this change |

## Out of scope

- Routing-time substitution when a task is created (a missing key or provider at claim) keeps its route-switch note; that is the separate hidden-tier decision.
- Stored history: older `model_fallback` notes and fallback-reply notes still render as written.
