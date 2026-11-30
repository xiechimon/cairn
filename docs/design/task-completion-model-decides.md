# A task ends when its own model ends the final turn — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Delete the shared completion judge: `evaluateStepAcceptance`, the one-turn acceptance nudge prompt, `parseMissingEvidenceLine`, the edited-path reader and the `missingEvidence` record field | Real failure states (crash, offline runner, quota wait, user stop) stay; the agent report, changed files, branch, commits and attachments stay as display facts | `packages/shared/src/records/acceptance.ts`, `packages/shared/src/records/index.ts`, `packages/shared/src/records/todo.ts` | `apps/server/test/task-completion-model-decides.test.ts` |
| 2 | Server completion: a build step that ends successfully finishes the task, whatever it attached, pushed or produced; delete the `acceptance-blocked-<stepId>` card, the `Not delivered` card, the unpushed block, the deliverable-manifest rejection, the Coordinator acceptance handoff and the missing-evidence projection | Merge steps, the plan-document handoff, pending worker questions, undelivered question answers, retries and the failure report keep their behavior | `apps/server/src/services/build-step-complete.ts`, `apps/server/src/services/build-undelivered.ts`, `apps/server/src/services/worker-question-store.ts`, `apps/server/src/services/thread-message.ts`, `apps/server/src/services/owner.ts`, `apps/server/src/services/stall-monitor.ts`, `apps/server/src/services/todos.ts`, `apps/server/src/services/machine-finish-step.ts`, `apps/server/src/services/machine-deliverables.ts`, `apps/server/src/services/transcript-origin-backfill.ts` | `apps/server/test/task-completion-model-decides.test.ts` |
| 3 | Worker prompts stop ordering proof before finishing: rewrite `SESSION_BRIEF` and `SESSION_REWORK_BRIEF`, archive the current text in the legacy lists, and drop the proof mandate from the worker system prompt and `ask_user` description | `attach_file` stays available and its attachment guidance for deliverables and design mockups stays; repository rules and the evidence limits checklist still tell the agent to verify its own work | `packages/shared/src/records/prompts.ts`, `apps/daemon/src/step-prompt.ts`, `packages/shared/src/protocol/chief-tools.ts` | `packages/shared/test/session-brief-guidance.test.ts` |
| 4 | Web surfaces stop rendering `还缺：{missing}`: remove the field from the display record, mapper, task row, working row, thread status line and the English translation | Review, question, retry, quota and platform-wait copy keep their precedence | `apps/web/src/api/mappers.ts`, `apps/web/src/fixtures/records.ts`, `apps/web/src/board/tasks-panel.tsx`, `apps/web/src/board/tasks-sections.ts`, `apps/web/src/board/side-chat.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/tasks-sections.test.ts` |
| 5 | Record the retirement: add the retired names to the doc gate and remove the deleted file from the CJK allowlist | Dated design and research records stay untouched | `docs/design/task-completion-model-decides.md`, `scripts/doc-retired-terms.json`, `scripts/cjk-literal-allowlist.json` | `scripts/doc-retired-terms-gate.test.mjs` |

## User scenario

A newcomer installs Cairn, adds a local folder that is not a git repository, and asks for a one-line change in a text file. The agent edits the file, says what it changed, and ends its turn; the task shows Done with the changed file and the agent's own report, with no screenshot upload, no extra turn and no question card. The same person asks a research question in the research project: the answer stands as the finished task instead of waiting in Review for a Coordinator reply. Nothing new is asked of them: no accounts, keys, settings or stored data move, and everything the task produced stays attached to its conversation. A runner crash, a stop, a quota wait or a question the agent asked still show as such, because those are facts about the run, not a judgement of the work.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Code-edit task in a GitHub project ends with an attachment missing and a local commit unpushed | Done, with the branch and commit shown as facts; no nudge turn, no `acceptance-blocked` card | `apps/server/test/task-completion-model-decides.test.ts` | this change |
| Code-edit task in a non-git local folder ends with no attachment, or with no file change at all | Done in both cases; no `Not delivered` card and no `needs_input` phase | `apps/server/test/task-completion-model-decides.test.ts` | this change |
| Research or answer-only task ends with prose only | Done when the final turn ends, instead of Review | `apps/server/test/task-completion-model-decides.test.ts` | this change |
| Agent process crashes mid-turn | Failed, with the existing failure report; no completion card and no Done | `apps/server/test/task-completion-model-decides.test.ts` | this change |
| A legacy stored record still carries `missingEvidence` | The task row renders its ordinary phase copy; the missing-evidence phrase is never shown | `apps/web/test/tasks-sections.test.ts` | this change |

## Scope

1. Remove every product-side completion judge from `packages/shared` and delete its tests: `acceptance.test.ts`, `done-in-prod-acceptance.test.ts`.
2. Remove the server judges and their cards, keep the real failure and question states, and delete `acceptance-gate.test.ts` and `done-in-prod.test.ts`; rewrite the delivery assertions in `task-stall-needs-input.test.ts` and `artifact-gate.test.ts` to expect Done.
3. Rewrite the worker briefs and archive the old text so transcript origin backfill still tags historical rows `synthetic`.
4. Remove the web indicator and its test, and keep the task row copy for every real phase.
5. Add the retired names to `scripts/doc-retired-terms.json` and delete the unused CJK allowlist row.

## Out of scope

- The plan-document gate, merge steps, CI fix rounds, question cards the agent asks itself, retry policy and the quota wait.
- The legacy `verify` step kind and `attach_file` itself.
- Dated design and research records that describe the retired gate.
