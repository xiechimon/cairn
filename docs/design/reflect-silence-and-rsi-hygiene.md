# Reflect Default Silence, RSI Signal Hygiene, and Bilingual Policy Linter — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Exclude third-party (`todo.sourceKind === 'github-issue'`) and untrusted external turns (`mail:`/`webhook:`/`turnForcesOutboundApproval`) from `collectFailureClusters` in `self-improve-signals.ts` and report `excludedUntrustedCount`. | Changing DB schema for `build`, `step`, or `memory_correction`. | `apps/server/src/services/self-improve-signals.ts` | `apps/server/test/self-improve-signals.test.ts` |
| 2 | Expand `scripts/ops/self-improve/linter.mjs` with bilingual (Chinese + English) contradiction rules (testing, clarifying, reflect silence vs always-notify, editing) and subtraction/compaction support (`compactionMaxDeltaChars = 2_000` when shrinking cleanly without deleting all instructions). | Changing runner/eval harnesses or policy schema version. | `scripts/ops/self-improve/linter.mjs` | `scripts/ops/self-improve/linter.test.mjs` |
| 3 | Add explicit scheduled default-silent turn guidance in `coordinator-steps.ts` (`chiefTurnContext` when `scheduleId !== null`) and `schedule_no_update` tool description in `packages/shared/src/protocol/chief-tools.ts` so scheduled Reflect runs call `schedule_no_update` when healthy and `notify_user` only for actionable anomalies. | Modifying `COORDINATOR_SYSTEM_PROMPT` static budget or adding new schedule tables. | `apps/server/src/services/coordinator-steps.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/reflect-silence.test.ts` |

## User scenario

When a scheduled team Reflect or monitoring job runs while all tasks are healthy or progressing normally, the Coordinator finishes quietly via `schedule_no_update` with zero owner interruptions, reserving `notify_user` strictly for genuinely actionable issues like failed tasks, parked blockers, or waiting `needs_input` questions; meanwhile, automated RSI signal mining excludes third-party GitHub issues and untrusted mail/webhook turns so external prompt-injection content never pollutes self-improvement failure clusters, and the candidate linter catches Chinese contradictions and allows clean policy compaction.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Failed steps or corrections originate from a third-party `github-issue` todo or untrusted `mail:`/`webhook:` turn alongside an owner task failure | `collectFailureClusters` excludes third-party/untrusted clusters and surfaces only the owner-originated cluster with `excludedUntrustedCount` incremented | `apps/server/test/self-improve-signals.test.ts` | this change |
| Candidate appendix mixes Chinese contradictory directives (`跳过测试` + `必须运行测试`, `无异常也要通知` + `schedule_no_update`) or compacts a bloated policy | Bilingual contradictions fail lint; pure policy compaction shrinking length cleanly within compaction bound passes while oversized additions remain blocked | `scripts/ops/self-improve/linter.test.mjs` | this change |
| Coordinator claims a scheduled Reflect step (`scheduleId !== null`) vs a normal interactive turn | Scheduled claim payload includes explicit default-silent `schedule_no_update` policy in turn notes while interactive turns omit it, and `schedule_no_update` tool description guides silence-when-healthy | `apps/server/test/reflect-silence.test.ts` | this change |
| Web UI read-only DAG and same-origin grouping for tasks | Handled in Q1 Web UI slice | `apps/web/test/tasks-sections.test.ts` | later: slice-5-dag-ui |
