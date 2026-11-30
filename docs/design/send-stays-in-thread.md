# A sent message stays in the thread — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A send timeout, a dropped connection or a bare gateway 5xx keeps the outbox entry `sending` and resends it inside its conversation lane with the same client message id, backing off from 0.5 s to 10 s and retrying at once when the stream reconnects; later sends in that conversation wait behind it. A resend the server reports as withdrawn from the queue drops the bubble silently. | Server idempotency, which already dedupes by client message id. | `apps/web/src/chief/outbox.ts`, `apps/web/src/board/task-outbox.ts`, `apps/web/src/board/task-delivery.ts`, `apps/web/src/board/use-thread-chat.ts` | `apps/web/test/chief-outbox.test.ts`, `apps/web/test/outbox-persist-lanes.test.ts` |
| 2 | A permanently rejected send stays in the Coordinator or task thread as "Not sent · Retry": one press resends the same entry under its key, and Withdraw takes it out of the thread and puts its words back in the composer. No toast and no automatic hand-back to the composer. The retired hand-back machinery (returned rows, late-arrival reporting, key reuse) is deleted. | Editing a failed message in place. | `apps/web/src/components/chat/unsent-send-retry.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/detail/transcript.tsx`, `apps/web/src/detail/transcript-column.tsx`, `apps/web/src/board/side-chat.tsx`, `apps/web/src/chief/use-chief-surface.ts`, `apps/web/src/lib/error-copy.ts`, `apps/web/src/lib/send-errors.ts` | `apps/web/test/chief-outbox.test.ts`, `apps/web/e2e/send-stays-in-thread.spec.ts` |
| 3 | While the app cannot reach the server it shows one "Cannot connect to the server" line with "Retrying on its own. Unsent messages go out once the connection is back."; machines, runners, tasks and the Coordinator status mark keep their last known state, and nothing is marked offline from the app's own connection. | A machine the server itself reports offline, which keeps its badge. | `apps/web/src/chief/chief-outage-banner.tsx`, `apps/web/src/chief/status-mark.ts`, `apps/web/src/chief/chief-status-mark.tsx`, `apps/web/src/board/machines-panel.tsx`, `apps/web/src/api/provider.tsx` | `apps/web/test/connection-state.test.ts`, `apps/web/e2e/send-stays-in-thread.spec.ts` |
| 4 | Stream-ticket resolution, the WebSocket handshake, the stream silence watchdog (30 s, server pings every 10 s) and the session probe tolerate a 5–9 s round trip. | Server timeouts. | `apps/web/src/api/sse-connection.ts`, `apps/web/src/api/auth.ts` | `apps/web/test/sse-connection-slow.test.ts` |
| 5 | A message sent while the Coordinator is replying, and read only by the next turn, reloads below the reply it interrupted: the claim restamps its `createdAt` to the claim time and keeps the typed time in `typedAt`. | Backfilling rows already stored out of order. | `apps/server/src/services/coordinator-steps.ts` | `apps/server/test/chief-queue-steer-stop.test.ts` |

## User scenario

A newcomer installs Cairn today and types to the Coordinator from a laptop on a train. They need no account, key or setting for this: unsent messages sit in the browser's own storage (IndexedDB) until the server stores them. They press Enter; the message appears in the thread at once, marked "Sending", and the composer empties. The train enters a tunnel. The bubble stays where it is, one "Cannot connect to the server" line above the composer says the app is retrying on its own, and the machine list still shows every computer as it was. When the tunnel ends the app sends the same message again under the id it already used, the server stores it once, and the "Sending" mark goes away. Nothing asks them to check whether it arrived and the words never jump back into the composer. Only if the server refuses the message for good (for example it is empty after trimming) does the bubble say "Not sent · Retry": one press sends it again, or Withdraw takes it back into the composer for editing.

Why: the owner saw slow sends bounce back into the composer with a toast asking him to check, saw every machine marked offline when only his own connection had dropped, and saw an interjected message jump above the reply it interrupted after a reload (owner decision, asks.md 436: no offline marks; show a hint that it retries on its own, with exponential backoff).

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| Send takes 7 s | "Sending" bubble, empty composer, no connection line | Waits for the response | 7 s, nothing extra |
| Response lost or timed out | Bubble stays "Sending" | Resends under the same id with backoff; immediately on reconnect | Until the server answers; one stored row |
| Server down for minutes | One "Cannot connect to the server" line with the retry hint; machines unchanged | Retries the stream and the send | Until the server is back |
| Page reloaded while sending | Bubble comes back "Sending" | Resends under the stored id; after 10 minutes it is shown "Not sent · Retry" instead | None |
| Permanent rejection | "Not sent · Retry" under the bubble, Withdraw on hover | Keeps the entry until retry or withdraw | One press |
| Interjection, then reload | user, reply, user | Claim time orders the row | None |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Send request takes 7 s on a slow but working connection | The bubble stays "Sending", no connection line appears, and the message lands once. | `apps/web/e2e/send-stays-in-thread.spec.ts` | this change |
| Stream ticket takes 7 s | No "Cannot connect to the server" line appears. | `apps/web/test/sse-connection-slow.test.ts` | this change |
| Send response is lost (connection reset) | The bubble stays pending, the client resends under the same id, no toast appears and the composer stays empty. | `apps/web/e2e/send-stays-in-thread.spec.ts` | this change |
| Send times out after the outbox deadline | The entry stays `sending`, is resent under its key, and the next send in that conversation waits behind it. | `apps/web/test/outbox-persist-lanes.test.ts` | this change |
| Resend reports the queued message was withdrawn | The bubble leaves the thread with no failure notice. | `apps/web/test/chief-outbox.test.ts` | this change |
| Permanent rejection (4xx validation or a 500) | The bubble stays as "Not sent · Retry", the composer stays empty, no toast; one press resends the same entry. | `apps/web/e2e/send-stays-in-thread.spec.ts`, `apps/web/e2e/composer-wire-reject.spec.ts` | this change |
| Withdraw an unsent message | It leaves the thread, its words return to the composer, and it does not come back after a reload. | `apps/web/test/chief-outbox.test.ts`, `apps/web/e2e/send-stays-in-thread.spec.ts` | this change |
| Task reply refused after the task view was closed | No toast; reopening the task shows the bubble with "Not sent · Retry". | `apps/web/e2e/detail-composer-queue-stop.spec.ts` | this change |
| Task-thread send rejected while a turn runs | The task bubble stays as "Not sent · Retry" and retries in place. | `apps/web/e2e/task-send-dead-turn.spec.ts` | this change |
| A row stored by the retired hand-back is found on load | It is dropped and never resent. | `apps/web/test/chief-outbox.test.ts` | this change |
| The app loses the server while three machines are online | Exactly one "Cannot connect to the server" line with the retry hint; all three machine dots stay online. | `apps/web/test/connection-state.test.ts`, `apps/web/e2e/send-stays-in-thread.spec.ts` | this change |
| Interjection during a reply, then reload | The thread reads user, reply, user. | `apps/server/test/chief-queue-steer-stop.test.ts` | this change |
| Page reloads while a message is still sending | The message comes back as "Sending" and is resent under its stored id. | `apps/web/e2e/chief-send-retry.spec.ts` | this change |
