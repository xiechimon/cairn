# Coordinator outage truth, instant retry and time separators — plan, 2026-11-29

Owner capture 2026-11-29 16:43 (desktop, Doubao DeepSeek V4.1 Flash, the mini runner).
Three defects in one lane, each landed on its own.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The outage banner on a Coordinator thread describes that thread's queue only, and it clears as soon as the Runner is back or the waiting turn is claimed, so it never says "offline" while the Runners page shows Online. | Banner copy and layout; the queue's blocked-reason taxonomy; ACP turn failures. | `apps/server/src/services/chief.ts`, `apps/web/src/api/sse-team-events.ts` | `apps/server/test/chief-outage-thread.test.ts`, `apps/web/test/sse-team-events.test.ts` |
| 2 | Pressing Retry paints a pending button and the new turn's working row in the same frame and starts the request immediately; the failed card leaves once the server accepts the retry. | Server rewind semantics; greeting retry; other failure-card actions. | `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/chief/turn-failure.tsx`, `apps/web/src/chief/use-chief-surface.ts`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/chief-turn-error.spec.ts` |
| 3 | A gap of more than 30 minutes between two visible messages always gets one time separator, on top of the existing day-change rule. | Separator copy and placement; grouping of consecutive bubbles in shorter gaps. | `apps/web/src/lib/message-time.ts` | `apps/web/test/time-dividers.test.ts` |

## User scenario

A newcomer opens the Coordinator on the desktop app while the machine that runs it restarts. The chat says the Runner is offline although the Runners page already shows it Online; a moment later the turn starts and fails, and pressing Retry appears to do nothing for a second. After this change the banner leaves the moment the Runner returns or the turn starts, the press shows a working row at once, and two messages 43 minutes apart are split by a "Today 16:42" line.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The Runner reconnects while a turn is still queued | The banner leaves on the presence event, before the turn is claimed | `apps/web/test/sse-team-events.test.ts` | this change |
| The queued turn is claimed while the banner is up | The banner leaves as soon as the step claims | `apps/web/test/sse-team-events.test.ts` | this change |
| A different Coordinator thread has a queued step | This thread's envelope reports no outage | `apps/server/test/chief-outage-thread.test.ts` | this change |
| Retry pressed twice quickly | The second press is ignored and one pending state stays | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| The retry request fails | The card stays and the toast says retrying failed | `apps/web/e2e/chief-turn-error.spec.ts` | later: follow-up |
| Gap is exactly 30 minutes / 30 minutes and 1 ms | No divider / one divider | `apps/web/test/time-dividers.test.ts` | this change |
| The gap crosses midnight | One divider with the day label, whatever the gap | `apps/web/test/time-dividers.test.ts` | this change |
