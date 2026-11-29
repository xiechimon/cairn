# Run log dialog and quiet notices above the composer — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The run log opens as a dialog: the status mark, a failed turn's `详情` link, the task menu's run entry and old run bookmarks open `RunTraceView` inside the page-sized `RouteDialog` titled `运行记录`; the Conversation / Trace tabs are removed; Escape, the close button and a click outside close it and return focus; at 390px it is a full-height sheet | The server run-trace API and export | `apps/web/src/runs/run-trace.tsx`, `apps/web/src/overlay/route-dialog.tsx`, `apps/web/src/board/home-c.tsx`, `apps/web/src/board/side-chat.tsx`, `apps/web/src/runs/trace-nav.ts` | `apps/web/e2e/run-trace.spec.ts` |
| 2 | Every status notice above the composer (connection lost, Coordinator outage, queue wait, fallback model, task quota wait) is one left-aligned `NoticeLine layout="plain"` row: icon, one short what-and-when line, the reason behind an `InfoTip`, at most a ghost action; the task quota wait moves from the header banners to the composer notice slot | Which reason the server picks for an outage; the setup prompt; the transcript Runner-offline card | `apps/web/src/components/chat/notice-line.tsx`, `apps/web/src/chief/chief-outage-banner.tsx`, `apps/web/src/chief/turn-failure.tsx`, `apps/web/src/board/quota-notice.tsx`, `apps/web/src/routes/board-page.tsx`, `apps/web/src/board/home-banners.ts` | `apps/web/e2e/quota-wait-board.spec.ts` |
| 3 | The run log body is the trajectory of prototype direction 1, matched feature by feature against DeepSeek Harness's Trajectory view: conversations on the left; trigger filter, a problems-only switch, search, an actual-duration toggle and a fold-tool-calls toggle; three time lanes (input, model, tools) whose bars select their step, with the selection outlined and search dimming the rest; numbered turns, earlier turns folded, the open turn's steps as one row each (kind, `name args → result`, waiting and error marks, duration and tokens); an inspector with per-kind tabs (summary, arguments, result, raw, timing), the parent step link, model, usage and throughput; footer usage popovers (model and tool time, throughput; uncached input, cache read and write, output, cache hit). A reply that repeats a `notify_user` message and the wake marker line never show | New telemetry the runtime does not record: tool schemas, the system prompt and tool list, time to first token, context-window share; a resizable inspector | `apps/web/src/runs/run-trace.tsx`, `apps/web/src/runs/run-items.ts`, `apps/web/src/fixtures/run-trace.ts` | `apps/web/test/run-trace-model.test.ts` |
| 4 | A Coordinator settle reply carries no `详情` text link under its bubble; the settle prompt asks the reply's first sentence to name the task with its task link, which opens the task panel | The settle notice's tone and length rules | `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/api/mappers.ts`, `apps/server/src/services/chief.ts` | `apps/server/test/chief-settle-wake.test.ts` |
| 5 | The failed-turn card above the composer is the same one-row notice: icon, the short reason with its guidance behind an `InfoTip`, the first suggested action as the one filled button and the rest as ghost text, `详情` opening the run-log dialog at that turn (the inline raw-error box only when the turn has no run), and `收起` on the same row; the stream marker for an older failed turn uses the same `详情` link | The failure classification and its copy | `apps/web/src/chief/turn-failure.tsx`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/runs/run-trace-link.tsx`, `apps/web/src/chief/chief-conversation.tsx` | `apps/web/e2e/chief-turn-error.spec.ts` |

## User scenario

Someone who installed Cairn today sends the Coordinator a message, sees the status mark turn red, and clicks it to see what went wrong. Before, the conversation was swapped for a Trace tab they had to find their way back from; now the run log opens over the conversation and closes with Escape or a click outside, back where they were. When their model subscription runs out while tasks wait, they see one quiet line right above the composer, `Doubao 额度空，1 个任务挂起等额度 · 10:30 恢复`, with the model and details behind the info icon, instead of a banner over the chat header. No account, key, payment or setting is involved. The owner: `轨迹又是什么鬼啊？不应该是点击这个直接查看吗？``弄一个点击，然后弄一个弹窗就行了``都说了这个样式不要这样，还没修复`.

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| Click the status mark or `详情` | The `运行记录` dialog over the conversation, ledger and inspector | Sets the existing `trace`/`run`/`step` params | None |
| Coordinator unavailable | `Coordinator 暂时不可用 · 10:30 自动再试`, info tip, ghost `给 Coordinator 换模型` | Same outage selection as before | None |
| Tasks wait for quota | One line above the composer naming the lane and resume time | Same quota projection, new place | None |
| A turn fails | `这一轮没有完成 ⓘ 重试 打开模型设置 详情 收起` on one row; `详情` opens the run log at that turn with the raw error in the inspector | Same failure classification; the link sets `trace`/`run` | None |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Open from the mark, close with the close button | Dialog shows ledger and inspector over the conversation; closing clears `trace=1` and focus returns to the mark | `apps/web/e2e/run-trace.spec.ts` | this change |
| Click outside the dialog | Dialog closes and `trace=1` is cleared | `apps/web/e2e/run-trace.spec.ts` | this change |
| Escape inside the search field, then outside it | First Escape clears or blurs search only; the second closes the dialog | `apps/web/e2e/run-trace.spec.ts` | this change |
| Task run log, Escape | Only the dialog closes; the task panel stays open | `apps/web/e2e/run-trace.spec.ts` | this change |
| Run log at 390px width | Full-width, full-height sheet with one pane at a time and no horizontal overflow | `apps/web/e2e/run-trace.spec.ts` | this change |
| Quota wait with an otherwise free notice slot | The quota line sits directly above the composer and not in the header banners | `apps/web/e2e/quota-wait-board.spec.ts` | this change |
| Outage at 390px | One line under 48px tall; the reason opens from the info tip | `apps/web/e2e/chief-home-busy.spec.ts` | this change |
| Click a bar in the time lanes | That step is outlined in the lanes, highlighted in the ledger and shown in the inspector with its turn and step number | `apps/web/e2e/run-trace.spec.ts` | this change |
| A wake turn whose reply repeats the notification | One `notify_user` row; the repeated reply row is gone | `apps/web/test/run-trace-model.test.ts` | this change |
| Fold tool calls | Consecutive successful calls become one `N 次工具调用 · names` row that expands on click; a failed call stays its own row | `apps/web/e2e/run-trace.spec.ts` | this change |
| Older runs not loaded yet | Turn numbers are left out until the whole list is loaded, so a number never shifts | `apps/web/e2e/run-trace.spec.ts` | this change |
| A settled task reply | No `详情` link under the bubble; the task name inside the reply opens the task | `apps/web/e2e/chief-thread-report.spec.ts` | this change |
| A failed turn that has a run | One row with the reason, the filled first action, `详情` and `收起` on the same line; `详情` opens the run log at that turn | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| A failed turn without a run | `详情` unfolds the guidance and raw error under the row, as before | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| Failure card at 390px | The reason is never cut; the actions wrap to a second line inside the card | `apps/web/e2e/chief-turn-error.spec.ts` | this change |
| Run log for a busy project | Projects on the left with problem counts and the selected project's tasks nested under it; one compact row per step with a neutral kind badge, an errored call's badge in ink; folded turns as one row each with ✓ or ✕, time, duration and tool count | `apps/web/e2e/run-trace.spec.ts` | this change |

## Out of scope

- The server's outage reason selection (`chiefOutage` in `apps/server/src/services/chief.ts`); no reproducible wrong-reason case was found.
- The setup prompt keeps its card form.
- Recording tool schemas, the system prompt, time to first token or context-window share; the trajectory shows only what the runtime already records.
