# Results go back where the work was asked — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | An IM message that arrives while a turn for the same chat is queued or running becomes its own queued turn; it is neither merged into the queued prompt nor steered into the running turn, so every message gets its own reply | Web steering and web queueing; IM messages from another chat or connection (already separate) | `apps/server/src/services/im/core.ts` | `apps/server/test/im-core.test.ts` |
| 2 | A task created in a turn opened by an IM message remembers that chat: every wake about that task (settle, failed, question, gate, blocked, hand-back) is bound to the chat, so `notify_user`, `ask_user` and the final reply of that wake reach it | Tasks created from the web or from wakes; changing which Coordinator thread a wake runs in | `apps/server/src/services/chief/steps.ts`, `apps/server/src/services/im/task-origin.ts` | `apps/server/test/im-task-return.test.ts` |
| 3 | A settle wake that ends without `notify_user` or `ask_user` posts its final reply as a notice, so the result is visible on the web, reaches an away owner and, for an IM-bound wake, reaches the chat | Other wakes (failed, question, gate, schedule) keep their #1784 silence: a failure already has its report row and `todo_failed` notification; an IM-bound failed wake still sends its final reply to the chat | `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/chief/steps.ts` | `apps/server/test/chief-settle-wake.test.ts` |
| 4 | An IM turn that already sent a notice and called no other tool afterwards sends no closing reply; the closing text is the same answer restated | Notices followed by real tool work, whose closing reply still goes out | `apps/server/src/services/im/core.ts` | `apps/server/test/im-core.test.ts` |
| 5 | The web conversation hides the closing assistant text of a turn when a plain notice came earlier in that turn with no tool call between them | Notices that carry a report, runtime-update or copy key; event turns (already hidden) | `apps/web/src/api/mappers.ts` | `apps/web/test/mappers-chief.test.ts` |
| 6 | Coordinator prompt: a project the user names for a piece of work gets that work through `create_todo`; a new task is described as arranged, not as queued; consecutive messages are each answered unless a later one explicitly replaces an earlier one | Tool schemas; any other prompt section | `apps/server/src/services/chief/prompts.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/coordinator-prompts.test.ts` |
| 7 | A task the main channel creates in a project leaves one line in that project's channel (when the channel exists), naming the task and that it came from the main channel; its later needs-you and done reports are mirrored there too | Creating a project channel that does not exist yet; project-channel tasks (they already mirror to main) | `apps/server/src/services/chief/wakes.ts`, `apps/server/src/services/coordinator-request.ts`, `packages/shared/src/i18n/server-notice.ts`, `apps/web/src/chief/chief-message-rows.tsx` (a mirror from the main channel is labelled Coordinator) | `apps/server/test/project-channel-copy.test.ts` |
| 8 | In the desktop chat header with the sidebar collapsed, the channel name is capped at the space left of the centred status mark, counting the header's own left inset (the Mac traffic-light inset included) | Other headers; the phone chrome | `apps/web/src/board/home-c.tsx`, `apps/web/src/styles/app.css` | `apps/web/e2e/chief-home-header-width.spec.ts` |
| 9 | `create_todo` (and `update_todo`) that cites a turn's own prompt row cites the owner messages that turn carried instead of failing, so a task asked for in WeChat is created from the WeChat words; a prompt row of a turn with no owner messages is still refused, now with the hint of which ids to cite | Citing other rows; synthetic or event prompt rows | `apps/server/src/services/coordinator-request.ts` | `apps/server/test/im-task-return.test.ts` |
| 10 | The IM turn preface tells the Coordinator the sender is waiting and the turn is not a background event, to be handled like any owner message (create a task, look things up); the `create_todo` description says a task runs with web access, a browser and the repository and is the way to do work the owner places in a named project | Other tool descriptions | `apps/server/src/services/im/core.ts`, `apps/server/src/services/im-transcript-backfill.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/im-core.test.ts`, `apps/server/test/chief-router-tools.test.ts` |

## User scenario

Someone has paired WeChat with Cairn and talks to it from the phone. They send "create a task in the Research project: find the latest Hermes Agent version and tell me when done" (in Chinese). The Coordinator answers in WeChat that it is arranged. A minute later the task finishes and the result arrives in the same WeChat chat, without opening the laptop; the web conversation shows the same result. If they send two messages in a row while the first is still being handled, each gets its own answer. Nothing needs configuring beyond the existing WeChat pairing. If the WeChat send fails, the existing send-failure reason in Settings names it and the web conversation still holds the result.

Measured before this change on production (2026-12-03, two rounds from the owner's phone): a second WeChat message sent while the first was being handled was answered and the first was never answered (2 of 2); a task created from WeChat finished, the Coordinator wrote the result as plain text without `notify_user`, and it reached neither WeChat nor the web (1 of 1); a one-line answer arrived twice (2 of 2); a lookup the owner placed "in the Research project" ran in the main channel and left no record in that project (1 of 1); the reply said "queued" (in Chinese).

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Second IM message while the first turn is running | Two replies, one per message, in order | `apps/server/test/im-core.test.ts` | this change |
| Second IM message while the first turn is still queued | Two queued turns, two replies | `apps/server/test/im-core.test.ts` | this change |
| IM message from another chat while a turn runs | Its own turn, as before | `apps/server/test/im-core.test.ts` | this change |
| Task created in an IM turn finishes | Wake turn bound to the chat; its notice reaches WeChat once | `apps/server/test/im-task-return.test.ts` | this change |
| Task created in an IM turn fails or asks a question | Failure line or question card reaches the same chat | `apps/server/test/im-task-return.test.ts` | this change |
| Task created on the web finishes | No IM binding; away routing unchanged | `apps/server/test/im-task-return.test.ts` | this change |
| Task created on the web that also quotes an earlier WeChat message finishes | No IM binding: a task is bound only when every owner message it cites came from WeChat | `apps/server/test/im-task-return.test.ts` | this change |
| WeChat message arrives while a bound task wake is queued | Its own turn; the wake prompt is untouched (only IM turns accept a photo's caption) | `apps/server/test/im-task-return.test.ts` | this change |
| A photo with no text, then its caption | The caption joins the photo's queued turn, the one merge kept, because a photo alone has no question to answer | `apps/server/test/im-core.test.ts` | this change |
| The Coordinator sends a notice and starts real work in the same model message, then answers | The notice and the answer both reach WeChat and both show on the web; work is judged from the notify_user call's own message time | `apps/web/test/mappers-chief.test.ts` | this change |
| The owner answers a card mid-turn and the Coordinator replies with text | The reply reaches WeChat; the restatement rule applies only after a plain notice | `apps/server/test/im-core.test.ts` | this change |
| A notice forwarded from a task (`watch:` provenance) is followed by Coordinator text | Both show on the web; only the Coordinator's own notices count as its reply | `apps/web/test/mappers-chief.test.ts` | this change |
| The IM connection was deleted before the task finished | No binding; the notice stays on the web | `apps/server/test/im-task-return.test.ts` | this change |
| The Coordinator cites the turn's prompt row when creating a task from WeChat | The task is created from the WeChat message | `apps/server/test/im-task-return.test.ts` | this change |
| Settle wake ends with text only | One notice with that text on the web; IM-bound wake sends it once | `apps/server/test/chief-settle-wake.test.ts` | this change |
| Settle wake already called `notify_user` | No second notice; closing narration not sent | `apps/server/test/chief-settle-wake.test.ts` | this change |
| Settle wake fails or is stopped | No promoted notice; the existing error row stays | `apps/server/test/chief-settle-wake.test.ts` | this change |
| A failed-task wake ends with text only | No notice and no notification, as before (#1784) | `apps/server/test/chief-settle-wake.test.ts` | this change |
| IM turn: notice then a restated closing reply | One WeChat message | `apps/server/test/im-core.test.ts` | this change |
| IM turn: acknowledgement notice, tool work, then the answer | Two WeChat messages, as before | `apps/server/test/im-core.test.ts` | this change |
| Web turn: notice then the same answer restated | One bubble | `apps/web/test/mappers-chief.test.ts` | this change |
| Web turn: notice, tool work, then the answer | Notice and answer both shown | `apps/web/test/mappers-chief.test.ts` | this change |
| Prompt stays within its size budget | `COORDINATOR_SYSTEM_PROMPT` ≤ 3,000 characters | `apps/server/test/coordinator-prompts.test.ts` | this change |
| Main channel creates a task in a project with an open channel | One line in that channel naming the task | `apps/server/test/project-channel-copy.test.ts` | this change |
| The project has no channel yet | No channel is created; nothing written | `apps/server/test/project-channel-copy.test.ts` | this change |
| The main-channel task finishes | Done line in the main channel and a mirror line in the project channel | `apps/server/test/project-channel-copy.test.ts` | this change |
| Real model, real phone | Owner repeats the two WeChat rounds after deploy; the real-model run `eval/self-use/wechat.ts` (which replaced `eval/im-delivery/run.ts`) covers the same four cases | `apps/server/test/im-task-return.test.ts` | later: production WeChat walk after landing |
| Desktop window with a wide tasks pane and the sidebar collapsed | The channel name truncates before the centred status mark; nothing overlaps | `apps/web/e2e/chief-home-header-width.spec.ts` | this change |

## Real-model verification

`eval/im-delivery/run.ts` (deleted 2026-12-04; its four cases live on in `eval/self-use/wechat.ts`) booted the server in process with the real Coordinator runtime, routed model calls to `opencode-go/deepseek-v4.1-flash` (the production Coordinator model) and connected a WeChat adapter that records what would be sent. Each case runs three times on the parent and on this change:

- `burst`: a summary request, then "1+1" while the first turn runs; both must be answered.
- `single`: "3+4"; exactly one WeChat message.
- `task-return`: a task requested from WeChat in Research (the built-in research project); after it settles, its result must reach WeChat once and be visible on the web, and the acknowledgement must not say "queued".
- `named-project`: a lookup placed in Research (the built-in research project) must create a task there.

The run's JSON report is the evidence for the `Real-Model-Verify` trailer.

Results on `opencode-go/deepseek-v4.1-flash`, 2026-12-03 (three trials per case):

| Case | Parent | This change |
|---|---|---|
| `burst` | 0/3 (the first message was never answered) | 3/3 |
| `single` | 3/3 | 3/3 |
| `task-return` | 0/3 | 2/3, then 1/3 after the prompt rewording |
| `named-project` | 0/3 | 1/3, then 2/3 after the prompt rewording |

The task cases are understated: the eval bridge ran the model inside opencode, which still offered its own `skill` and `call_tool` tools; the model called them, was denied, and told the owner its tools were unavailable. The bridge now turns those tools off (`tools: { '*': false }`); a rerun with it is pending the provider's weekly quota. The parent column for the task cases was measured before the eval learned that the Research project the owner names is the built-in research project, so it is an upper bound on the parent's failures, not a like-for-like rerun.
