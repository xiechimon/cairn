# Coordinator reliability (self-use Phase 3) — plan, 2026-12-04

Phase 3 of `self-use-convergence.md`: failures shown with cause and actions, image input, wake ordering, and a fixed tool set. Exit bar: Coordinator turn failure rate below 3% over three consecutive days of the owner's use, read from line 5 of `scripts/ops/self-use-scorecard.mjs` (baseline 6.3%). The feature freeze holds until this exit bar is met, and this plan adds no feature outside those four items. Rows 8, 9, 13, 15 and 16 wait for the owner's decisions below. Every other row is a bug fix with a clear standard. No code is written until the owner approves this plan.

Where someone who installed Cairn today meets this phase:

| When a newcomer… | Today | After this plan | Rows |
|---|---|---|---|
| has several emails arrive while their model provider rate-limits | One red "not finished" line per email, every email unhandled; pressing Retry re-sends an older message of theirs and deletes everything after it | The emails are read in one turn. That turn waits for the provider and runs. If it still cannot run, one card appears, and Retry re-runs those emails | 1, 7, 8, 9 |
| sees a turn fail for a clear reason (retired model, expired sign-in, a Cairn-side interruption) | A generic "something went wrong" or "check your provider" card | The card names the cause and offers the action that fixes it (model picker, sign-in, retry) | 2, 5 |
| presses Retry or changes the model after a failure, then opens Runs | The failed run shows no reason at all | The run keeps its reason | 3, 4 |
| writes while a long turn is running, and the turn answers | The turn can still end as "failed" | The turn ends done | 6 |
| sends a screenshot while the conversation uses a text-only model | "Neither a vision-capable model nor OCR is available", even when another configured provider has an image model, and even when the real cause was a usage limit | An image model of a configured provider describes it. Otherwise a note names the real cause and offers to pick an image model | 10 to 14 |
| asks the Coordinator to merge a finished task or remember something | It sometimes calls a tool it was not given ("Tool update_memory is not available") and gives up | Every built-in tool is in its list from the first call | 15 to 17 |

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Retry on a failed event turn (mail, WeChat, task event, schedule, greeting) re-runs that event: it enqueues the same prompt, trigger and provenance as a new step and deletes no conversation row. Retry after the owner's own message still rewinds to that message. The greeting-only retry endpoint becomes this one endpoint | Rewind for the owner's own messages; the model-change rerun; card copy | `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/chief/use-chief-surface.ts`, `apps/server/src/services/chief/channels.ts`, `apps/server/src/routes-chief.ts` | `apps/web/e2e/chief-turn-error.spec.ts`, `apps/server/test/coordinator-project-channels.test.ts` |
| 2 | One Coordinator failure classifier. `turnErrorKind` becomes a view of `classifyRetryFailureWithCode`. It first applies the Coordinator facets the reason code does not carry (no model, context, runtime without a model, MCP start-up, turn limit, timeout, Cairn-side interruption), then maps the reason code to a kind. New markers: `410` / `ModelDeprecated` mean the model is unavailable; an expired or required sign-in is auth; `Coordinator turn ended: aborted`, a storage error, `Runner error: fetch failed` and a failed skills distribution are interruptions on Cairn's side. The Doubao-era rules are deleted | Card layout and the copy of existing kinds. Task retry policy changes only through the new markers: a `410` or an expired sign-in now parks a task on the first failure, as configuration errors already do | `packages/shared/src/records/turn-error.ts`, `packages/shared/src/task-failure.ts` | `packages/shared/test/turn-error.test.ts`, `packages/shared/src/task-failure.test.ts` |
| 3 | A Coordinator run trace's `failure` carries `kind` and `reason`, computed with the step's `failureCode`, and `turnStatus` uses the same call. Scorecard line 5 groups causes by kind and prints the number of failed turns with no recorded cause | The task half of the scorecard; how the web lays out the trace | `apps/server/src/services/run-trace.ts`, `packages/shared/src/run-trace.ts`, `scripts/ops/self-use-scorecard.mjs` | `apps/server/test/run-trace.test.ts` |
| 4 | A failed turn keeps its cause. `finishCoordinatorTurn` stores the failure text on the step (one nullable `failureText` column, one migration), and the run trace and `inspect_run` read it there. A rewind or model-change rerun that clears the conversation no longer erases the cause. A rewound wake turn's trace rebuilds its wake item from `step.prompt`. Steps from before the migration fall back to the conversation row | Rewind still clears the conversation (`c13-rewind-and-memory-edit.test.ts` stays); no backfill of past rows | `apps/server/src/db/schema/builds.ts`, `apps/server/drizzle/`, `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/run-trace.ts`, `apps/server/src/services/inspect-run.ts` | `apps/server/test/run-trace.test.ts` |
| 5 | The WeChat failure line, the thread status helper, Coordinator diagnostics and the turn span read the step's failure and its row-2 kind. WeChat gets one sentence per kind, and the raw first line only for an unknown kind. `TURN_FAILURE_REASONS` is deleted | The WeChat message format; delivery to other IM channels | `apps/server/src/services/im/core.ts`, `apps/server/src/services/chief/helpers.ts`, `apps/server/src/services/coordinator-diagnostics.ts`, `apps/server/src/runtime-otel.ts` | `apps/server/test/im-core.test.ts` |
| 6 | A turn whose last generation delivered its answer settles done, even when an owner message that joined the turn aborted an earlier generation | Steer and barge-in rules themselves; Stop, which still ends a turn as stopped | `apps/server/src/coordinator/runtime/turn.ts` | `apps/server/test/coordinator/barge-in.test.ts` |
| 7 | A wake turn's trace item, its Runs row and its failure line name what woke it: the mail subject, the task title, `WeChat` or the schedule name. They never show provenance or the mail body | Showing event prompts in the chat | `apps/server/src/services/run-trace.ts`, `packages/shared/src/run-trace.ts`, `apps/web/src/runs/run-trace.tsx`, `apps/web/src/api/mappers.ts` | `apps/server/test/run-trace.test.ts` |
| 8 | When a mail wake is claimed, the other pending, unclaimed mail wakes of the same thread that come next in the queue fold into it: one turn carrying every fenced excerpt and event id, in arrival order (owner decision 2) | The mail rank setting; other event kinds; any added delay to collect more mail; folding across an owner message | `apps/server/src/services/coordinator-steps.ts`, `apps/server/src/services/mail.ts` | `apps/server/test/mail-connector.test.ts` |
| 9 | An in-server Coordinator turn that hits a rate limit or overload before any tool ran or any text was shown waits in the existing quota hold and then runs again, as a runner Coordinator turn already does (`machine-finish-step.ts:598-613`). Later turns of the thread queue behind it, and a third hold in a row ends it with the busy card (owner decision 3) | Usage-limit holds, which already exist; any model switch (there is none); a turn that already ran a tool, which fails as today | `apps/server/src/coordinator/runtime/turn.ts`, `apps/server/src/coordinator/index.ts`, `apps/server/src/services/quota-wait.ts` | `apps/server/test/coordinator-turns.test.ts` |
| 10 | Only an error saying the model does not take images marks a model text-only, through one positive classifier shared by the in-server and runner paths. `Connection error.`, a timeout or a 5xx on an image request keeps the model image-capable | Image capability from the pi-ai catalog (side finding I1) | `apps/server/src/coordinator/runtime/models.ts`, `packages/shared/src/pi-images.ts`, `packages/shared/src/task-failure.ts` | `apps/server/test/coordinator/image-fallback.test.ts` |
| 11 | When no description of an image can be made, the attachment result and the conversation note name the model tried and its error (for example `429 … usage limit`) and offer one action: pick an image-capable model for this conversation. The note is a structured row that the web renders through i18n, no longer Chinese text written by the server | Composer hints before sending | `apps/server/src/coordinator/runtime/image-text.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/web/src/api/mappers.ts` | `apps/server/test/coordinator/image-text.test.ts` |
| 12 | An image returned by `user_computer_browser`, `browser_snapshot` or `read` reaches a text-only model as a description or a cannot-see note, through the same path as an owner's image | Image-capable models, which already get the image | `apps/server/src/coordinator/runtime/tools.ts` | `apps/server/test/coordinator/tools.test.ts` |
| 13 | Candidates for describing an image come from every configured provider of the team with a usable key: the Coordinator's own provider first, then the cheapest image model. The note names the model that described the image (owner decision 4) | The conversation's own model, which never changes | `apps/server/src/coordinator/index.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/image-text.ts` | `apps/server/test/coordinator/tools.test.ts` |
| 14 | The server's tesseract OCR fallback is deleted. Tesseract is not on the production host's `PATH`, and the product does not install it | The daemon's hint to task agents, which is a separate path | `apps/server/src/coordinator/runtime/image-text.ts` | `apps/server/test/coordinator/image-text.test.ts` |
| 15 | The in-server Coordinator gets every built-in tool of its option set directly. `tool_search` and `call_tool` stay only for connector tools and are not offered to a team without connectors. The `<tools>` paragraph of the system prompt stops saying that only common tools are loaded (owner decision 1) | Adding or removing tools; connector tools, which stay deferred; the vendor-scheduler sentence (measurement M2) | `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/server-runtime.ts`, `apps/server/src/services/chief/prompts.ts` | `apps/server/test/coordinator/tools.test.ts` |
| 16 | A Coordinator on a runner (Claude Code, Devin, Antigravity) gets the same set: built-in tools without the `deferred` flag, and the daemon's search tool lists only connectors. `CORE_COORDINATOR_TOOLS` is deleted | The runner's own tools | `apps/server/src/services/machine-claim-payload.ts`, `apps/server/src/services/machines.ts`, `apps/daemon/src/backend/acp-tools.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/daemon/test/acp-deferred-tools.test.ts`, `apps/server/test/coordinator-computer-tool-offers.test.ts` |
| 17 | A budget test sums the bytes of the Coordinator system prompt and tool definitions for the newcomer and owner option sets. It fails above the committed budget, which starts at the post-row-16 value and only a reviewed edit raises | Connector tools (the user's own); task-worker prompts | `apps/server/test/coordinator/context-budget.json` | `apps/server/test/coordinator/context-budget.test.ts` |

## Baseline

The exit bar is line 5 of `node scripts/ops/self-use-scorecard.mjs`, run with its default window (the three days before the run, production, the owner's team). It reads Coordinator runs from `GET /api/teams/<team>/runs` with `kind: coordinator` and divides failed turns by all turns. A failed turn is a Coordinator step that ended `failed` and was not a quota hold (`turnStatus`, `apps/server/src/services/run-trace.ts`). Stopped turns and quota holds are not failures. The scorecard already has the rate. Row 3 makes its cause column use the product's classifier instead of grouping raw text.

Run on 2026-12-04 at 17:05 UTC (window 2026-12-01 17:05 to 2026-12-04 17:05 UTC), measured:

| Cause | Failed turns | What the owner saw | Expected after this plan |
|---|---|---|---|
| Provider rate limit (`429 rate_limit_error`, free `iceman-contributor-free`): seven mail wake turns of the main thread within two minutes, five of them created in the same second | 7 | Six red "not finished" lines and one busy card; the seven emails were never triaged | At most 3 (rows 8 and 9: the five folded into one turn, each turn waits in the hold first) |
| No recorded cause: a later rewind erased the error rows. One turn failed in 0.22 s, 26 s after the storage error below in the same thread (inferred: the same cause); the other failed a minute later (guessed: the same cause) | 2 | No card and no reason | 0. `fc103f068` (reopen failed durable stores) is deployed: measured, an ancestor of the deployed `6236ef1`. Row 4 keeps any future cause |
| `Session failed after a storage error; close and reopen it` | 1 | Generic card | 0 (the same `fc103f068`) |
| `Coordinator turn ended: aborted` on a turn that had already answered (run `As11cSgQwOmQcHSKOHQHt`) | 1 | Generic card after a delivered answer | 0 (row 6) |
| `410 ModelDeprecated` (`beam-free` retired by its provider) | 1 | Generic provider card | 1, now with the model picker (row 2) |
| `Connection error.` to the provider | 2 | "Cannot reach the provider" card | 2 (provider side) |
| Total | 14 of 275 (5.1%) | | 3 to 6 of 271 (1.1% to 2.2%), inferred |

Without rows 8 and 9 the same window would still read at least 10 of 275 (3.6%), so owner decisions 2 and 3 decide whether this exit bar is reachable while the main thread runs a free model.

Seven days from 2026-11-27 (+08:00), every trace fetched (measured): 124 failed of 1,174 (10.6%), 0, 8.1, 20.8, 2.2, 13.0, 2.4, 1.9 and 12.8% per day. 85 of the 124 ran on Doubao models on 11-28 and 11-29, and Doubao was removed on 11-29 at 23:29. After that: 28 of 500 (5.6%). All 19 failures without text were erased by rewind (row 4): the Retry card (row 1) and the model-change rerun both rewind. The causes on current runtimes besides the window above: an expired ChatGPT sign-in ×6 (a generic card today, row 2), Devin "ended its turn without a response" ×3, an Antigravity login failure, and "ACP prompt completed with unfinished tool calls". The 6.3% baseline of `self-use-convergence.md` (28 of 446, 2026-11-30 to 2026-12-04) is the same measure over five days.

Every failed turn counts toward the bar, provider-side ones included, as in the 6.3% baseline (decision D1 below).

## Fixed tool set

### What is deferred today, and what it costs

The in-server Coordinator gets the 32 names of `CORE_COORDINATOR_TOOLS` (`packages/shared/src/protocol/chief-tools.ts:38`) directly. Every other built-in tool is deferred: `tool_search` loads it from the next call or returns its schema, and `call_tool` runs it (`apps/server/src/coordinator/runtime/tools.ts:505-650`). A Coordinator on a runner gets the same split as `deferred: true` flags (`apps/server/src/services/machine-claim-payload.ts:363`). Measured on 2026-12-04:

| Measure | Newcomer (no computer connected) | Owner (Mac, own browser, agent browser, desktop, workspace) | How |
|---|---|---|---|
| Built-in Coordinator tools | 69 | 82 | `coordinatorToolDefs` with each option set (measured) |
| Direct today / deferred | 25 / 44 | 32 / 50 | filtered by `CORE_COORDINATOR_TOOLS` (measured) |
| Prompt today (static system prompt, direct tools, `tool_search`, `call_tool`) | 13,341 tokens | 16,812 tokens | Anthropic `count_tokens`, `claude-sonnet-5-5` (measured) |
| Every built-in tool direct (option A) | 24,451 (+11,110) | 30,452 (+13,640) | same (measured) |
| The 13 most-used deferred tools direct (option C) | 17,451 (+4,130) | 20,922 (+4,130) | same (measured) |

The static system prompt alone is 1,346 tokens (measured). The tool list sits at the start of the cached prefix and does not change between turns. Over 19 Sonnet 5.5 turns of the owner on 2026-12-04 (84 model calls, measured from the traces), 82 calls read the cache and 2 started cold. Option A would therefore add about 0.0095 USD per turn at list price: 82 × 13,640 tokens at 0.10 USD per million, plus 2 cold writes at 2.5 USD per million (inferred). The Coordinator's input already costs about 0.23 USD per turn (same 19 turns), so option A adds about 4%. At 92 turns a day, all on Sonnet, that is about 0.9 USD a day. Option C adds about 0.003 USD per turn. On a provider without prompt caching every call pays the added tokens in full.

How often the split hurts, from 802 tool-using Coordinator turns in production, 2026-11-27 to 2026-12-04 (measured, run traces):

- 221 of 802 (28%) needed a deferred tool or a search, and 90 called `tool_search`. The deferred tools used most: `conversation` (about 56 turns), `machines` (about 51), `inspect_run` (about 40), `search_history` (19), `update_memory` (18), `open_thread` (16), `models` (12), `archive_todos` (11) and `projects` (10).
- A direct call to a deferred tool fails. Run `8tVSzOuSbt3HP-VkY8KO_` (2026-12-04, Sonnet 5.5) got `Tool update_memory is not available`, then searched and called it again. In the merge journey the model gives up instead (`merge-request-path.md`: 1 to 3 of 10 owner merge requests).
- The descriptions of 17 direct tools name a deferred tool (measured, scan of the descriptions). For example, `schedule_todo` says to use `set_wake`; `create_todo` mentions `open_thread`, `projects` and `wakes`; `unschedule_todo` mentions `schedules`. The system prompt names `settings`, `issues` and `update_memory`. The model is told to call tools it does not have.
- 29 of the 50 deferred owner tools were never called in those seven days, among them `merge_builds`, `cancel_builds`, `issues`, `workflow_runs`, `create_project`, `connect_repo`, `create_skill`, `set_secret` and the `computer_*` and `desktop_*` tools. Seven days of one owner do not show that a newcomer never needs them.

`pi-durable` 1.5.0 handles a call to a tool that was not in the request's tool list before any `beforeTool` hook runs: it answers with `harnessError("tool_unavailable", "Tool <name> is not available")`. It has no load-on-call option (measured, `dist/harness/tool.js:58-62,208-216`, `dist/harness/generation.js:805-828`).

### How others do it

| Source | How it does it | Trade-offs | Citation |
|---|---|---|---|
| OpenBot @49d27561 | About 18 of its own tools plus 3 browser tools are direct; the rest sit behind `tool_search` / `tool_describe` / `tool_call`. It promoted tools to direct after real misses: a deferred `generate_video` was not found, and channel reply tools were hidden behind a CLI's search. `tool_call` runs any catalog name without a prior search, and the instructions forbid calling a tool missing before trying `tool_call`. A CI budget (`check:agent-context`) fails when instructions, visible tool definitions or catalog schemas grow in bytes | Small context. The direct set is corrected only after a failure, and recovery rests on prompt rules. For one provider whose own search layer broke, it lists the whole catalog (142 tools) | `src/backend/agent/tool-catalog.ts:24-47,115-137,470-501,541-610`, `src/backend/agent/openbot-tool-router.ts:762-815`, `src/backend/agent/developer-instructions.ts:465,489`, `docs/architecture/providers.md:8-24`, `scripts/agent-context-budget.ts:63-88`, `tools/agent-context/budget.json` |
| Anthropic tool search (API) | Every definition is sent, and `defer_loading: true` keeps a tool out of context until a search returns it. Guidance: keep the 3 to 5 most-used tools non-deferred; search pays off past about 10 tools or 10k tokens of definitions; selection accuracy degrades past 30 to 50 tools | A search costs a step and can miss | https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool |
| Claude Code | MCP tools are deferred by default. With `ENABLE_TOOL_SEARCH=auto` they load up front while their definitions stay under 10% of the context window, and `alwaysLoad` exempts a server or tool needed on every turn | Deferred tools can still be missed | https://code.claude.com/docs/en/mcp (Scale with MCP tool search) |
| OpenAI Codex CLI @434f7df | Built-in tools are always direct. Only MCP and app tools are deferred, and only when the model supports search. Dispatch finds a deferred tool by name without checking whether it was loaded | First-party tools never need a search | `codex-rs/core/src/tools/spec_plan.rs:285-307`, `codex-rs/core/src/tools/registry.rs:746-748,824-827` |

All four keep their own core tools direct and defer mainly third-party tools. None relies on the model searching before it can use a first-party tool (inferred from the rows).

### Options

| Option | What changes | Removes | Keeps or adds |
|---|---|---|---|
| A. Every built-in tool direct; connectors stay behind `tool_search` (rows 15 to 17) | `CORE_COORDINATOR_TOOLS` and the built-in half of `tool_search` are deleted, and runner claims stop flagging built-ins deferred | Every "not available" miss on a built-in tool; descriptions that point at tools the model lacks; the search round trip in 28% of tool-using turns | 82 / 69 tools in one list, above Anthropic's 30-to-50 accuracy warning; +13,640 tokens per call |
| C. The 13 tools used most in the last seven days or needed by the five self-use journeys become direct (`conversation`, `machines`, `inspect_run`, `search_history`, `update_memory`, `open_thread`, `projects`, `models`, `archive_todos`, `set_wake`, `schedules`, `merge_builds`, `pull_requests`); the `afterResponse` hook forwards a call to any other deferred tool to `call_tool` | The core list grows to 45, and one hook is added in `tools.ts` | Most misses and most searches | Two tool tiers to maintain, a set that drifts as journeys change, and a second path for the same call; +4,130 tokens per call |
| Keep today's split | Nothing | Nothing | The misses above |

Recommendation: option A with the budget of row 17. It is what "a fixed tool set" asks for, and it deletes a mechanism (the built-in core list, the built-in search, the runner flags) instead of adding a layer. Codex and Claude Code treat their own tools the same way. For the owner it costs about 4% more Coordinator input per turn. The risk is selection accuracy with 82 tools: the five self-use evals and the two probes of the real-model section run on Sonnet 5.5 before and after rows 15 and 16, and the slices land only if no pass is lost. If the evals lose a pass, or the owner prefers the smaller prompt, option C is the fallback (owner decision 1).

## Measured before any fix

These came in as reports from evals on Haiku 5.5 or from single production runs. The eval Coordinator is now Sonnet 5.5, which passed the digest 10 of 10, so each is measured on Sonnet first. A fix is planned only if it reproduces. The real-model runs below use the owner's eval key and stay inside the eval caps of `self-use-acceptance-evals.md` (about 4 USD in total for M1 to M3).

| # | Report | Measured so far | Measurement | Decision rule |
|---|---|---|---|---|
| M1 | Digest residuals on Haiku: the first firing reused the creating turn's page (7 of 93), and a bold preview was copied (5 of 8); `scheduled-report-delivery.md`, edge row "first firing" | Sonnet passed 10 of 10 digest runs (20 firings) on the eval's checks, which include `no-refetch`; bold is not a check of its own (measured, `eval/self-use/digest.ts`) | 30 more digest runs on Sonnet 5.5 (`run.ts --scenario digest`, about 2 USD), counting skipped fetches and bold lines in first firings from the saved transcripts | No reuse and no bold in 30 first firings: close that edge row with the numbers. Otherwise a row is added here for the owner |
| M2 | About 5% of digest creations on Haiku said there was no scheduling tool, although `schedule_todo` was loaded. Suspects: the deferred `schedules`/`set_wake` that `schedule_todo` names, or the vendor-scheduler sentence of `prompts.ts:352` | Not reproduced on Sonnet yet | The same 30 creations count replies that deny having a scheduling tool, then 30 again after row 15 | Still above 0 after row 15: test removing the vendor-scheduler sentence alone, 30 runs |
| M3 | English lines after English tool errors in Chinese conversations | In production 1 of 106 owner turns written in Chinese and containing a tool error had an English-only reply line, against 13 of 441 without a tool error. Most of those 13 were agent-run probe threads. On Sonnet 5.5: 0 of 1 with an error, 2 of 14 without (measured, 802 traces) | A language check over every visible reply line of the five self-use evals, 10 runs each on Sonnet 5.5, landed in its own `eval/` commit before any fix | 2 or more English-only lines in 50 Chinese runs: a row is added here. Otherwise this item closes with the numbers |

## Owner decisions

Asked as one numbered round. Each has a recommendation, and silence on a question means it is not yet decided.

1. **Which tools does the Coordinator see from the first call?** Scenario: you say "merge it" after a task finishes, or "remember that I prefer short replies". Today the model sometimes calls `merge_builds` or `update_memory`, gets "Tool … is not available" because these are hidden behind a search, and gives up or searches first. In 7 days, 28% of tool-using turns needed a hidden tool or a search. A: every built-in tool is visible from the first call, which costs about 0.01 USD more per turn on Sonnet 5.5 (about 4% of today's Coordinator input, about 0.9 USD a day). C: only the 13 most-used hidden tools become visible (about 0.003 USD per turn), and a call to any other hidden tool is forwarded to it. Keep: no change. **Recommended: A**, kept only if the five self-use evals lose no pass. C is the fallback.
2. **Should emails that wait together be read in one turn?** Scenario: five emails arrive in the same second while the Coordinator is busy. Today they become five separate turns, five lines in Runs, and five failure lines if the provider is busy. After: when the first of them starts, the others that wait directly behind it join it, so one turn reads all five in arrival order. There is no added delay. An email arriving while that turn runs still gets its own turn, and an owner message between two emails is never skipped over. **Recommended: yes.**
3. **Should a Coordinator turn that hit a provider rate limit wait and run again, instead of failing?** Scenario: overnight your free model rate-limits while emails arrive. Today the in-server Coordinator fails each queued turn within seconds, one red line each, and the emails stay unhandled. A Coordinator turn on a runner (Claude Code) already waits instead. After: a turn that hit the limit before it ran any tool or showed any text waits in the same hold until the provider's retry time (one minute when the provider gives none), shows that it is waiting and until when, and runs again. The thread's later turns, your own messages included, wait behind it. After three holds in a row it fails with the "provider busy" card and its Retry and model buttons. It never switches models. **Recommended: yes.**
4. **May another configured provider describe an image for a conversation whose model cannot see images?** Scenario: your main conversation uses a free text-only model and you send a screenshot from WeChat. Today Cairn asks only that conversation's own provider for a description. When its image models are out of quota, you get "no vision model available", although Claude is configured on another provider. After: the description comes from the Coordinator's own provider if possible, else from the cheapest image model of any configured provider, billed to that provider (under one cent per image). The note says which model described it, and the conversation keeps its own model. If no: row 13 is dropped, and row 11 alone tells you the real cause and offers to pick an image model. **Recommended: yes.**

## Decisions made in this plan

| # | Decision | Why | How to undo |
|---|---|---|---|
| D1 | Every failed turn counts toward the 3% bar, provider-side failures included | The 6.3% baseline counted them, so excluding them would move the bar | Exclude the `connect` and `busy` kinds in scorecard line 5 |
| D2 | Retry on a failed event turn retries that event (row 1) | Retry should re-run what failed. In seven days it re-ran an earlier owner message three times and deleted every row after it (11-29 21:10, 12-01 15:05, 12-02 11:39; inferred from what the rewinds left behind) | Revert row 1 |
| D3 | The failure text is stored on the step (row 4, one column) | Five readers today depend on a conversation row that rewind deletes | Drop the column, and readers fall back to the row |
| D4 | Wake turns name their source in Runs and in the failure line (row 7) | Seven identical "automatic wake · failed" rows tell the owner nothing | Revert row 7 |
| D5 | The OCR fallback is deleted (row 14) | It cannot run on the production host (tesseract is not on its `PATH`), and the product does not install it. Keeping it leaves two fallback paths | Revert row 14 |
| D6 | `410` and an expired sign-in park a task on the first failure (row 2) | They do not fix themselves; this matches Phase 1's `model_unavailable` parking | Remove the two markers |

## User scenario

Someone who installed Cairn today connects one model provider and their mailbox and talks to the Coordinator on the web and in WeChat. Overnight five emails arrive while their free model rate-limits. Today the main conversation shows five red "not finished" lines in the morning. The Runs page shows five identical "automatic wake · failed" rows, and the emails were never read. Pressing Retry re-sends whatever they last typed, possibly hours earlier, and deletes the night's history. After this plan, the five emails are read in one turn, which waits for the provider and runs. If the provider still refuses, one card says the provider is busy and offers Retry and the model picker, and Retry reads those emails again. Runs names the email subjects and keeps the cause of every failed turn, even after a retry. A screenshot sent to a text-only model is described by an image model of another configured provider, or a note says why it could not be read and offers to pick an image model. Asking the Coordinator to merge a task or remember a preference works on the first call, because every built-in tool is in its list.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The latest failure is a mail wake that follows an answered owner message, and the owner presses Retry | The mail turn runs again; the earlier reply stays; no rewind request is sent | `apps/web/e2e/chief-turn-error.spec.ts` | later: slice 1 |
| The latest failure follows the owner's own message | Retry rewinds to that message, as today | `apps/web/e2e/chief-turn-error.spec.ts` | later: slice 1 |
| Retry on a failed event turn pressed twice quickly | One new step; the second press is ignored | `apps/server/test/coordinator-project-channels.test.ts` | later: slice 1 |
| Retry on a failed project greeting | The same endpoint re-runs the greeting | `apps/server/test/coordinator-project-channels.test.ts` | later: slice 1 |
| `410 ModelDeprecated` | Card "{model} is unavailable" with the model picker; a task with that error parks as `model_unavailable` | `packages/shared/test/turn-error.test.ts`, `packages/shared/src/task-failure.test.ts` | later: slice 2 |
| `Your authentication token has expired` (ChatGPT sign-in) | The sign-in card, not "this provider had an error" | `packages/shared/test/turn-error.test.ts` | later: slice 2 |
| `Coordinator turn ended: aborted`, a storage error, `Runner error: fetch failed` | "This turn was interrupted" with Retry, not "check your provider" | `packages/shared/test/turn-error.test.ts` | later: slice 2 |
| Every production failure text of 2026-11-27 to 2026-12-04 on a current runtime | The card kind agrees with the retry reason code for each text | `packages/shared/test/turn-error.test.ts` | later: slice 2 |
| `status:403 Forbidden` | The key card instead of the model card (a visible change, listed in the slice) | `packages/shared/test/turn-error.test.ts` | later: slice 2 |
| A failed turn whose step has a `failureCode` and generic text | The trace's kind follows the code | `apps/server/test/run-trace.test.ts` | later: slice 3 |
| A Coordinator turn held for quota | Still `quota` in the trace and not counted as failed | `apps/server/test/run-trace.test.ts` | later: slice 3 |
| The owner rewinds to a message before a failed turn | Runs and `inspect_run` still show that turn's failure text | `apps/server/test/run-trace.test.ts` | later: slice 4 |
| A rewound wake turn | Its trace still shows the wake item | `apps/server/test/run-trace.test.ts` | later: slice 4 |
| A step that failed before the migration | The trace reads the conversation row, as today | `apps/server/test/run-trace.test.ts` | later: slice 4 |
| A WeChat turn fails with a 429 | WeChat gets the busy sentence, not the raw `model_error "429: {…` line | `apps/server/test/im-core.test.ts` | later: slice 5 |
| A WeChat turn fails with an unknown error | WeChat gets the scrubbed first line, as today | `apps/server/test/im-core.test.ts` | later: slice 5 |
| Five owner messages arrive while a 150-second tool runs, and the turn answers them | The turn ends done with no failure line | `apps/server/test/coordinator/barge-in.test.ts` | later: slice 6 |
| The owner presses Stop during that turn | The turn ends stopped, as today | `apps/server/test/coordinator/stop.test.ts` | later: slice 6 |
| A mail wake turn | Runs and the run page show the mail subject, never provenance or the body | `apps/server/test/run-trace.test.ts` | later: slice 7 |
| A mail with no subject, a task-event wake, a WeChat wake | "Mail", the task title, "WeChat" | `apps/server/test/run-trace.test.ts` | later: slice 7 |
| A failed wake turn in the chat | The failure line names the source | `apps/web/test/mappers-core.test.ts` | later: slice 7 |
| Five mails arrive before any claim | One turn with five event ids in arrival order | `apps/server/test/mail-connector.test.ts` | later: slice 8 |
| A mail arrives while the folded turn runs | It gets its own next turn | `apps/server/test/mail-connector.test.ts` | later: slice 8 |
| An owner message is queued between two mail wakes | Order kept: mail, owner message, mail; nothing folds across the owner message | `apps/server/test/mail-connector.test.ts` | later: slice 8 |
| Mail for two different threads | No fold across threads | `apps/server/test/mail-connector.test.ts` | later: slice 8 |
| 429 with a 20-second retry time before any work | The turn waits, the chat shows the wait and its time, and it runs at 20 s | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| 429 with no retry time | The turn waits for the quota probe interval | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| A third 429 in a row | The turn fails with the busy card, Retry and the model picker | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| 429 after a tool ran | The turn fails as today; no tool runs twice | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| The owner writes while a turn waits in the hold | The message shows at once and runs after the held turn | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| The owner presses retry-now on the waiting turn | It runs at once (the existing `retryQuotaWaitNow`) | `apps/server/test/coordinator-turns.test.ts` | later: slice 9 |
| `Connection error.` on a request carrying an image | The model stays image-capable; the turn fails or retries as itself | `apps/server/test/coordinator/image-fallback.test.ts` | later: slice 10 |
| `400 … does not support image input` | The model is marked text-only, as today | `apps/server/test/coordinator/image-fallback.test.ts` | later: slice 10 |
| The only description candidate returns `429 … usage limit` | The note names that model and the 429, and offers to pick an image model | `apps/server/test/coordinator/image-text.test.ts` | later: slice 11 |
| No image model is configured anywhere | The note says so and offers the same action | `apps/server/test/coordinator/image-text.test.ts` | later: slice 11 |
| A text-only model takes a `browser_snapshot` with a screenshot | The tool result carries a description or the cannot-see note | `apps/server/test/coordinator/tools.test.ts` | later: slice 12 |
| The Coordinator's provider has only text models and a second provider has an image model | The second provider describes the image, and the note names it | `apps/server/test/coordinator/tools.test.ts` | later: slice 13 |
| The second provider's key is rejected | That candidate is skipped and the next one tried | `apps/server/test/coordinator/tools.test.ts` | later: slice 13 |
| The same image is sent twice | The description is reused from the cache, as today | `apps/server/test/coordinator/image-text.test.ts` | later: slice 14 |
| The first call of a turn is `update_memory` | It runs; no "not available" error | `apps/server/test/coordinator/tools.test.ts` | later: slice 15 |
| A team with no connector | No `tool_search` or `call_tool` is offered | `apps/server/test/coordinator/tools.test.ts` | later: slice 15 |
| A team with a connector | `tool_search` lists only connector tools | `apps/server/test/coordinator/tools.test.ts` | later: slice 15 |
| Two turns of one thread | The same tool array, so the cached prefix is reused | `apps/server/test/coordinator/cache-invariance-gate.test.ts` | later: slice 15 |
| A Claude Code Coordinator on a runner | Built-in tools are not deferred; the daemon's search lists only connectors | `apps/daemon/test/acp-deferred-tools.test.ts` | later: slice 16 |
| A change adds 1 KB to a tool description | The budget test fails and names the budget file | `apps/server/test/coordinator/context-budget.test.ts` | later: slice 17 |

## Slices

Each slice is one row and lands on its own through `preflight` and `push-queue`, verified in production. Slices that share a file land in the order below; the others may run in parallel lanes. The data-loss fix comes first, and the measurement rows come before the rows that change the rate. M1 to M3 run next to slices 1 to 7 because they change no product code.

| Slice | Row | Size (estimate) | Exit criterion |
|---|---|---|---|
| 1 | 1 | about 200 lines, 4 files | On a verify stack, a failed mail turn after an answered owner message is retried through the real Retry button. The mail turn runs again, the earlier reply is still there, and no `/rewind` request appears |
| 2 | 2 | about 250 lines, 2 files plus tests | Every production failure text of the seven days gets one kind and one reason code, and the corpus test agrees for all of them |
| 3 | 3 | about 120 lines, 3 files | Scorecard line 5 on production, after deploy, prints causes by kind for the baseline window, with "no recorded cause" shown |
| 4 | 4 | about 250 lines, 5 files | On a verify stack, a failed turn followed by a rewind still shows its text in Runs and in `inspect_run` |
| 5 | 5 | about 150 lines, 4 files | A real WeChat turn on a verify stack, failing on a rejected key, posts the key sentence |
| 6 | 6 | about 80 lines, 1 file | 5 of 5 real Sonnet 5.5 turns with three messages sent during a long tool end done |
| 7 | 7 | about 150 lines, 4 files | Runs on a verify stack shows the mail subject for a real mail wake |
| 8 | 8 (decision 2) | about 120 lines, 2 files | The self-use mail scenario with five mails delivered at once passes in one Coordinator turn |
| 9 | 9 (decision 3) | about 180 lines, 3 files | A real Sonnet 5.5 turn whose first request gets a 429 waits, runs and answers, and the queued mail turn runs after it |
| 10 | 10 | about 100 lines, 3 files | A rejected image request with `Connection error.` leaves the provider row's input unchanged on a verify stack |
| 11 | 11 | about 200 lines, 3 files | With the image model's key revoked, a pasted screenshot shows a note naming the model and the 401, with the picker action |
| 12 | 12 | about 80 lines, 1 file | A text-only Coordinator describes a managed-browser screenshot it took |
| 13 | 13 (decision 4) | about 150 lines, 4 files | A real `iceman-contributor-free` Coordinator with an Anthropic provider configured reads the word in a pasted PNG, 5 of 5 |
| 14 | 14 | about 60 deleted lines, 1 file | No reference to tesseract remains in `apps/server/src` |
| 15 | 15 (decision 1) | about 200 lines, 3 files | The five self-use evals on Sonnet 5.5 lose no pass against the runs before the slice, and the probes of the real-model section reach 10 of 10 |
| 16 | 16 (decision 1) | about 150 lines, 4 files | A Claude Code Coordinator on a verify stack calls `update_memory` with no search |
| 17 | 17 | about 100 lines, 2 files | The budget test fails on a commit that adds 1 KB to a description and passes on main |
| Exit | — | none | Scorecard line 5 below 3% over a three-day window that starts after slice 17 is deployed, with no failed turn lacking a cause |

## Real-model verification

Every Tier-1 slice that touches the Coordinator, the daemon backend, providers or `protocol/chief-tools` carries a `Real-Model-Verify:` trailer from the run named here. Runs use a `verify-cairn` stack on tw-dev with the real provider, or the self-use harness (`eval/self-use/harness.ts`) with the eval key. A probe that needs `eval/` code lands in its own commit before the slice it judges, because `eval/**` is read from the merge-base. Production stays read-only; the exit is read through the scorecard.

- Slices 2, 3 and 17 change no model-facing path. Their proof is the corpus test of slice 2, scorecard line 5 read on production after slice 3, and the budget test's negative control.
- Slices 1, 4, 5 and 7: an `anthropic/claude-sonnet-5-5` Coordinator on a verify stack. A real mail wake comes from the fake IMAP server of the mail scenario, and the failure is made real by revoking the provider key. The walk goes through the web UI (Retry button, Runs page) and, for slice 5, the recording WeChat adapter.
- Slice 6: `anthropic/claude-sonnet-5-5`, five turns that start `bash sleep 150` and receive three owner messages while it runs.
- Slice 8: `run.ts --scenario mail` on Sonnet 5.5 with five mails delivered in one IMAP fetch.
- Slice 9: `anthropic/claude-sonnet-5-5` behind a forwarding proxy that answers the first request with 429 and a 20-second retry time. The 429 is injected; the model and every later request are real.
- Slices 10 to 14: a verify stack with `opencode-go/iceman-contributor-free` (text-only, free) as the Coordinator and an Anthropic provider configured. A PNG with a known word goes through the composer upload and through the WeChat adapter. Slice 11 revokes the Anthropic key to make the failure real.
- Slices 15 and 16: the five self-use evals on Sonnet 5.5, one run each before and after, plus two probes of 10 trials each. One is the merge request sent after a task's report turn ended (`merge-request-path.md`, 7 of 10 queued `merge_builds` on Haiku before this plan). The other is "remember that I prefer short replies", which must call `update_memory` or `save_memory` with no "not available" error. About 6 USD for both sides.

## Found outside this phase

- Event turns whose reply claims to have told the owner something that never reached him. 26 of 61 task-watch wakes and 9 of 29 gate wakes produced no notice, and replies such as "I sent you the prototypes of the three directions" (translated) (12-01 16:47, `5hgIGmqRMoFwGySyts-vr`) were hidden because event-turn text is not shown. This belongs to Phase 2 (messages reach the owner) and is not counted by this exit bar. Classified and fixed for the in-server runtime in `event-turn-notice.md`.
- An owner message sent during a mail turn waits until that turn ends, because mail turns do not take steers (`coordinator-inputs.ts:263`). It happened 0 times in seven days.
- I1: 351 image-capable catalog models count as text-only unless the owner ticks "supports images", because `provider.ts:234` ignores the pi-ai catalog. No model of the owner is affected. I2: a Coordinator on a runner has no description fallback for images. I3: the model sees an image only if it calls `attachment`. Once (run `9AqM…`) it forwarded the image without opening it.
