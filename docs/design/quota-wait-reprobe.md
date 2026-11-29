# A quota wait re-probes on a bounded cadence, never on the provider's guess — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A `quota` wait becomes due every minute, doubling to at most 30 minutes, whatever resume date the provider's notice states; the stated date stays the row's stored `probeAt` (its copy and its outer bound), while the cadence decides when the sweep releases it. The same rule releases a park whose stored `probeAt` is the provider's date weeks away, so the deployed fix frees the already-parked row by itself. | The banner copy, its date format and its placement; the `立即重试` control; the `claude_rate_limit` park refreshed from the machine's own rate windows; the fallback chain; rewriting stored rows in a migration. | `apps/server/src/services/quota-wait.ts` | `apps/server/test/quota-wait.test.ts` |
| 2 | A `capacity` wait keeps the provider's own retry-after as its probe time, capped at 31 days: a stated 429 window is not probed every minute, and only a notice without a time falls back to the doubling cadence. | Rate-limit reporting from the machine, the Claude rate windows, scheduled retries of a failed task. | `apps/server/src/services/quota-wait.ts` | `apps/server/test/quota-wait.test.ts` |

## User scenario

A user runs a task on a subscription model whose free quota just ran out. The provider's notice guesses a resume date days away (Doubao said `12月5日 04:20`), so the task row and the board banner repeat that date and nothing happens until it arrives — even though the user bought a plan or the provider reset early. The change keeps that date visible as what the provider said, but the task now probes the model on its own every minute, backing off to every half hour, so the wait ends within minutes of quota returning and the user does nothing. No new account, key or setting is needed: the probe is the parked step itself running once, and its first model call is what answers whether quota is back; a probe that still finds quota empty re-parks the task silently with the stated date kept. When the provider states no date, the row keeps its existing exponential probe.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The notice states a resume date seven days ahead | Row keeps `12月5日 04:20 恢复` as the provider's guess; the step re-probes after one minute and resumes when quota returns | `apps/server/test/quota-wait.test.ts` (W10) | this change |
| Quota stays empty across several probes | The gap doubles from one minute to thirty and stays there; the row keeps the stated date; re-probes never land later than the stated date | `apps/server/test/quota-wait.test.ts` (W11) | this change |
| A park written before the fix, its probeAt the provider's date weeks out | Released on the first sweep after deploy | `apps/server/test/quota-wait.test.ts` (W10) | this change |
| The notice states no resume date | The exponential probe is unchanged (one minute, doubling, thirty-minute cap) | `apps/server/test/quota-wait.test.ts` (W8, existing) | this change |
| The capacity park states a short retry-after | Probe no later than the stated retry-after | `apps/server/test/quota-wait.test.ts` (W4, existing) | this change |
| The capacity park states a 90-minute retry-after | Not probed after a minute; released at the stated retry-after | `apps/server/test/quota-wait.test.ts` (W12) | this change |
| The stated date is beyond the 31-day cap | Not claimed as a date; the exponential cadence carries the wait | `packages/shared/test/task-failure.test.ts` | later: quota wait state (2026-11-28) |
| A retired research task waits on quota | Stays dormant and is never claimed, whatever its probe time | `apps/server/test/quota-wait.test.ts` (existing dormant case) | this change |
| The task is stopped or archived while waiting | The existing stop path wins | `apps/server/test/quota-wait.test.ts` (W6, existing) | this change |

## Out of scope

- A per-account quota calendar, a quota API adapter for Doubao, or a dedicated probe request that is not the step itself: a Doubao model call is the only check the provider offers.
- The board banner's text, date format and placement: another lane owns its placement, and the `立即重试` action already exists on the row and the banner.
- The `claude_rate_limit` parks: they are refreshed from the machine's own rate-limit windows, not from a stored probe time.
