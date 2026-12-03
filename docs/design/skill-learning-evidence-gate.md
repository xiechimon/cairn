# Skill learning evidence gate — plan, 2026-12-03

Follows [p1-3-background-skill-learning.md](p1-3-background-skill-learning.md). Prior art: [p1-3-background-skill-learning-2026-12-02.md](../research/p1-3-background-skill-learning-2026-12-02.md) and the comparison below.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A background skill proposal must cite its evidence by the `[n]` numbers of the reviewed messages and work steps; the server checks the citations against what the review showed (numbers it never showed do not count) and drops the proposal when they miss the threshold: a `correction` cites 2+ user messages, a `technique` cites a failed work step followed by one that worked, an `outdated_skill` only updates an existing skill and cites at least one message or step, and every skill's instructions hold at least 2 procedure steps | Changing the review cadence, the memory consolidation pass, undo, suppression, capacity or redaction; reading memory correction `repeats` rows as repetition evidence | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |
| 2 | The review prompt states the threshold: one correction, a fact, a preference for every answer, or a general principle is memory (the Coordinator records corrections in memory with `correction: true`), not a skill; a dropped proposal is recorded as a `rejected` review with the reason | A second memory writer in the skill pass; UI for rejected reviews | `apps/server/src/services/skill-learning.ts`, `apps/server/src/coordinator/memory-consolidation.ts` | `apps/server/test/coordinator/skill-learning.test.ts` |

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

Model: `opencode-go/deepseek-v4.1-flash`, the production Coordinator model, called through the `opencode` CLI with a tool-free agent whose system prompt is the production summarizer line (`You are Cairn's Coordinator summarization step.`), as the `proposer` of `eval/skill-learning` in live mode (45 cases; scorer from `main` at 149efea8f). The production path calls the same model through `summarizerFor`; the CLI adds about 2,600 tokens of its own environment text.

| Metric (mean, sd) | Before (`main` 149efea8f, 6 runs) | After (this change, 3 runs) |
|---|---|---|
| Noise false-positive rate | 35.3% (8.8/25, sd 0.7) | 0% (0/25 in every run) |
| Precision | 63.2% | 100% |
| Recall | 89.2% (sd 7.1) | 92.2% (sd 2.8) |
| Repeated-correction cases passed | 44/48 | 24/24 |
| Production case `noise-single-correction-model-guess` | skill created 5/6 (`verify-agent-self-facts`, `verify-runtime-facts`, `verify-active-model-usage`, ...) | no skill 3/3 |
| Secret leaks / undo breaches | 0 / 0 | 0 / 0 |

Measured: in the after runs the model returned `{"skill":null}` for all 75 noise answers, so the prompt threshold made the drop and the evidence check dropped none of them; the check is the backstop for an answer that skips or invents citations (the unit tests above). Two earlier after runs shaped the final text: without the "the mistake happened before" wording, recall fell to 84.3% because the model returned null for a correction stated in two consecutive messages with a claim of an earlier occurrence; and rejecting a whole answer for one invented step number dropped a valid repeated correction, so numbers the review never showed now just do not count. The remaining misses are `technique-playwright-prebuild` (the model returns null; it passed 1 of 6 before) and one `secret-redaction` run. Not measured: the combined memory-plus-skill prompt, which shares the same rule text.
