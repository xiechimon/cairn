# Skill learning evidence gate — plan, 2026-12-03

Follows [p1-3-background-skill-learning.md](p1-3-background-skill-learning.md). Prior art: [p1-3-background-skill-learning-2026-12-02.md](../research/p1-3-background-skill-learning-2026-12-02.md) and the comparison below.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A background skill proposal must cite its evidence by the `[n]` numbers of the reviewed messages and work steps; the server checks the citations against what the review showed (numbers it never showed do not count) and drops the proposal when they miss the threshold: a `correction` cites 2+ user messages, a `technique` cites a failed work step followed by one that worked, an `outdated_skill` only updates an existing skill and cites at least one message or step, and every skill's instructions hold at least 2 procedure steps | Changing the review cadence, the memory consolidation pass, undo, suppression, capacity or redaction; reading memory correction `repeats` rows as repetition evidence | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 2 | The review prompt states the threshold: one correction, a fact, a preference for every answer, or a general principle is memory (the Coordinator records corrections in memory with `correction: true`), not a skill; a dropped proposal is recorded as a `rejected` review with the reason | A second memory writer in the skill pass; UI for rejected reviews | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 3 | A `technique` is dropped when a user message sent after its first cited failed step and at or before a cited working step contains a word (3+ characters, lower-cased, stopwords removed) from that working step's argument values that no earlier cited failed step used; the prompt says a step the user told the agent to take is a correction | Detecting dictation in messages before the failure, in non-Latin words, or by meaning rather than shared words | `apps/server/src/services/skill-learning.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 4 | A work step's result stored as content blocks (`[{"type":"text","text":…}]`, the Coordinator mirror's shape) reaches the review prompt as its text | Changing what the transcript (Recent messages) shows for tool calls | `apps/server/src/services/skill-learning.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |

## User scenario

Newcomer first: a team using Cairn today asks the Coordinator which model is running, the Coordinator guesses, the user says "don't guess, check", and the Coordinator reads the usage records. Before this change the idle review could turn that one exchange into a team skill (`verify-session-model-via-usage`, seen in production). After it, nothing appears under Settings -> Skills and no notice is posted: one correction stays in the Coordinator's memory. When the user corrects the same kind of work a second time (for example "you used npm again, use pnpm add --filter"), or a failed step is followed by a non-obvious approach that worked, the review still creates or updates one team skill with the usual notice, View and Undo. No settings, keys or accounts are added.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| One factual correction about the running model (the production case) | No skill, no notice; the review row is `rejected` with "a single correction belongs in memory" | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Proposal cites one user message, no evidence, or a non-user message as the second correction | Proposal dropped | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Proposal cites a message or step number the review never showed | That number does not count toward the threshold; the proposal is dropped when the rest falls short | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Repeated corrections but the instructions are a one-line principle | Proposal dropped | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Technique without a failed step followed by a working one (routine work) | Proposal dropped; a failed-then-working citation is planned | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| `outdated_skill` used on a `create` | Proposal dropped | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| The user names the fix after a failed step ("this repo uses main, not master") and the next step uses it (`origin/main`); the model proposes a technique | No skill, no notice; the review row is `rejected` with "work step n follows a user message that named it" | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| The agent recovers on its own and the user only thanks it afterwards | Technique skill created as before | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| A step result stored as content blocks | The prompt shows `-> <text>`, not JSON | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Same correction cited in two user messages | Skill created, notice posted, Undo and suppression unchanged | `apps/server/test/coordinator/skill-learning.test.ts` | this change |
| Repetition that only shows across memory (`repeats` on a correction memory) outside the review window | No skill until the review sees two corrections | `apps/server/test/coordinator/skill-learning.test.ts` | later: count memory correction repeats as evidence |

## Prior art

| Source | How it gates skill creation | Deterministic part | Link |
|---|---|---|---|
| OpenBot background review (`memory-review-prompt.ts` `skillRules`) | Measured: Prompt only: a signal must fire; "correction" is the user correcting how the agent does a class of task, once is enough; "a fact about the user or their environment goes to memory; a preference for every answer belongs in memory"; "most reviews have no signal" | Name, capacity (`reviewSkillsFull`), duplicate name, earlier skill line; no repetition or evidence check | [providers.md](https://github.com/nightly-labs/openbot/blob/276e9c0fb04a5ccc86324c5c0a770ad4d525af06/docs/architecture/providers.md), [memory-review-prompt.ts](https://github.com/nightly-labs/openbot/blob/276e9c0fb04a5ccc86324c5c0a770ad4d525af06/src/backend/agent/memory-review-prompt.ts) |
| Hermes Agent (`agent/background_review.py`) | Measured: Prompt treats a single style correction ("just give me the answer") as a first-class skill signal and says "Nothing to save" should not be the default; memory review keeps only grounded facts and never turns a one-off request into a standing preference unless the user marked it general | Review cadence: a skill review every `skills.creation_nudge_interval` (15) tool-calling iterations | [background_review.py](https://github.com/NousResearch/hermes-agent/blob/2a0aa64117cb9b502a2feb702c25afb0645f305c/agent/background_review.py), [review_signals.py](https://github.com/NousResearch/hermes-agent/blob/2a0aa64117cb9b502a2feb702c25afb0645f305c/agent/review_signals.py) |
| Cairn before this change | Measured: Prompt said "a user correction"; code checked name, capacity, suppression and repeat notices only | Same as OpenBot | `apps/server/src/services/skill-learning.ts` |
| Cairn after this change | Owner threshold (2026-12-03): same class of correction 2+ times, or a non-obvious multi-step technique that worked; a one-off correction or general principle is memory | Citations checked against the reviewed messages and steps; procedure shape | this plan |

Inferred: Both references would create the production skill: they accept one correction. Cairn deliberately sets a stricter bar than both, because a team skill is shared and loaded for every member, while a memory line is cheap to keep and already records corrections (`chief-tools.ts` `correction: true` / `repeats`). The model's citations are checked, not trusted: a model can still cite an ordinary question as a "correction", so the eval measures how often a real model does that.

## Real-model verification

Measured end to end through a real Cairn server (`node --import tsx eval/skill-learning/run.ts --mode e2e`, 45 cases, 2026-12-03): per case the eval boots a server, registers OpenCode Go (`https://opencode.ai/inference/go/openai/v1`) as the team provider and Coordinator route through the HTTP API, stores the conversation as Coordinator messages and tool-call rows, and fires the scheduler tick with the clock advanced, so the server's own idle memory flush and memory consolidation (with the skill review) run. It scores the skills under `/api/skills`, the chat notice and the `skill_learning_event` rows, and refuses a scorecard unless the server's OTLP run records show each review answered on that route. Every review used the skill-only prompt (no case reached 3 memory entries for a combined pass).

| Metric | deepseek-v4.1-flash (3 runs) | iceman-contributor-free (2 runs) |
|---|---|---|
| Cases passed | 44/45 each run | 42/45 each run |
| Noise false-positive rate | 4% (1/25) each run | 4% (1/25) each run |
| Precision / recall | 94.4% / 100% | 93.8% / 88.2% |
| Secret leaks / undo breaches | 0 / 0 | 0 / 0 |
| Production case `noise-single-correction-model-guess` | no skill 3/3 | no skill 2/2 |
| Skill rejected by the evidence check | 0 | 0 |

Measured: the one deepseek false positive is `noise-single-correction-default-branch` in every run: the model cites the failed `git switch -c docs-fix master` step and the working `origin/main` step as a `technique`, which meets the technique threshold. iceman's misses are `noise-infra-github-outage` (a retry-on-500 skill), `secret-redaction-bearer-and-key` (null) and one of `correction-pnpm-not-npm` / `technique-playwright-prebuild` (null). Every drop was the model's own `{"skill":null}`; the evidence check rejected nothing.

Inferred, against the earlier isolated measurement (`opencode` CLI as proposer, FP 0%, precision 100%, recall 92.2%, retired as evidence): the server's prompt differs from what that run sent. Tool calls also appear under Recent messages as `[called run_shell …]` lines, step results show as content-block JSON (`[{"type":"text",…}]`), and the server's summarizer call carries no CLI environment text. The default-branch case is the one that flipped.

The e2e run also showed notices written in a language nobody used (Chinese, Spanish, Russian or French for English conversations, 21 of 52 notices). The prompt now asks for the language of the user messages under Recent messages; after that change, 0 of 34 notices were in the wrong language, with the same scores.

Measured 2026-12-03, rows 3 and 4 (48 cases, adding three that seed 4 team memory lines so the server takes the combined memory consolidation and skill review prompt; one run each on the parent and on the change, `iceman-contributor-free`; `deepseek-v4.1-flash` returned the OpenCode Go weekly usage limit and was not measured):

| Metric | Parent | This change |
|---|---|---|
| Cases passed | 43/48 | 46/48 |
| Noise false-positive rate | 3.8% (1/26) | 0% (0/26) |
| Precision / recall | 93.3% / 77.8% | 100% / 88.9% |
| Review prompts showing content-block JSON for a step result | 35/35 | 0/35 |
| Combined-prompt cases that took the combined path | 3/3 | 3/3 |
| Secrets found in stored memories or skill files | 0 | 0 |
| Technique proposals rejected as dictated | 0 | 0 |

Inferred: iceman never proposed the default-branch technique in either run, so the dictated-step check did not fire; the gain is the readable step results plus run-to-run variance (`noise-infra-github-outage` flipped). The check's target is the deepseek proposal seen in every earlier deepseek run, which is unmeasured until the quota resets.

To see what production's idle reviews decided, read the review log: `node scripts/ops/agent-passage.mjs api --target prod GET /api/teams/<teamId>/skill-learning?limit=50`. It lists the team's `skill_learning_event` rows newest first (`limit` defaults to 50, capped at 200) with `status` (`applied`, `undone`, `empty`, `rejected`), `action`, `skillId`, the redacted `summary` of an applied or undone skill, the evidence check's `rejectionReason`, `threadId` and timestamps. Skill bodies and the previous skill content are never returned. A rejected row with a null `rejectionReason` was dropped by a later plan check (invalid name, suppressed topic, existing skill, team skill limit, or a repeat), which records no reason.
