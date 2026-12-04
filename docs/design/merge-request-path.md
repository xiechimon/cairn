# Owner merge requests: one tool rule and a Coordinator that merges when asked — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| A | One resolution of a team's work policy (the stored row, else the default a new team is seeded with) feeds both the claim the runner receives and the server's merge pre-check; one shared predicate (`missingMergeTools`, the push switch) judges a merge on both sides; the server applies it exactly where the runner does (local git merges and runner merge steps), so a merge the runner would refuse is refused before any step exists | The GitHub PR merge the server performs itself, plain-folder merges (no tool check on either side), the merge-switch vocabulary itself, any UI | `apps/server/src/services/routing-rules.ts`, `apps/server/src/services/routing-migration.ts`, `apps/server/src/services/build-merge-permission.ts`, `apps/server/src/services/build-merge-request.ts`, `apps/server/src/services/build-github-merge.ts`, `apps/daemon/src/step-local-merge.ts`, `apps/daemon/src/step-preflight.ts`, `packages/shared/src/records/agent.ts` | `apps/server/test/merge-request-tools.test.ts` |

## User scenario

Someone installs Cairn today, adds a local Git folder as a project and asks the Coordinator for a change. The task finishes on its work branch and the task card says done. They write "please merge it". Before this change the server accepted the merge (202), the runner refused it because the session work policy carries only the default push switch ("Local merge requires merge and push permission"), and the finished task turned failed with nothing landed. After this change the runner judges the merge by the same rule the server checked, the merge lands on the project's main branch and the task stays done. A team whose policy really lacks the push switch gets a 403 naming it at once, and its task stays done.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Team has no stored session policy (a stack started without the boot seeding) | The merge is accepted, the runner's check passes, the task stays done; the claim carries the default push switch and every team skill, like a seeded team | `apps/server/test/merge-request-tools.test.ts`, `apps/server/test/routing-rules.test.ts` | this change |
| Team has the default seeded policy (push only), as every installed server does | The merge is accepted, the runner's check passes, the task stays done | `apps/server/test/merge-request-tools.test.ts` | this change |
| Policy first written through `PATCH /api/teams/:id/work-policies/session` with only secrets | The new row starts from the default tools, so merges and pushes keep working | `apps/server/test/merge-request-tools.test.ts` | this change |
| Policy stored without the push switch | `POST /api/builds/:id/merge` answers 403 naming the push switch; no merge step is created; the task stays done | `apps/server/test/merge-request-tools.test.ts` | this change |
| Runner receives a merge step whose tools lack push (stale claim) | The step fails before any session or repository write, naming the push switch | `apps/daemon/test/step-local-merge.test.ts`, `apps/daemon/test/step-preflight.test.ts`, `apps/daemon/test/runner-local.test.ts` | this change |
| Old runner (requires the merge switch too) against a new server | Unchanged from today until the runner updates: the runner refuses and the task turns failed | `apps/daemon/test/runner-local.test.ts` | later: runner auto-update |
| Owner asks the Coordinator to merge a finished delivery | `merge_builds` runs, or the reply names the reason it cannot | `apps/server/test/merge-request-tools.test.ts` | later: slice B |
