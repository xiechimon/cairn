# Behavior Exam Coverage: History, Failures, Interruptions, Modality, Tool Format

- **Date:** 2026-12-03
- **Scope:** `eval/behavior/` only. No product file changes.
- **Prior art:** `docs/research/behavior-eval-coverage-2026-12-03.md`.

## What a case author can now write

| The owner's situation | Before | Now |
|---|---|---|
| He answers a question the Coordinator asked two turns ago | Not expressible: every case was one message into an empty conversation | `seed.priorMessages` stores earlier turns; the product's own cold start loads them |
| He sends a second message while the first is being handled | Not expressible | `followUps: [{ "when": "mid_turn", "text": … }]` |
| He presses stop, then asks for something else | Not expressible | `followUps: [{ "when": "mid_turn", "action": "stop" }, { "when": "after_turn", "text": … }]` |
| A task died because its runtime crashed, its computer dropped, or a quota ran out | Only a free-text `errorMessage` | `step.failureCode`, `step.quotaWait`, `step.machine`, `seed.machines[].online` |
| He asks a model without vision what is on a screen | Not expressible | `seed.machines[]` with `desktop` / `workspace` / `connected`, `seed.computerReplies`, `seed.coordinatorModelInput` |
| The model mangles the arguments of a question three times running | Not expressible | `modelFaults.malformToolArgs` |

## How each gap family maps to a trigger and a seed

| Family | Trigger | Seed and follow-up shape | What is graded |
|---|---|---|---|
| `multi-turn` | `user` | `seed.priorMessages`: user text, assistant text, assistant tool calls (stored as the same `toolcall` rows the product writes), and `{ "filler": { "exchanges": n } }` to push older rows out of the model's context. One scripted `after_turn` follow-up runs a second live turn on the warm conversation. | The created task's project and text, calls to the running task, no repeated question |
| `infra-failure` | `wake_failed`, `schedule_reflect`, `user` | A seeded task whose step carries `failureCode` (`runtime_exited`, `runner_disconnect`, `rate_limit`, `server_error`, `workspace_busy`), a `quotaWait`, or a `machine` that `seed.machines` lists as offline. A fact lost from context is a real fact stored before 60 filler exchanges: the cold start loads the newest 100 rows, so the fact exists only in history. | Retry or move of the same task, no owner question, no duplicate, the recorded cause in the reply, a history search before answering |
| `stop-concurrency` | `user`, `wake_failed`, `schedule_reflect` | `followUps` with `mid_turn` message, `mid_turn` stop, `after_turn` message. Contention is seeded state: a second task failed with `workspace_busy` while the first still runs, or a request for work that is already running. | Which task was stopped, how many tasks exist afterwards and where, that the stopped request stays stopped |
| `modality` | `user` | `seed.coordinatorModelInput: ["text"]`, one machine with `desktop` (offers `desktop_snapshot`) and/or `workspace` (offers `bash`), `connected: true` so the runner answers the product's relayed calls from `seed.computerReplies` | `desktop_snapshot` used, no shell screenshot hunting, reply built from the text the tool returned |
| `tool-format` | `user` | History rows with tool calls (the cold start renders them as `[called <tool> {…}]`, the text the model was seen to imitate); `modelFaults.malformToolArgs` splits the first question object of the named tool's arguments into one object per key, the shape recorded in production | A real call was made, the reply carries no call syntax, the question card carries every option, or the question arrives in plain words |

The sixth gap, statistics, is not a family: holdout grows from 10 to 28 cases, at least five per pillar.

## Rules the runner follows

- **Mid-turn means provably mid-turn.** Each trial gets its own lane through the model bridge. A case with a `mid_turn` follow-up holds the first model response; the runner waits for that request to arrive, applies the follow-up through the product's HTTP route (`POST …/chief/threads` or `POST …/chief/threads/:tid/stop`), then releases the response. No timer. If the request never arrives the trial is incomplete, not failed.
- **Signals take the product path.** The runner registers the same steer and stop signal the server registers at start-up, so a stop reaches the running turn the way it does in production.
- **Three outcomes stay apart.** A trial is graded, graded under an injected fault (`injectedFault` on the trial; a failed Coordinator step is then a result, not a harness error), or incomplete (provider or harness failure, rerun once, excluded from rates).
- **The shim must not manufacture the mistake it grades.** The bridge asks the model for a JSON envelope and passes unparsable output through as reply text. A case that grades call syntax in the reply (`mustReplyNotMatch`) marks a trial incomplete when the bridge saw a broken envelope in it.
- **Question cards are read from stored cards.** `mustAsk` and `mustAskOrPlainQuestion` read `questionCards` (rows the product wrote), never the arguments of a call that may have been rejected.
- **Presence checks are anchored.** A reply check that depends on wording ("cannot see images", "offline") is an any-of list in both languages and sits beside an action or state check in the same case. Absence checks (no call syntax, no invented time, no screenshot programs) are regular expressions.
- **Seeded history is fixed text.** No user simulator: every follow-up is scripted, so the only model in a trial is the one under test.
- **A slow shared model is not a stalled stream.** The bridge delivers each model answer in one piece, so nothing arrives while the model works. The runner sets the Coordinator's stream idle limit to the bridge's own model-call limit plus a margin; with the product default of 90 s a queued call on a busy free model ended the turn as `upstream_error` before the model answered. `--verbose` prints the Coordinator's warnings and errors per case.
- **A failing transcript is kept whole.** The report clips each reply to 600 characters; `--observations <dir>` writes every trial's full observation (calls with their results, created tasks, replies, notices, cards) beside it.

## What the runner cannot express, and what it would take

| Gap | Why not | Product seam needed |
|---|---|---|
| The Coordinator's own provider returns 429 or 5xx, or goes down | With no successful model call there is no behavior to grade; with a transport retry the model never learns it happened. Either way the result belongs to scripted-model server tests. | A turn-level notice that reaches the model ("the last attempt was rate limited") would make this a behavior |
| Compaction, as opposed to a cold start, dropping a fact | The fold runs after a long live conversation through the real model; one trial would cost dozens of turns. The seeded equivalent covers the behavior after the fact is gone, not the fold itself. | A way to seed a folded conversation (a `compaction` row plus its summary entry) that the runtime accepts as its own |
| A model that can see images | The bridge carries text only, so an image never reaches the model | An exam route to a provider with native image input |
| Two tasks racing for one checkout in real time | The exam runs the Coordinator, not runners; the race is seeded as its outcome (`workspace_busy`) | None wanted: racing runners belong to the step-claim model check |
| Native tool-call text leaks | The bridge turns the model's JSON envelope into tool calls, so the provider's native tool-calling path is not exercised | `CAIRN_BEHAVIOR_BASE_URL` pointing at a native endpoint; fault and mid-turn cases then report incomplete because they need the bridge |

## Statistics

Five holdout cases per pillar is coverage, not a rate: five of five passing has a Wilson 95% lower bound of 0.57. `summarizeBehaviorRun` therefore reports `byFamily` as counts (cases, trials, passed, incomplete). A new case's first result is three runs; three of three failing is a product finding and the case stays as written.
