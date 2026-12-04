# Cairn self-improvement closed loop — plan, 2026-12-02

> Status: superseded by the owner on 2026-12-04. The self-improvement loop (`scripts/ops/self-improve/`), the failure-signals service and the experiment-policy hooks were removed; self-improvement is rebuilt as Phase 5 of `docs/design/self-use-convergence.md` on the self-use acceptance evals. What follows is the historical record.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Policy delta bounds (`<= 600` chars) and safe signature-verified `CAIRN_ACTIVE_POLICY_FILE` loading with fallback to `null` | Modifying `chief.ts`, `step-prompt.ts`, or `ExperimentPolicy` v1 schema compatibility | `packages/shared/src/node/experiment-policy.ts`, `scripts/product-surface-registry.json` | `packages/shared/test/experiment-policy.test.ts` |
| 2 | Read-only sanitized aggregation of `memory_correction`, `build`, and `step` failure clusters without leaking paths, project names, user IDs, or tokens | DB schema changes, migrations, HTTP API changes, or write operations | `apps/server/src/services/self-improve-signals.ts`, `apps/server/src/self-improve-signals-cli.ts` | `apps/server/test/self-improve-signals.test.ts` |
| 3 | Zero-cost static policy linter rejecting oversized deltas, contradictory directives, case IDs/paths, and blacklisted digests | Running model evaluations or editing `eval/**` | `scripts/ops/self-improve/linter.mjs` | `scripts/ops/self-improve/linter.test.mjs` |
| 4 | HDA compute-inflation and owner-interruption veto guard plus 12-pair holdout non-regression guard | Changing `eval/harness/paired.ts` or `eval/harness/exam.ts` | `scripts/ops/self-improve/hda-guard.mjs` | `scripts/ops/self-improve/hda-guard.test.mjs` |
| 5 | Atomic policy promotion, canary regression detection, and idempotent automatic rollback circuit breaker | Auto-pushing commits, live paid LLM runs, or installing background daemons | `scripts/ops/self-improve/promoter.mjs`, `scripts/ops/self-improve/rollback.mjs` | `scripts/ops/self-improve/rollback.test.mjs` |
| 6 | End-to-end offline campaign loop (`harvester`, `proposer`, `runner`, `self-improve-daily`) with hard budget caps and `0600` scorecard | Touching `eval/**`, merge-queue scripts, `apps/web/**`, or `coordinator/runtime/*` | `scripts/ops/self-improve/harvester.mjs`, `scripts/ops/self-improve/proposer.mjs`, `scripts/ops/self-improve/runner.mjs`, `scripts/ops/self-improve/self-improve-daily.mjs` | `scripts/ops/self-improve/loop.test.mjs` |

## User scenario

A newcomer installs Cairn and uses Coordinator and Runner normally without configuring any experiment flags, credentials, or extra accounts; when `CAIRN_ACTIVE_POLICY_FILE` is unset or absent, Cairn runs shipped prompt defaults byte-identically with zero extra latency or cost. Separately, an operator runs the self-improve loop against an isolated bench budget (`<= $0.21` / `<= 2.4M` tokens per dev iteration and `<= $0.64` / `<= 7.1M` tokens / `<= 480` starts per campaign), using sanitized production failure clusters (`memory_correction`, `build.failureCode`, `step.stallState`) to propose bounded `<= 600`-char `ExperimentPolicy` v1 deltas, filtering bad candidates at `$0` cost, gating promotion on 40-pair McNemar + HDA compute/interruption guards and a one-shot 12-pair holdout non-regression guard, and automatically rolling back `active-policy.json` to `priorDigest` if production canary metrics regress or if `active-policy.json` is tampered with or unreadable.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Tampered digest, malformed JSON, missing file, or oversized `active-policy.json` | Service never crashes; logs warning and falls back safely to `null` (shipped defaults) while `CAIRN_EXPERIMENT_POLICY` stays strict fail-closed | `packages/shared/test/experiment-policy.test.ts` | this change |
| Sensitive file paths (`/Users/.../secret-repo/src/auth.ts`), project names, or tokens inside `memory_correction` or `build` errors | `collectFailureClusters` aggregates counts accurately and strips every file path, repo/project name, and token from all output fields | `apps/server/test/self-improve-signals.test.ts` | this change |
| Candidate wins McNemar (`p <= 0.05`, `effect >= 10%`) by inflating median tokens (`+28%`), wall time (`+35%`), or owner interruptions (`+1`) | HDA guard vetoes promotion with `kind: 'discard'` and reason `hda-compute-inflation` or `interruption-regression` | `scripts/ops/self-improve/hda-guard.test.mjs` | this change |
| Candidate delta `> 600` chars, self-contradictory rules, `eval/` or case ID leak, or previously rejected digest | Static linter rejects candidate at `$0` spend before any model start | `scripts/ops/self-improve/linter.test.mjs` | this change |
| Production canary sees `>= 2` same-rule `inTurnIndex` corrections in 24h or `> +10pp` failure rate rise | Circuit breaker atomically restores `priorDigest` (or clears to shipped defaults), blacklists bad digest, and remains idempotent across repeated runs | `scripts/ops/self-improve/rollback.test.mjs` | this change |
| Campaign budget cap, 3 consecutive non-keeps, holdout non-regression failure, or Langfuse outage during harvest | Harvester falls back to local DB signals; runner stops cleanly with `stopReason`, preserves prior retained policy, and writes `0600` scorecard | `scripts/ops/self-improve/loop.test.mjs` | this change |

## Owner decisions (2026-12-02)

- **Q1 = Option A**: 40-pair Dev confirmation handles McNemar significance (`effect >= 10%`, `p <= 0.05`) + HDA guards; 12-pair Holdout runs once as a non-regression guard (`wins >= losses`, `0` critical regressions, HDA bounds) without modifying `eval/**`.
- **Q2 = Option A**: Dual-track promotion via signed `CAIRN_ACTIVE_POLICY_FILE` (`active-policy.json`) with 24h/N-build canary auto-rollback for operators, plus clean candidate policy artifact export for mainline review.
- **Q3 = Option A**: Scope v1 strictly to `ExperimentPolicy` v1 (`coordinatorAppendix` and `runnerAppendix`, delta `<= 600` chars per role).
