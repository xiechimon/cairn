# Quota wait is the task's state, not a chat paragraph — plan, 2026-11-28

## User scenario

A first-time Cairn user runs a task on a model whose free quota just ran out. Today the run ends "successfully" with no file, the server treats it as *not delivered*, asks the Coordinator a question, and the Coordinator answers the user with a paragraph in English — once per task, every time the parked task is probed again. What they need to see instead: the task row quietly shows `等待额度 · 12月5日 04:20 恢复` with its `立即重试` action, the Coordinator says nothing (or one short sentence), and, when another connected model could run the step, the task keeps going on that model and the thread records which model took over.

The user needs no account, key or setting for this: the quota report comes from the model provider the task already runs on, the resume time is what the provider's own notice states, and nothing new is stored. What can still stop them: a provider that reports no resume time (the task keeps the existing exponential probe and says `恢复后自动继续`), or a fallback chain with nothing reachable (the task waits and says so).

## Scope

1. A run that ends by printing the provider's quota notice ends as a quota/capacity hold: the step goes `waiting_quota` with the notice as its reason, the task stays `building`, and no "not delivered" question reaches the Coordinator. The notice counts when it is the run's last assistant text, is shaped like a runtime notice, and states when quota returns; earlier text, read-only tool calls and changed files do not disqualify it, and a run that delivered a report or whose last message is an ordinary answer about quotas keeps today's outcome.
2. The provider's stated resume time is parsed from the notice, Chinese dates included (`近 7 天免费额度已用完，预计12月5日 04:20 恢复`), read as Beijing time whenever the notice states a Chinese date and rolled into the next year for a January date stated in December; the step is then probed at that time instead of the exponential cap. A date beyond 31 days is not claimed, and a runtime error without a time keeps today's exponential probe.
3. The task row (tasks list and channel rows), the thread state, the task-detail line and the board banner say when quota returns: `等待额度 · 12月5日 04:20 恢复`, with the date shown only when the time is not today and formatted in the UI language, and `立即重试` stays the row action. When several lanes wait at once the banner names the earliest resume instead of claiming all of them resume at that time.
4. A quota-held step whose routing rule has a fallback chain continues on the next connected model through the existing `planModelFallback` path, the thread keeps `已换备用模型：… 改用 … 继续运行。`, and the `model_fallback` notification fires; only a step with nothing left in the chain waits.
5. An event turn's Reply language comes from the recent human messages of the conversation, skipping Cairn's own task-request envelope and the task's quoted text, so a Chinese conversation keeps Chinese after an English task event. Interactive turns keep the language of the user's latest message.

Behaviour that stays as it is: a quota notice that arrives while the run was still going (the runtime's own error event) keeps its current circuit breaker, and now reads the same provider-stated resume time; a failed task with no fallback keeps today's waiting_quota; the probe sweep, `立即重试` and stop button are untouched; the board banner keeps one line per lane. A scheduled retry on another day now shows its date in the same form as the quota row.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The quota notice names a Chinese calendar date 7 days ahead | Hold until that date, read as Beijing time; row reads `等待额度 · 12月5日 04:20 恢复` | `packages/shared/test/task-failure.test.ts` | this change |
| A January date stated in late December | Read as the next year rather than dropped | `packages/shared/test/task-failure.test.ts` | this change |
| A runtime error carries a quota notice with no resume time | Hold with today's exponential probe, row reads `等待额度 · 恢复后自动继续` | `apps/server/test/quota-wait.test.ts` (W8), `apps/web/test/quota-resume-copy.test.ts` | this change |
| The stated date is beyond the 31-day cap | Hold keeps the exponential probe instead of claiming a date it cannot reach | `packages/shared/test/task-failure.test.ts` | this change |
| The run ends with a normal answer, a report that mentions quota, or a short answer about balances, limits or quota | No hold: unchanged success path, no `等待额度` | `apps/daemon/test/step-spoken-quota.test.ts` | this change |
| The run wrote text, called tools or changed files before quoting the notice | Hold: earlier output does not disqualify the notice, and the changes are preserved for the resumed run | `apps/daemon/test/runner-quota-breaker.test.ts` (Q8–Q11), `apps/daemon/test/step-finish-spoken-quota.test.ts` | 2026-11-29 follow-up |
| A quota-held step has a second connected model | Step re-queued on it, thread note names both models, `model_fallback` notification | `apps/server/test/model-fallback.test.ts` (X1, X1b) | this change |
| A quota-held step's chain is exhausted | Step stays `waiting_quota`, row reads the resume time, `立即重试` still offered | `apps/server/test/model-fallback.test.ts` (X2, existing), `apps/server/test/tier-routing.test.ts` (existing) | this change |
| An English task request lands in a Chinese conversation (event turn) | Coordinator replies in Chinese | `apps/server/test/coordinator-reply-language.test.ts` | this change |
| The conversation's last message is itself English | Generic language line kept; the model answers in the message's language | `apps/server/test/coordinator-reply-language.test.ts` | this change |
| Probe time falls on a later day / same day | Date prefix only on another day (`12月5日 04:20` vs `07:52`), in the UI language, on the quota row and on a scheduled retry | `apps/web/test/quota-resume-copy.test.ts`, `apps/web/test/retry-waiting-ui.test.ts` | this change |
| Several lanes wait at once | The banner names the earliest resume instead of claiming all resume at that time | `apps/web/test/quota-banner-copy.test.ts` | this change |
| `立即重试` is pressed during a multi-day hold | The step is released at once and the task re-runs immediately | `apps/server/test/tier-routing.test.ts` (existing) | this change |
| Old daemon (no spoken-quota detection) talks to a new server | Nothing changes: the old "not delivered" question path still works | `apps/server/test/quota-wait.test.ts` (W1, existing) | this change |
| A task is stopped or archived while waiting | Existing stop/archive paths win; no wait is re-applied | `apps/server/test/quota-wait.test.ts` (W6, existing) | this change |

## Out of scope

- A provider-quota calendar per account (which provider is out until when, across tasks) — the board banner keeps its per-lane line.
- Auto-retry scheduling for a quota-held step on a different machine; the fallback chain is the takeover mechanism.
- Rewriting the Coordinator system prompt; the language comes from the turn data.
- A provider adapter that reports quota as a typed runtime error; the spoken notice is what Doubao emits today.

## Follow-up, 2026-11-29

The first version only read a quota notice when it was the run's only assistant text, so a run that printed a line before the notice fell through to the "not delivered" question. Detection now reads the run's last assistant text and looks for the notice anywhere in it, so a quota-out after text, read-only tool calls or changed files parks the step; the notice must still be short, free of headings and state a resume time, so a delivered report or an ordinary answer about quotas is not a hold.

## Review

- Verdict: CONCERNS
- Plan-SHA256: 9140d5e2c8c5cf3a15363b7b24e1712d29af9e23d23753d5152f12ab4fe50f7e
- Author-Model: gpt-6.2-sol
- Reviewer: pi (fresh context, low effort)
- Reviewer-Model: anthropic/claude-opus-5-5
- Findings: 8 should-fix (detection false positives, missing diff guard, missing wiring test, hollow plan rows, timezone and year rollover, Chinese date in the English UI, pre-filled Review block) and 4 notes; all should-fix findings fixed in this change.
- Fix-check: PASS
- Fix-check-Plan-SHA256: 9140d5e2c8c5cf3a15363b7b24e1712d29af9e23d23753d5152f12ab4fe50f7e
