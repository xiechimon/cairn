# Composer notice card — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | One shared `ComposerNotice` card (icon in tone ink, semibold title, one visible sentence, optional copyable command line, button row, optional X dismiss); the setup prompt (no Runner, this computer offline, one or several other Runners offline) and the missing-model-source notice render through it; the missing-model-source card sits above a read-only composer instead of replacing it | Connection lost, outage, queue wait, failed turn and quota wait; in-conversation separator notices; whether `cairn start` installs a persistent service | `apps/web/src/components/chat/composer-notice.tsx`, `apps/web/src/board/setup-prompt.tsx`, `apps/web/src/board/home-c.tsx`, `docs/design/surfaces/conversation.md` | `apps/web/test/composer-notice-card.test.ts` |
| 2 | Connection lost, Coordinator outage, queue wait, failed turn and task quota wait render through `ComposerNotice`, and Escape inside a dismissable card dismisses it; the separator versions and their wrapper class are deleted | In-conversation separator notices; the transcript failed-turn marker | `apps/web/src/chief/chief-outage-banner.tsx`, `apps/web/src/chief/turn-failure.tsx`, `apps/web/src/board/quota-notice.tsx` | `apps/web/test/composer-notice-card.test.ts` |

## User scenario

A newcomer installs Cairn on a laptop, connects a model source, and asks the Coordinator for a task while the Runner on their studio Mac is asleep. Above the composer they see one card: `studio-mac 离线`, the sentence `studio-mac 开机登录并联网后会自动重新上线。长时间未上线时，在它上面运行这条命令。`, a mono line `$ cairn start` with `复制`, and `查看执行机`. They can still type to the Coordinator below it. They need no account beyond the Cairn one; when the Runner comes back the card leaves on its own. With no model source yet and an old conversation on screen, the card says `尚未接入模型来源` with one filled `接入模型来源` button, and the composer below is read-only under `接入模型来源后就能发消息`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| No Runner at all | Card `连接一台执行机`, a sentence saying tasks run on a Runner, outline `添加执行机` to the Runners settings, no command line | `apps/web/test/composer-notice-card.test.ts` | this change |
| One remote Runner offline | Card `<name> 离线`, one full sentence without backticks, a separate `$ cairn start` line with `复制`, outline `查看执行机` | `apps/web/test/composer-notice-card.test.ts` | this change |
| Several Runners offline | Card `N 台执行机都离线` with the same command line | `apps/web/test/composer-notice-card.test.ts` | this change |
| This computer's Runner offline in the desktop app | Card with `Cairn 会在这台电脑唤醒后自动重连。` and outline `重新连接` (spinner while reconnecting), or `更新 Cairn` when the app cannot reconnect | `apps/web/e2e/first-run-checklist.spec.ts` | this change |
| Missing model source with a conversation on screen | Card above a visible read-only composer, one filled `接入模型来源` linking to routing settings | `apps/web/test/composer-notice-card.test.ts` | this change |
| Dismissable card | X icon button named `收起` at the top right | `apps/web/test/composer-notice-card.test.ts` | this change |
| Connection lost, outage, queue wait, failed turn, quota wait | Same card with their own title, sentence and buttons; no separator row and no info tip | `apps/web/test/composer-notice-card.test.ts` | this change |
| Outage with no usable favorite model | Card sentence names the model and what happens to messages; outline `换模型` | `apps/web/test/composer-notice-card.test.ts` | this change |
| Failed turn with no run id | One filled retry, outline extras, `详情` opening the raw error inside the card, X named `收起` | `apps/web/test/composer-notice-card.test.ts` | this change |
| Failed turn with a run id, at 1440 and 390px | `详情` links to the run log; the raw error spans the card's text column; nothing overflows the card | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| Escape inside a dismissable card, or its X | The card hides; the transcript keeps its expandable marker | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| Task quota wait | Card titled with the lane and reset time; the sentence says the tasks wait in place, never that they resume by themselves | `apps/web/test/quota-notice.test.ts` | this change |
| Server unreachable while another notice is showing | Only the connection card shows, in the flow above the composer; the other notice returns after reconnecting | `apps/web/e2e/send-stays-in-thread.spec.ts` | this change |
| Several quota lanes in English | Lanes join with English punctuation | `apps/web/test/quota-notice.test.ts` | this change |
