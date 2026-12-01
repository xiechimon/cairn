# Coordinator composer without a stop button — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The Coordinator composer renders no stop control in any state; `Esc` in the field still stops a running turn or a started turn waiting to run again, and still no-ops when nothing is stoppable | The task thread composer keeps its stop square and confirm dialog; the queue, outage and held-message affordances keep their own controls | `apps/web/src/chief/composer-surface.tsx`, `apps/web/src/chief/chief-conversation.tsx` | `apps/web/e2e/chief-esc-stop.spec.ts` |
| 2 | The composer block reports the turn's active state in the DOM (`data-turn`), so the stale-deploy reload guard and the live probe read the turn state instead of the removed button | Activity stores, the status mark and the run log keep their current signals | `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/main.tsx`, `scripts/ops/agent-passage.mjs` | `apps/web/e2e/chief-esc-stop.spec.ts` |
| 3 | Composer geometry evidence measures the send box alone: one 28px box on the last line of the draft, no reserved stop slot | Reply bubbles, typing bubble and the task composer geometry stay as they are | `apps/web/e2e/chat-text-column.spec.ts`, `apps/web/e2e/no-layout-shift.spec.ts` | `apps/web/e2e/chat-text-column.spec.ts` |

## User scenario

Someone who installed Cairn today opens the home screen and sees the Coordinator's chat box. While the Coordinator is thinking, streaming or waiting to run again, that box shows only `+`, the draft and the send glyph: there is no square stop control to click, so nothing in the box can end a turn by accident. A newcomer stops a runaway answer by pressing `Esc` while typing in the box, which the tooltip-free composer already supports; with nothing running, `Esc` sends nothing and no request leaves the page. No account, key, payment or new setting is involved: the turn state lives in the existing conversation store, and the removed control asked nothing of the user. When the stop request fails, the same plain `停止失败，请重试。` toast appears and the draft stays in the field. Task threads, opened from a task, keep their stop square: a build that runs for minutes still has one visible way to stop it.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A turn is running or streaming | No stop control in the composer; `Esc` in the field stops the turn | `apps/web/e2e/chief-esc-stop.spec.ts` | this change |
| A system turn waits for a computer or for quota, nothing running | No stop control; `Esc` sends no request and deletes nothing | `apps/web/e2e/chief-esc-stop.spec.ts` | this change |
| A started turn waits to run again, or runs while a later message is held | No stop control; `Esc` stops the waiting turn or the held message | `apps/web/e2e/chief-esc-stop.spec.ts` | this change |
| The stop request fails (409 nothing to stop, 500) | One plain toast, no server text, the draft stays in the field | `apps/web/e2e/chief-esc-stop.spec.ts` | this change |
| A running turn blocks a stale-deploy reload | The composer block reports the active turn, so the page does not reload under the reply | `apps/web/e2e/chief-esc-stop.spec.ts` | this change |
| Narrow 390px composer with a long draft | Send keeps its 28px box centred on the last line; no empty 44px stop target sits beside it | `apps/web/e2e/chat-text-column.spec.ts` | this change |
