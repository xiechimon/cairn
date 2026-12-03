# Plan Gate

Scale planning to risk so contradictions, missing edges and unclear boundaries are caught before code rather than in a later review.

## Risk Tiers

| Tier | Applies to | Required artifact | Machine check |
|---|---|---|---|
| **Tier 0** | Copy (`i18n/**`), styles (`*.css`, `*.scss`, `styles/**`), pure deletion (only deleted product files), single-file `fix` (write a red-first test first), `docs`, `test`, `ops`, `ci`, `chore`, `security`, or behavior-preserving `refactor` touching neither persisted state nor wire/step protocols | No plan file and no `Plan:` trailer (bug fixes still write a red-first test against the parent source) | `scripts/plan-gate.mjs` skips; `scripts/regression-inversion-gate.mjs` checks `fix` commits |
| **Tier 1** | `feat`, multi-file behavioral change, new mechanism, persisted-state change (`apps/server/drizzle/`, `apps/server/src/db/schema.ts`), wire/step protocol change (`packages/shared/src/protocol/`), or concurrency change | Plan at `docs/design/<slug>.md` opening with a `## Boundaries` table, then the scenario and edge-case table with `Slice/Status` on every edge row and real proving tests | `scripts/plan-gate.mjs` (fast gate and CI `check-core`) + `scripts/regression-inversion-gate.mjs` (CI light and integration) refuse a missing or malformed boundary table, missing proving test files, any unmodified `"this change"` runnable test, tests failing on the commit or passing on the parent |

## Workflow

1. **Split, then draft the plan** at `docs/design/<slug>.md` before writing implementation code. The first section is `## Boundaries`: one row per small piece, naming what is in scope, what is out of scope, the files touched and the red test that proves the piece. A big task is split into small rows; each row has its own boundary and red test and lands on its own through pre-flight and production verification.
2. **Write the red test first** for the row in hand, run it on the parent and see it fail, then implement until it passes. The row's red test is the proof; no separate model review is needed or wanted (owner decision 2026-11-29).
3. **Fill the edge cases**: `## Edge cases` covers states, transitions, every reader and writer, and each failure path. Every row names a repo-relative `Proving test` file path and sets `Slice/Status` to `this change` or `later: <ticket or slice>`.
4. **Implement**: reference `Plan: docs/design/<slug>.md` in the commit trailer of every Tier 1 commit. At least one `Edge cases` row must be marked `this change`, every file named in `this change` rows must exist at the commit, and every `"this change"` runnable proving test file must be added or modified in that commit, pass on the commit itself, and fail when run against the parent product source (`scripts/regression-inversion-gate.mjs`).
5. **Check your own diff row by row**: confirm every boundary row is met, every edge row is proven by its named test (or tracked under `later: <ticket or slice>`), and unrequested behavior is absent. This is the author's diff check, not a separate model review.

## Checks

- `## Boundaries` must be the first level-two section and a table with the columns `In scope`, `Out of scope`, `Files` and `Red test`, plus at least one row.
- Every boundary row fills in scope and out of scope, names at least one repository path under `Files`, and names at least one test file path under `Red test`.
- `## User scenario` is a concrete >=40-character scenario.
- `## Edge cases` is a table with at least two rows, a `Slice/Status` column, a test path in every `Proving test` cell, and `this change` or `later: <target>` in every status cell.
- **Real-model gate for LLM/runtime Tier-1 commits**: Tier-1 commits touching Coordinator, daemon backend (`apps/daemon/src/backend/**`), provider/chief/cache/compaction, or `protocol/chief-tools` paths MUST also include a non-hollow `## Real-model verification` section in the plan and a `Real-Model-Verify: <provider>/<model> | <evidence>` commit trailer (`mock`, `stub`, `fake`, `fixture`, `replay`, `dry-run`, and `localhost` / `127.0.0.1` values are rejected).
- A plan does not need a review section, a verdict, a hash or reviewer model fields. `scripts/plan-gate.mjs --check-file docs/design/<slug>.md` validates the plan standalone.

Use the original plain ATX heading dialect: required headings start at column 1 with `## ` (case-insensitive, no closing hashes). Setext headings and indented ATX headings are ordinary text to this scanner. Do not duplicate a required heading.

## Plan Template (`docs/design/<slug>.md`)

```markdown
# <Feature title> — plan, YYYY-MM-DD

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | <Concrete behavior piece 1> | <What this piece leaves alone> | `apps/server/src/<feature>.ts` | `apps/server/test/<feature>.test.ts` |
| 2 | <Concrete behavior piece 2> | <What this piece leaves alone> | `apps/web/src/<feature>.tsx` | `apps/web/e2e/<feature>.spec.ts` |

## User scenario

Newcomer first: where a first-time user meets this change, what they already need to know, what accounts/keys/storage it uses, and what they see when it fails.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| <Empty / missing / invalid input> | <Exact UI, API, or CLI outcome> | `apps/server/test/<feature>.test.ts` | this change |
| <Offline / restart / repeated press / concurrent writers / old+new version> | <Exact recovery or failure behavior> | `apps/web/e2e/<feature>.spec.ts` | later: <ticket or slice> |
```

## Anti-Rationalization Table

| Excuse | Reality |
|---|---|
| "This is too simple — no plan needed" | Simple Tier 1 features still hide empty, offline, reload, and repeated-press edges. Keep the plan to one page, never zero pages. |
| "I tested it manually" | Manual clicks vanish on the next commit and miss concurrent or failure paths. Every edge row names the automated test that proves it. |
| "I will add edge cases or tests later" | Unplanned edges surface late and multiply pre-flight loops. Either write the proving test in `this change` (red against parent) or mark `Slice/Status` as `later: <ticket or slice>`. |
| "One boundary row can carry the whole task" | A row that mixes designs, files or failure paths cannot name one red test. Split it until each row has one boundary and one red test. |
| "I will write the plan after coding" | That is post-hoc documentation, not planning. Writing the boundaries first exposes contradictions before code exists. |
| "Requirements are obvious" | Obvious requests carry implicit assumptions. Boundary rows, out-of-scope cells and edge cases surface them early. |
