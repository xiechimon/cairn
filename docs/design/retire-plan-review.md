# Retire the independent plan review — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Replace the required `## Review`, `Reviewer-Model` and `Plan-SHA256` with a required first `## Boundaries` table; keep the scenario and edge-case checks. | Any change to proving-test inversion or Tier 1 classification. | `scripts/plan-spec.mjs`, `scripts/plan-gate.mjs` | `scripts/plan-gate.test.mjs` |
| 2 | Prove the new contract: a plan with no review passes, a plan with no boundary list fails, and a malformed boundary row fails. | Reviewing an existing plan or head with a model. | `scripts/plan-gate.test.mjs`, `scripts/regression-inversion-gate.test.mjs` | `scripts/plan-gate.test.mjs` |
| 3 | Rewrite the living plan-gate guidance, dispatch pointer and landing mechanics around the boundary list. | Dated design records and lessons that describe the old review. | `docs/ops/plan-gate.md`, `AGENTS.md`, `docs/README.md`, `docs/agent-dispatch-prompts.md`, `docs/design/preflight-ci-verification.md` | `scripts/doc-retired-terms-gate.test.mjs` |
| 4 | Register `Reviewer-Model`, `Plan-SHA256` and the review verdict as retired names. | Any other retired term or baseline entry. | `scripts/doc-retired-terms.json`, `scripts/doc-retired-terms-gate.test.mjs` | `scripts/doc-retired-terms-gate.test.mjs` |
| 5 | Record this change in the plan-gate's own format with no review section. | Product runtime code, the merge queue and `eval/**`. | `docs/design/retire-plan-review.md` | `scripts/plan-gate.test.mjs` |

## User scenario

A contributor or agent drafts a Tier 1 plan and meets the gate. Before, the plan needed a second model to read it and a hash binding that went stale on every edit; now the plan opens with the pieces of work, what each piece leaves alone, the files it touches and the test that must fail first. The gate explains exactly which boundary cell or edge row is missing, and the author checks their own diff against those rows.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A plan has no review section | The gate passes when the boundary and edge tables are complete | `scripts/plan-gate.test.mjs` | this change |
| A plan has no boundary list | The gate fails and names `## Boundaries` | `scripts/plan-gate.test.mjs` | this change |
| A boundary row leaves scope, files or red test empty | The gate fails and names the missing cell | `scripts/plan-gate.test.mjs` | this change |
| A boundary row names a source file as its red test | The gate fails because no test path is present | `scripts/plan-gate.test.mjs` | this change |
| A living doc still tells an agent to get an independent review | The retired-terms gate fails on the new mention | `scripts/doc-retired-terms-gate.test.mjs` | this change |
| A Tier 1 commit lands after this change | Its plan passes the gate without a review section | `scripts/plan-gate.test.mjs` | later: first Tier 1 landing after this change |
