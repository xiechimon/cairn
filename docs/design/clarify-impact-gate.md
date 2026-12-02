# Clarify Impact Gate and Settle Delivery Clarity — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Add optional `withPlan` boolean on Coordinator `create_todo` that threads through `startThreadBuild` and `startBuilds` so `code` tasks with `withPlan: true` store `build.withPlan = true` and enqueue an initial `plan` step (`startBuilds` default stays `withPlan: false` and `session` step). | Auto-enabling `withPlan` for non-`code` tasks, DB schema migrations, or IM/PR Direct-Pass routing. | `packages/shared/src/protocol/chief-tools.ts`, `apps/server/src/services/build-start.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/chief-tools.ts` | `apps/server/test/chief-tools.test.ts` |
| 2 | Update `COORDINATOR_SYSTEM_PROMPT` `<asking>` rule to gate clarify vs direct execute vs `withPlan` by impact radius and reversibility while keeping prompt length bounded (`<= 3,000` chars), and clarify `settleDeliveryBlock` `!record.hasChanges` wording so empty-diff wakes warn Coordinator not to claim commits or PRs. | Scheduled Reflect silence rules, Direct-Pass owner allowlists, and Web UI DAG grouping. | `apps/server/src/services/chief/prompts.ts` | `apps/server/test/coordinator-prompts.test.ts` |

## User scenario

When a first-time user asks the Coordinator to do something broad and risky like migrating authentication or refactoring payments without naming targets, the Coordinator asks one short clarifying question instead of launching speculative work; when the user gives a clear high-impact engineering instruction (or when an execution wake completes with zero git diff), the Coordinator either plans first via `create_todo({ withPlan: true })` so the user approves the plan before edits happen, or accurately reports that no code changes or PR were produced.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Coordinator calls `create_todo` with `withPlan: true` on a `code` task | Build row records `withPlan = true`, initial step has `kind = 'plan'`, and completion transitions to confirmation phase before code execution | `apps/server/test/chief-tools.test.ts` | this change |
| Coordinator calls `create_todo` without `withPlan` (or on non-`code` output) | Existing default behavior is preserved (`withPlan = false`, initial step has `kind = 'session'`) | `apps/server/test/chief-tools.test.ts` | this change |
| Coordinator protocol schema exposes `withPlan` parameter cleanly | `CHIEF_REMOTE_TOOLS` `create_todo` parameter schema includes `withPlan` boolean without breaking prompt/schema invariants | `packages/shared/test/chief-tools.test.ts` | this change |
| Wake settles with `hasChanges: false` (`wake:settle`) | Prompt explicitly tells Coordinator there are zero branch changes and no commits/PR were generated, preventing fabricated delivery claims | `apps/server/test/coordinator-prompts.test.ts` | this change |
| `COORDINATOR_SYSTEM_PROMPT` updated with impact-radius clarify guidance | Prompt remains `<= 3,000` characters and explicitly distinguishes ambiguous/high-impact asks from clear reversible tasks | `apps/server/test/coordinator-prompts.test.ts` | this change |
| Out-of-scope follow-ups routed into an existing thread or third-party PR comments | Handled by owner allowlist and worker `hand_back` boundary | `apps/server/test/direct-pass.test.ts` | later: slice-3-direct-pass |
