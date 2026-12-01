# Ask for Screen Recording and Accessibility during first run — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The Mac desktop app advertises own-computer in remote mode and acts on the viewer's own runner row, found by machine id | Non-Mac shells, CLI-only runners | `packages/shared/src/desktop-shell.ts`, `apps/desktop/src/own-computer.ts`, `apps/desktop/src/main.ts`, `apps/desktop/src/preload.ts`, `apps/web/src/resources/own-computer-panel.tsx` | `apps/desktop/scripts/update-ipc.test.ts` |
| 2 | A per-Mac record of the permission step, seeded as done for installs that existed before this change | Server-side storage | `apps/desktop/src/own-computer.ts`, `apps/web/src/board/mac-permissions-step.ts` | `apps/desktop/scripts/update-ipc.test.ts` |
| 3 | First run shows a skippable third step, the "allow this Mac" step; a second Mac of a set-up team sees that step alone | Changing steps 1 and 2 | `apps/web/src/board/first-run-checklist-model.ts`, `apps/web/src/board/first-run-setup.tsx`, `apps/web/src/routes/board-page.tsx` | `apps/web/test/first-run-checklist-model.test.ts` |
| 4 | One permission row component shared by first run and the Runners drawer, with live status | New permission kinds | `apps/web/src/components/mac-permission-rows.tsx`, `apps/web/src/api/host-permissions.ts` | `apps/web/test/own-computer-panel.test.ts` |

## User scenario

Someone installs Cairn on a Mac and opens it for the first time. After connecting a model and confirming settings, a third step, the "allow this Mac" step, lists Screen Recording and Accessibility, each with one line on what it lets the Coordinator do and a button that opens the right System Settings pane. The status turns to allowed by itself after they flip the switch, with no restart. "Not now" leaves the step, and it is never asked again on that Mac. A second Mac that joins a team already set up sees only this step. Existing installs are not interrupted; they keep the Runners hint. The permissions use no account, payment or key, and the record lives in the app's data folder on that Mac. If the permission binary is missing or the user declines, the rows stay not allowed and the user continues without them.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Fresh Mac, both missing | Third step with two not-allowed rows and a skip | `apps/web/test/first-run-checklist-model.test.ts` | this change |
| Step never blocks the first project | Project creation is not gated by the step | `apps/web/test/first-run-checklist-model.test.ts` | this change |
| Second Mac of a set-up team | One-step page, then the conversation | `apps/web/test/first-run-checklist-model.test.ts` | this change |
| Install that predates the step | No step; Runners hint only | `apps/desktop/scripts/update-ipc.test.ts` | this change |
| Desktop connected to a remote host | Own-computer bridge available and bound to the runner machine id | `apps/desktop/scripts/update-ipc.test.ts` | this change |
| Row that is not the viewer's own Mac | Reported state, no buttons | `apps/web/test/own-computer-panel.test.ts` | this change |
| Remote-mode descriptor on Mac | Own-computer capability allowed | `apps/web/test/desktop-capability-skew.test.ts` | this change |
| Permission granted while the page is open | Row flips to allowed, Continue replaces skip | `apps/web/e2e/first-run-setup.spec.ts` | this change |
