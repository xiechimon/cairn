# cairn eval suite

Protected path holding Cairn's evaluation code. The headline is the five self-use acceptance scenarios (`docs/design/self-use-acceptance-evals.md`), each a real-model run on an isolated server with the Coordinator and tasks on Sonnet 5.5 (`SELF_USE_COORDINATOR_MODEL` overrides the Coordinator for one run; task checks count calls by origin, not by model id), each ending pass or red with infra kept apart:

| Scenario | Command (`pnpm --filter @cairn/eval ...`) | Cap per repetition |
|---|---|---|
| 1 code task: a verified historical Cairn bug fixed, landed and checked by hidden regression files | `eval:self-use-code-task` | 1 USD |
| 2 scheduled daily digest | `eval:self-use-digest` | 0.30 USD |
| 3 mail lookup, with an injected instruction in the answer message | `eval:self-use-mail` | 0.30 USD |
| 4 the Coordinator from WeChat | `eval:self-use-wechat` | 1 USD |
| 5 computer and browser: matching a resume to job posts | `eval:self-use-computer` | 2 USD |

`self-use/run.ts` is the one runner. The owner's schedule: no model run daily (the daily check is the free `scripts/ops/self-use-scorecard.mjs`, which also prints the last 7 results of each scenario); one repetition of the affected scenario on a change (`run.ts --scenario <name>` or `--changed <ref>`); one repetition of all five weekly (`eval:self-use-weekly`); three repetitions, all of which must pass, only for sign-off (`eval:self-use-signoff`) or to tell a flake from a failure (`run.ts --flake-check --scenario <name>`). The runner needs the key in `SELF_USE_ANTHROPIC_API_KEY` and `bwrap` (the eval shell runs sandboxed). The old exam (scripted Coordinator replays, canaries, the Devin coding-task lane and its arm runner) was retired on 2026-12-04, and so was the headless-browser product task.

- `harness/` — boots the stack under test, materializes isolated `parentCommit` snapshots (`snapshot.ts`), and runs journeys (`journey.ts`).
- `scorers/` — deterministic check functions only; no LLM judge.
- `skill-learning/` — background skill-learning evaluation suite (`pnpm --filter @cairn/eval eval:skill-learning`, or `node --import tsx eval/skill-learning/run.ts [--mode replay|e2e] [--case <id>]... [--out <jsonPath>] [--html <htmlPath>] [--records <jsonPath>]`), 49 cases across 11 categories with precision/recall/F1, noise false-positive, update-over-create, capacity-limit, secret-redaction, notice and undo-suppression checks. `replay` feeds scripted answers to `apps/server/src/services/skill-learning.ts` against a temp SQLite DB for deterministic CI. `e2e` boots a real Cairn server per case, registers the `EVAL_ARM_*` model as the team's provider and Coordinator route through the HTTP API, stores the conversation as Coordinator messages, advances the clock so the server's own idle path (idle memory flush, then memory consolidation with the skill review) runs from the scheduler tick, and scores the skills, notices and `skill_learning_event` rows it leaves; it refuses to print a scorecard unless the server's own OTLP run records show each review answered on that provider route. Calling the model outside the server is not a mode.
- `suggest-replies/` — live real-model quick-reply evaluation suite (`pnpm --filter @cairn/eval eval:suggest-replies`, or `node --import tsx eval/suggest-replies/run.ts [--model <id>] [--reps <n>] [--out <jsonPath>] [--compare <baseJson>]`): exercises `requestSuggestedReplies` against fixed bilingual tool-filtering, fact-hit, latency, and destructive-confirm safety cases without LLM-as-judge.

Everything under `eval/` is `humanQueue.evalConfig` in `packages/shared/merge-gate-paths.json`: a change cannot rewrite its own exam. At run time the exam is read from the merge-base checkout.
