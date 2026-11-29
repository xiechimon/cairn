# Away truth: human presence, an honest WeChat refusal, and a second channel — plan, 2026-11-29

Owner report (lane wP6 evidence, `~/Pictures/cairn-review/wechat-dedupe/`): three ways an away
notice never reaches the phone.

1. A browser that only holds a page open counts as "the user is looking", so a lane's headless
   Chromium run against production suppressed notifications.
2. The desktop app open on a Mac idle for 100 minutes (`HIDIdleTime` ~5987 s) still suppressed
   notifications, while `user.lastDesktopActiveAt` stayed frozen at 20:48Z. A page that reports
   `systemIdleSec: 0` (or a web fallback that measures idle from its own load) can stay "active"
   forever, because `focused` alone creates presence and a missing OS idle value became `0`.
3. Every WeChat send since 20:57Z failed as `im send refused (permanent)` with the connection
   showing `ready`; the same content reached Telegram only when WeChat happened to be offline.
   The platform answer was discarded (`ret -2`, `errmsg: "prepare failed"` — measured with the
   stored context token on 2026-11-29), the user saw only a generic "last reply failed" line, and
   no other connected channel was tried.

## User scenario

Someone installs Cairn today, pairs WeChat and Telegram in Settings → Chat apps, and starts a
task from the Mac. When the task reaches review while they are in the kitchen, Cairn must buzz
the phone once. Getting there requires no new account, key or setting: the desktop app already
reports OS idle time, the web app already knows whether a person has touched the page, and the
IM connectors already exist. What must be true instead is that "present" means a human, not a
live socket:

- **First-time user, desktop app open and untouched for 20 minutes**: the notice goes to the
  phone. Today it is silently marked `suppressed`.
- **A verification lane opens a headless page**: nothing about it changes notification routing.
  Today it suppresses the owner's notices.
- **WeChat stops accepting replies**: the Settings row says, in Chinese, that the WeChat reply
  window is closed and that sending Cairn one message in WeChat restores it; the notice itself
  arrives on Telegram or Slack instead of disappearing.
- **Failure it must survive**: two desktops, a locked screen, an old browser tab, a page reload, a
  notification the user reads while a channel is refusing, and a notification with no second
  channel connected. None of these may lose the notice silently; when nothing can deliver it,
  Settings names why. A crash in the middle of a send keeps the existing at-most-once rule (the
  in-flight effect is not resent after restart), and the Settings reason lives on the running
  server, so it reappears at the next refusal after a restart.

## Scope

1. **Presence means a human at an active client.** A stored client counts only while it is
   unlocked and its reported idle time is under the 10-minute window. `focused` selects *where*
   the person is (read/suppress/banner), never *whether* they are present.
2. **Web idle comes from real input.** The page reports seconds since its last real input, focus
   or visibility change — never since page load. A page that mounted and sat untouched reports
   an idle time past the window from the first heartbeat.
3. **Desktop idle is the OS value or nothing.** A desktop client that does not report a finite
   `systemIdleSec` is treated as present never; a missing value still never becomes `0`.
4. **Automation never counts.** The web client stops sending presence when `navigator.webdriver`
   is true (or `window.__cairnAutomation` is set); the server ignores any presence body carrying
   `automation: true`, stores nothing for it and never reconciles against it. The boundary is
   standard automation: the server must trust what a page reports about itself, so a driver that
   deliberately forges human input (clearing `navigator.webdriver` and moving the pointer) is out
   of scope — the same driver could simulate a real user on any product.
5. **One definition for every reader.** Notification routing (`read`, `suppressed`, `desktop`,
   web banner, `away`, `pending_away`), `pushToUserSafely`'s viewing check and mail's
   `isDesktopActive` all use that single predicate. The unused legacy thread-presence path
   (`POST /api/teams/:id/presence` with `todoId`/`tabId`) is removed with its last two callers
   (the dead `startThreadPresence` and the `legacy:` branches in the router).
6. **A refused reply names its reason.** WeChat send answers are classified: `ret -2` /
   `prepare failed` becomes `wechat-needs-inbound`, any other non-zero answer becomes
   `platform-refused`, and an auth refusal keeps its existing `expired` status. The mapping is
   inferred (marked as inferred in the report) from the platform's own answer — measured on production
   with the stored context token — plus upstream reports that a fresh inbound restores sending;
   the classification never invents a TTL. The reason code and the raw platform text live on the
   running server's connection record (the same place `lastSendError` lives today), are cleared by
   the next successful send or a reconnect, and are shown in the Settings row as plain Chinese
   with the action to take.
7. **An undelivered notice moves to the next connected channel.** When the chosen ready channel
   cannot deliver an *away notice* (refused, dropped, offline or attempts exhausted), the same
   notice is tried on the next ready, live channel with a paired contact, and the notification
   row records the channel that delivered it. The notice's `readAt` is rechecked before that
   handoff, so a person who reads it during the first refusal gets no second copy. A turn reply
   stays on its origin channel.
8. **Unchanged:** the 60 s screen-lock grace and 10 min desktop-offline grace, notification
   types and dedupe, pending-away reconciliation, the pairing rules, and every other IM message.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Browser page mounts and nobody touches it | Not present; the notice goes to IM/phone | `apps/web/test/thread-presence.test.ts` | this change |
| A Playwright/Puppeteer page (or `__cairnAutomation`) is open | No presence is posted; routing untouched | `apps/web/test/thread-presence.test.ts` | this change |
| A client posts `automation: true` | Body accepted but ignored: no entry, no reconcile | `apps/server/test/notify-once.test.ts` | this change |
| Desktop app open, OS idle 5987 s, window focused | `away`; notice sent; `lastDesktopActiveAt` not refreshed | `apps/server/test/notify-once.test.ts` | this change |
| Desktop bridge reports no idle value | Reported idle is past the window, never 0 | `apps/web/test/thread-presence.test.ts` | this change |
| An old tab still posts `{todoId, tabId}` | 400, no presence recorded, notifications unaffected | `apps/server/test/notify-once.test.ts` | this change |
| Two clients: one automation, one real focused desktop | The real one decides (`read`) | `apps/server/test/notify-once.test.ts` | this change |
| The user reads the notice while the first channel refuses | No copy reaches the second channel | `apps/server/test/im-core.test.ts` | this change |
| A refused turn reply with a second channel ready | Stays failed on its origin channel | `apps/server/test/im-core.test.ts` | this change |
| WeChat answers `ret -2 prepare failed` | Permanent, reason `wechat-needs-inbound`, one attempt | `apps/server/test/im-wechat.test.ts` | this change |
| WeChat answers another non-zero code | Permanent, reason `platform-refused`, code kept in the raw text | `apps/server/test/im-wechat.test.ts` | this change |
| WeChat refuses an away notice while Telegram is ready | One notice on Telegram; WeChat gets no delivered row (the existing at-least-once caveat for a reply lost after the platform accepted it is unchanged) | `apps/server/test/im-core.test.ts` | this change |
| Every connected channel refuses | Effect failed; Settings still names the reason | `apps/server/test/im-core.test.ts` | this change |
| Next send succeeds / user reconnects | Stored reason cleared | `apps/server/test/im-core.test.ts` | this change |
| Normal turn reply on WeChat is refused | Stays failed on its origin channel, never retargeted | `apps/server/test/im-core.test.ts` | this change |
| Settings row after a WeChat refusal | Chinese sentence naming the closed reply window and the action | `apps/web/test/im-send-error.test.ts` | this change |
| The settings row actually renders that sentence | The WeChat row shows the sentence in the English UI | `apps/web/e2e/settings-im.spec.ts` | this change |
| Axis: reader/writer of `lastDesktopActiveAt` | Only `recordClientPresence` writes it, only an unlocked notifiable desktop under the window; `evaluatePresenceRouting`/`isDesktopActive` read it for the offline grace | `apps/server/test/notify-once.test.ts` | this change |
| Axis: reader/writer of the live send failure | `deliverOnce` writes/clears the in-memory entry; `recordOf` reads it into the API record; reconnect clears it | `apps/server/test/im-core.test.ts` | this change |
| Axis: reader/writer of `im-send` effects | `sendAwayNotice`/`enqueueSend` write; the effect handler now falls back before failing; cancellation by `notificationId` still applies | `apps/server/test/im-core.test.ts` | this change |

## Out of scope

- A web-push fallback after every IM channel refuses (the owner asked for the next connected
  channel; Settings names the failure).
- Restart durability of an in-flight send: the existing at-most-once effect policy stands, and a
  refused send's reason is rebuilt on the next refusal rather than persisted.
- Trust in the client's own self-report: the OS idle value is genuine on the desktop because the
  shell reads `powerMonitor`, but a page that forges input events is indistinguishable from a
  person.
- A hardcoded WeChat reply TTL: upstream reports disagree (2 min to 15 h), so the platform's own
  refusal is the signal; no timer is invented.
- Per-contact WeChat advice: the connection's paired contact is the person the action speaks to;
  a connection with several paired contacts shows the same sentence for all of them.
- Per-platform refusal copy beyond WeChat's reply window; other platforms keep the generic
  "platform refused this message" sentence with the raw text in the tooltip.
- iMessage adapter work, pairing changes, and notification type/dedupe changes.

## Review

No model review was run: the owner's rule of 2026-11-29 forbids model reviews for this change and
retires this gate. The findings of the review that ran before that rule were addressed in this
change: the restart/at-most-once overclaim is scoped, the automation trust boundary is stated, the
WeChat causality is marked inferred, the notice's `readAt` is rechecked before the channel
handoff, and the missing combination, reply-retarget, activity and settings-row tests were added.
