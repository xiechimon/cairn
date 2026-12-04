# Cairn Wave 3: Paired Product A/B, Whitelisted Worktree Evolver, and Online Learning Boundary — plan, 2026-12-02

> Status: superseded by the owner on 2026-12-04. The exam families, the paired A/B harness (`experiment`, `calibrate`, `pilot`, `paired`, `scorecard`, `reserve`, `cli-arm` case runner) and `product-ab` were removed from `eval/`; the self-use acceptance evals in `docs/design/self-use-acceptance-evals.md` replace them. What follows is the historical design.


## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| A3 | Paired A/B efficiency and restraint benchmark comparing baseline vs candidate on Cairn product tasks for pass parity, billed-equivalent tokens, wall clock, tool calls, and unnecessary owner interruptions | Auto-promoting PRs from A/B metrics or calling external paid SaaS browser clouds by default | `eval/harness/product-ab.ts`, `eval/harness/product-ab-cli.ts`, `eval/harness/cairn-product-ab.test.ts` | `eval/harness/cairn-product-ab.test.ts` |
| B3 | Whitelisted git-worktree harness evolution allowing isolated edits to prompt/tool/routing files with immutable-kernel path guards (`eval/**`, `scripts/ops/self-improve/**`, `.github/**`, tests) and activation-fired attribution, exporting 0600 reviewable diffs | Allowing edits to tests, scorers, CI workflows, or unsupervised merges to `main` | `packages/shared/src/node/experiment-policy.ts`, `scripts/ops/self-improve/worktree-evolver.mjs`, `scripts/ops/self-improve/worktree-evolver.test.mjs`, `apps/server/test/self-improve-signals.test.ts` | `scripts/ops/self-improve/worktree-evolver.test.mjs`, `apps/server/test/self-improve-signals.test.ts` |
| B4 | Online learning boundary enforcing that runtime user corrections write strictly to inspectable user-visible memories and skills directories rather than mutating shipped system prompt or active policy files | Changing offline `CAIRN_ACTIVE_POLICY_FILE` canary rollback or DB schema migrations | `apps/server/src/services/memory-corrections.ts`, `apps/server/src/services/skills.ts`, `apps/server/test/self-improve-signals.test.ts` | `apps/server/test/self-improve-signals.test.ts` |

## User scenario

When a newcomer chats with Cairn in production, every runtime user correction is saved only into inspectable, editable team/project memories and user-visible skills directories, never mutating shipped prompt code or offline policy bundles. Meanwhile, an operator running the offline self-improvement stack in an isolated git worktree can test whitelisted prompt or routing improvements with strict immutable-kernel protection and activation-hit attribution, compare baseline against candidate in a paired A/B benchmark across pass parity, token/wall/tool-call inflation, and owner interruption restraint, and receive a reviewable `0600` diff patch without risking unsupervised merges to `main`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Candidate keeps accuracy parity on product tasks while inflating tokens > 15%, wall clock > 20%, tool calls > 25%, or asking unnecessary owner questions | Paired A/B evaluator rejects promotion with explicit efficiency or restraint reasons and renders a Markdown delta table | `eval/harness/cairn-product-ab.test.ts` | this change |
| Offline worktree evolver edits `eval/**`, `scripts/ops/self-improve/**`, or tests, or changes whitelisted files that never fire during passing trials | Immutable-kernel guard reverts forbidden files immediately, and activation attribution refuses credit for zero-hit dormant changes | `scripts/ops/self-improve/worktree-evolver.test.mjs`, `apps/server/test/self-improve-signals.test.ts` | this change |
| Runtime correction or skill creation attempts to target a reserved system/policy scope or escape the user-visible skills root | Online boundary validator rejects the write with HTTP 400 while valid corrections persist cleanly to inspectable `agent_memory` and user skill files | `apps/server/test/self-improve-signals.test.ts` | this change |
