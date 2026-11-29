# Run-trace link in place — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The packaged Coordinator failure journey walks the trace tab the `看轨迹` link opens in place: the failure shows first, Escape returns to the conversation, and the status mark opens the newest run with no separate run page | Release workflow, run-trace data, REST responses, server projection | `apps/desktop/scripts/journeys/coordinator-turn-failure.mjs` | `apps/desktop/scripts/journeys/coordinator-turn-failure.mjs` (run by `desktop-release` `verify-arm64-journeys`, timed out on `waitForURL(/\/app\/runs\//)` at `1a1804bb1`) |
| 2 | Escape closes the trace tab and returns to the conversation on the Coordinator home and in the task panel; Escape while typing in the trace search still types and does not close the tab | Tab switching, ledger filters, selection, export, old bookmarks, routing | `apps/web/src/board/home-c.tsx`, `apps/web/src/board/side-chat.tsx`, `apps/web/src/runs/trace-nav.ts` | `apps/web/e2e/run-trace.spec.ts` |

## User scenario

A Coordinator turn fails. The failure card offers `看轨迹`; today it opens the trace tab beside the conversation with the failed step selected, and pressing Escape does nothing, so a keyboard user cannot return to the conversation without finding the `对话` tab. Before `1a1804bb1` the run page was a dialog that Escape closed; the shared tab kept the tab but lost that dismissal. Escape closes the tab again on both surfaces, and the packaged release journey asserts that path instead of the retired `/app/runs/<id>` page.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Failed turn opens the trace from its `看轨迹` link | Trace tab beside the conversation, run selected, failure shown first, no page navigation | `apps/web/e2e/run-trace.spec.ts` | this change |
| Escape on the open trace tab | Back to the conversation, trace view gone, URL without `trace` | `apps/web/e2e/run-trace.spec.ts` | this change |
| Escape while focus is in the trace search field | The key edits or dismisses the field only; the tab stays open | `apps/web/e2e/run-trace.spec.ts` | this change |
| Escape in a task trace tab | Return to the task conversation; the task panel stays open | `apps/web/e2e/run-trace.spec.ts` | this change |
| Status mark pressed after closing the trace | Trace tab with the newest run open and no run selected in the URL | `apps/desktop/scripts/journeys/coordinator-turn-failure.mjs` | this change |
| An open dialog or menu over the trace | Escape dismisses that surface; the trace tab stays | `apps/web/e2e/run-trace.spec.ts` | later: existing dialog shell tests |

## Out of scope

- No change to the release workflow, the run-trace read model, filters, selection, export, bookmarks or routing. The `看轨迹` link keeps opening the trace tab in place; the retired `/app/runs/*` page stays retired.
