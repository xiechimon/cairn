# Self-use convergence — record, 2026-12-04

> **Superseded**: 2026-12-06 by [docs/design/oar-vnext-architecture-and-plan.md](oar-vnext-architecture-and-plan.md); the freeze decisions below are history and are not current instructions.

The owner's goal on 2026-12-04: Cairn reliable enough for his own daily use, with no more features until then. His words (translated): "it only has to get to where I can use it myself"; on what blocks him: "it gets stuck at every step" and "I added many features and many tools, but none of them was finished or closed the loop".

## Evidence (production, 2026-11-30 to 2026-12-04, read through `agent-passage` GETs)

- Task runs: 154, of which 45 done and 105 failed. 78 failures were one storm: three tasks retried 26–28 times each over 12 hours on a dead custom endpoint (`Connection error.`), because `b07c905530` (2026-11-30) removed every retry cap. 7 more were Devin `ACP initialize failed … Invalid params`, retried as an unknown error.
- Coordinator turns: 446, 28 failed. 24% of turns were mail or IM wakes.
- Step wait-to-start: p90 about 55 minutes. A GitHub lookup hold is not shown anywhere; a task whose step went back to pending still reads as running.

## Owner decisions

Asked as a numbered round on 2026-12-04; his reply (translated): "What does 3 mean? 4: no need to switch automatically, right? The user chose it. 7: switch everything to Sonnet 5.5 in anthropic-ultra. I agree with the rest."

| # | Decision | Status |
|---|---|---|
| 1 | Freeze new features until Phase 3 meets its exit bar: land only bug fixes and deletions. Lanes already running finish; no new feature lanes start. | Approved |
| 2 | Automatic retry gets a cap: the same cause three times in a row with no progress stops the task, which moves to Needs You with the cause, a retry action and the model picker. Configuration errors stop on the first failure. This reverses the "retry forever" rule of `quiet-retry-alignment.md`. | Approved |
| 3 | A child task's question appears directly in the owner's own conversation and in Needs You, instead of reaching the Coordinator first. He answers with one click and the same task continues; the Coordinator can see the question but never answers on his behalf. | Approved ("agree with all", 2026-12-04); plan in `worker-question-forward.md` |
| 4 | No automatic model switching: the model the user picked is the model that runs, and a failing model is shown to the user, who picks another. | Owner's answer |
| 5 | Remove agent test leftovers from production (archived test projects with their tasks and Coordinator threads), after a database snapshot. | Approved; done 2026-12-04 |
| 6 | Self-use acceptance is five scenarios (below); everything else is frozen. | Approved |
| 7 | The owner's own instance routes the Coordinator and tasks to `anthropic-ultra` / `claude-sonnet-5-5`. This is his setting, not a product default. | Done 2026-12-04 |
| 8 | The Phase 4 exit bar is an eval set, not three days of his real use. His words (translated): "Why accept over 3 consecutive days — can't an eval set replace it?"; then "For the eval, the Coordinator uses Haiku 5.5, and tasks use Sonnet 5.5."; and "Move the daily eval run to tw-dev." Later the same day, asked whether the eval Coordinator should move from Haiku 5.5 to Sonnet 5.5, the model his own Coordinator uses (Haiku passed the digest about 6 to 7 times in 8, Sonnet 10 of 10), he answered "Yes": the eval Coordinator and tasks both run Sonnet 5.5. Five real-model evals, one per acceptance scenario, each run weekly with 1 repetition (3 of 3 only for sign-off or to tell a flake from a failure; owner-approved schedule, 2026-12-04); his real use becomes monitoring through `scripts/ops/self-use-scorecard.mjs`, and each new failure class becomes a new eval case. Plan: `self-use-acceptance-evals.md`. The host move is a separate slice (`scripts/ops/eval-daily*`). | Approved 2026-12-04; plan awaiting review |

Out of scope while the freeze holds: new tools, new settings, new integrations, new pages, new model-routing modes.

## Acceptance scenarios

Each is an eval scenario of `self-use-acceptance-evals.md`, run weekly on an isolated real server with the real Coordinator and tasks on Sonnet 5.5 (row 8), against a fake external world (seeded mailbox, recording WeChat adapter, local job board and résumé). His real use is monitored through the scorecard.

1. Dispatch a code task that fixes Cairn and see it reach a landed commit.
2. A scheduled daily information digest arrives on time.
3. Ask the Coordinator to look something up in mail and get the answer.
4. Talk to the Coordinator in WeChat, both directions.
5. Have Cairn operate the owner's computer and browser (for example a job search on a recruiting site).

## Phases and exit bars

| Phase | Work | Exit bar (Phases 0 to 3 measured over three consecutive days of owner use; Phase 4 by the eval set) |
|---|---|---|
| 0 | Scorecard, freeze, production cleanup, model setting | Done when the scorecard reproduces the evidence numbers above |
| 1 | One task state machine: `self-use-task-state.md` | No task retries one cause more than three times in a row; every waiting task shows its reason; task run success at least 70% excluding the owner's own stops |
| 2 | Child questions and messages reach the owner (decision 3) | Every child question is visible in the owner's conversation and in Needs You within one minute |
| 3 | Coordinator reliability: failures shown with cause and actions, image input, wake ordering, a fixed tool set | Coordinator turn failure rate below 3% (baseline 6.3%) |
| 4 | The five acceptance scenarios as evals (`self-use-acceptance-evals.md`) | The five evals pass in the sign-off run on tw-dev: each scenario 3 of 3 repetitions, provider outages counted as infra and not as passes. A red weekly run (1 repetition) or a red scorecard reopens Phase 4. The scorecard keeps watching his real use; each new failure class becomes a new eval case |
| 5 | Self-improvement (Reflexion and RSI) rebuilt on the Phase 4 evals. The first loop, the exam and experiment harness and the experiment-policy seam were removed on 2026-12-04 | A candidate change to prompts, skills, routing or tool use is kept only when it beats the current harness on the five evals, with guards for delivery and owner interruptions; designed in its own plan after Phase 4 passes |
