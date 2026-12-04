# Scheduled reports arrive as asked — plan, 2026-12-04

On 2026-12-04 the owner asked his Coordinator for a daily report at 08:00 in an exact format (first line `Daily brief - <date>`, exactly three `<headline> (<source>)` bullets, last line `Sources: <n>`). It never arrived as asked. `eval/self-use/digest.ts` (scenario 2 of `self-use-acceptance-evals.md`) reproduces the journey on Haiku 5.5.

Causes:

1. A scheduled firing was assembled as if the owner had just typed the schedule's text into a live chat. The step is a `trigger: 'user'` turn, so it gets the interactive contract: the system prompt's rule to say what is happening before the first tool call, and "choose a reasonable default and say what you chose". The only scheduled-run note was the Reflect monitoring policy (stay quiet when tasks are healthy), which says nothing about a deliverable, and the in-server runtime marked the turn interactive, so silent tool calls drew a "tell the user what you are checking" reminder. The model did what that contract asks: it wrote a narration line before the tools ("I'll read the page again for today's brief.") and a trailing note explaining its choices after `Sources: 3`.
2. Every assistant text block, including one written beside a tool call, is mirrored into the thread as a message of its own. A wording change alone still let a narration line through in about one firing in ten.
3. `schedule_todo` and `set_wake` took the time as epoch milliseconds, so the model had to do date arithmetic. Haiku got it wrong in a third of the runs (a daily brief at 00:00, 06:13, 08:20 or 10:00 instead of 08:00); once it retried three times, gave up and told the owner to create the schedule himself. In the creating turn it also sometimes asked which headlines to include, marking its own safe answer as recommended, and stopped without a schedule.

OpenBot (`src/backend/agent/delivery-content.ts` at 9aaa8a70) frames every routine run with product text: nobody answers during the run, do the whole task in this turn, and a requested message is written as the final answer, which the product shows to the user. Its routine schedules take local `HH:mm` clock times (`src/backend/routine-tool-schema.ts`). This change gives Cairn's scheduled firing the same framing in its existing turn note, posts only the firing's final reply, and has both Coordinator time tools take local clock times through the parser provider schedules already use (`parseScheduleAt`), instead of adding a delivery tool or a new message class.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The turn note of a scheduled Coordinator firing says the user is not waiting, overrides the speak-before-tools rule, asks for the work to be redone with fresh reads, makes the final reply the deliverable alone in the requested format, and keeps the check-in branch (`schedule_no_update`, one `notify_user`) | The static Coordinator system prompt, schedule persistence, todo (task) schedules, `eval/**` | `apps/server/src/services/coordinator-steps.ts` | `apps/server/test/coordinator/scheduled-run-turn.test.ts` |
| 2 | A scheduled firing is not an interactive turn: the runtime asks the server whether the step is a scheduled run and sends no "tell the user what you are checking" reminder into it | The relay guard for runner Coordinators (already exempts scheduled steps), interjection reminders for owner messages sent mid-turn | `apps/server/src/coordinator/runtime/machine-api.ts`, `apps/server/src/coordinator/server-api.ts`, `apps/server/src/coordinator/runtime/turn.ts` | `apps/server/test/coordinator/scheduled-run-turn.test.ts` |
| 3 | In a scheduled firing only the final reply reaches the thread: text written beside a tool call is not posted, live text is not streamed, and when the last text of the turn was written beside a tool call with nothing after it, that text is posted at the end. The mirror and the post-turn replay share one row rule | Typed turns, task threads, runner Coordinators, the durable conversation (the model still sees its own text) | `apps/server/src/coordinator/runtime/mirror.ts`, `apps/server/src/coordinator/runtime/input-replay.ts` | `apps/server/test/coordinator/scheduled-run-turn.test.ts` |
| 4 | `schedule_todo.at` and `set_wake.at` are local clock times (`YYYY-MM-DDTHH:mm`) in the schedule or Coordinator timezone, parsed by the shared `parseScheduleAt`; a number is refused with the expected format | The schedule HTTP API and the Schedules page, which keep epoch milliseconds; provider schedule conversion | `packages/shared/src/protocol/chief-tools.ts`, `apps/server/src/services/chief-tools.ts` | `apps/server/test/chief-schedule-exact-minute.test.ts` |
| 5 | `ask_user` says that how to carry out a clear request (such as which items to include when a page has more or fewer than asked) is the Coordinator's call: pick the recommended option, carry on, say what was chosen | The `<asking>` system prompt section, which already says this; question cards for real decisions | `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/coordinator/responsiveness.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator, in Chinese, for a daily brief at 08:00 with a fixed three-bullet format and a page to read. The Coordinator reads the page, creates a daily schedule at 08:00 in their timezone in the same turn without asking which headlines to use, and says what it chose. At 08:00 the thread gains exactly one new message: the brief, first line `Daily brief - <date>`, three `<headline> (<source>)` lines built from that morning's page, last line `Sources: 3`, with no "I'll fetch the page now" line before it and no note after it. A schedule that checks on tasks still finishes silently when nothing needs the owner. No account, key or setting is added; when the page cannot be read, the firing posts one line saying what failed.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A scheduled firing asks for a report in a fixed format | The model is told the reply is the deliverable alone, in that format, with fresh reads and no text around the tools | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | this change |
| The same thread's typed turns | Typed turns get no scheduled note, keep the speak-before-tools rule, and still show narration written beside a tool call | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | this change |
| A scheduled firing runs four tools without text | No silence reminder is injected; a typed turn with the same tools still gets one | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | this change |
| A scheduled firing writes a narration line beside a tool call, then the brief | The thread shows only the brief | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | this change |
| A scheduled firing writes the brief beside its last tool call and ends without more text | The brief still appears, once; the earlier narration does not | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | this change |
| The owner asks for a daily brief at 8 and a check-back at 15:30 | The schedule's cron is `0 8 * * *` in their timezone and the wake fires at 15:30 there; an epoch number is refused with the expected format | `apps/server/test/chief-schedule-exact-minute.test.ts` | this change |
| The creating turn finds more or fewer sourced items than the format asks for | The Coordinator picks the option it would recommend, creates the schedule and says what it chose | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| A scheduled check-in with nothing actionable | `schedule_no_update`, no text, no notification (unchanged wording kept in the note) | `apps/server/test/reflect-silence.test.ts` | later: unchanged behavior |
| A Coordinator on a runner (relay path) runs a scheduled firing | Same turn note; the relay guard already skips scheduled steps; its narration is posted by the runner's own transcript stream | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | later: runner Coordinators post rows through the daemon stream |
| The page cannot be read at firing time | One line saying what failed (prompt contract only; the digest eval does not break the page) | `apps/server/test/coordinator/scheduled-run-turn.test.ts` | later: a failing-page case in the self-use digest eval |

## Real-model verification

`eval/self-use/digest.ts` from `eval/` on Anthropic `claude-haiku-5-5` (the eval's assigned Coordinator model): the 12-04 request in Chinese, a real `createScheduler` on a virtual clock, two firings on two later days, a real daemon with the managed browser, and a deterministic grader reading the schedule row, the thread's assistant messages per firing and the request log of the page server.

Results are recorded in the commit's `Real-Model-Verify` trailer.
