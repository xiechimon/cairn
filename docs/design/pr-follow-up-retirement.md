# The task owns its PR follow-up — plan, 2026-11-30

Owner decision 2026-11-30: after a task's model finishes, Cairn stops running its own follow-up machinery around PRs, reviews and merges; the user and the task model decide. Source audit: `~/Pictures/cairn-review/amp-alignment/audit-2026-11-30.md` items 5, 6, 10 and 12.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Delete PR babysitting: CI-fix rounds, merge-conflict rounds, `@codex review` re-requests, review-fix wakes, the `cairn-review-hold` draft label and Mergify queue waits; keep the PR panel's PR and CI facts, and stop any worker wake | The PR panel itself, `requestMerge`, GitHub check display, autonomy recovery and the owner's own automations | `apps/server/src/services/ci-loop.ts`, `apps/server/src/services/pr-watch.ts`, `apps/server/src/services/pr-wakes.ts`, `apps/server/src/services/ci-grind-poll.ts`, `apps/server/src/services/ci-fix-prompts.ts`, `apps/server/src/services/ci-review-reconcile.ts`, `apps/server/src/services/pr-review-findings.ts`, `apps/server/src/lib/github-review-findings.ts`, `packages/shared/src/records/prompts.ts` | `apps/server/test/pr-follow-up-retirement.test.ts` |
| 2 | Delete the held second-rejection rework: `research-stuck.ts`, the stuck-research trigger, the `research-wait` step hold and its scheduler release; the user's rework message reaches the task directly | Ordinary agent-initiated research tasks and the persisted `research-stuck` source kind on old rows | `apps/server/src/services/research-stuck.ts`, `apps/server/src/services/research-trigger.ts`, `apps/server/src/services/build-step-action.ts`, `apps/server/src/services/scheduler.ts`, `apps/server/src/services/retry-lessons.ts` | `apps/server/test/research-rework-direct.test.ts` |
| 3 | Retire the `review` task phase: stop returns `stopped`, a merged PR is `done`, a closed PR is `closed`; remove the phase from the shared enum, transitions, ownership, search, board drops, UI copy, fixtures, readers and writers, and migrate stored rows to `done` | AI review step kind, plan confirm phase, info-report body rendering and the PR panel states `open`, `draft`, `merged` and `closed` | `packages/shared/src/phase.ts`, `apps/server/src/services/phase.ts`, `apps/server/src/services/owner.ts`, `apps/server/src/services/ci-loop.ts`, `apps/server/src/services/pr-watch.ts`, `apps/server/src/services/build-github-merge.ts`, `apps/server/drizzle/0293_retire_review_phase.sql`, `apps/web/src/phase.ts`, `apps/web/src/board/thread-copy.ts` | `apps/server/test/review-phase-retirement.test.ts` |
| 4 | Remove the extra merge gates: patch-digest checking, base re-checks, project `localChecks` and merge re-authorization; keep the Merge button, merge-on-request, the dirty-checkout hold and plain failure reasons with conflicting files | The GitHub merge path, the plain-folder merge action and conflict-free fast-forward atomicity | `apps/daemon/src/merge-decision.ts`, `apps/daemon/src/local-merge.ts`, `apps/daemon/src/step-local-merge.ts`, `apps/server/src/services/local-merge.ts`, `packages/shared/src/protocol/claim-payload.ts`, `packages/shared/src/protocol/machine-wire.ts` | `apps/daemon/test/merge-gates-retirement.test.ts` |
| 5 | Record the retirement in living docs and the retired-term gate, and delete the unused CJK allowlist row | Dated research and design records | `docs/feature-map.md`, `docs/design/todo-state-machine.md`, `scripts/doc-retired-terms.json` | `scripts/doc-retired-terms-gate.test.mjs` |

## User scenario

A newcomer connects a GitHub project, asks for a small fix, and the agent opens a PR and ends its turn. The task shows Done. When a check on that PR goes red, a reviewer comments, or the base branch moves, nothing new starts and no comment appears on the PR; the PR panel still shows the PR, its checks and its state, and the person can send the thread a message if they want the agent to act. A second correction in that thread goes straight to the agent instead of waiting behind an unrequested research task. A stopped task whose agent had already finished a step shows Stopped, not Waiting for review. If the PR is merged on GitHub the task shows Done, and if it is closed without merging the task shows Closed. The Merge button still lands a local delivery, and when the default branch has moved it either lands a merge or says which files conflict; only uncommitted changes in the person's checkout stop it. Nothing new is asked of the user: no account, key or setting moves.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| A red check, a merge conflict, a review comment or a Mergify wait on an open PR | The PR panel shows the check state; no step is enqueued, no steer is queued and no comment or label is written | `apps/server/test/pr-follow-up-retirement.test.ts` | this change |
| A stopped task whose last finished step was a build | Stopped, with its changes and report still shown | `apps/server/test/review-phase-retirement.test.ts` | this change |
| The PR behind a done task is merged, then closed unmerged, on GitHub | Done, then Closed; the task never enters a review state | `apps/server/test/review-phase-retirement.test.ts` | this change |
| A second rework message after a second rejection | The message is appended to the task immediately and no research task appears | `apps/server/test/research-rework-direct.test.ts` | this change |
| The default branch moved before a local merge, with no overlapping files | The delivery lands as a merge commit; both sides' work stays | `apps/daemon/test/merge-gates-retirement.test.ts` | this change |
| The default branch moved and both sides changed the same file | The merge fails with `有冲突：file.ts` and the default branch is unchanged | `apps/daemon/test/merge-gates-retirement.test.ts` | this change |
| The checkout has uncommitted changes | The merge holds and names the dirty checkout; files and index stay untouched | `apps/daemon/test/merge-gates-retirement.test.ts` | this change |
| A stored task still has phase `review` | The migration leaves it Done and its history intact | `apps/server/test/review-phase-retirement.test.ts` | this change |

## Out of scope

- Retry policy, the quota wait, model fallback and the Coordinator's code-editing limits (other audit items).
- The AI review step kind (`step.kind === 'review'`), the confirm phase and the plan gate.
- GitHub branch protection and the GitHub merge API's own checks.
