# Compaction quality: keep what matters, show what was compacted — plan, 2026-11-28

## User scenario

Newcomer first. A person who installed Cairn this morning talks to their Coordinator for a few hours: a long task list, a failed task, a decision they changed their mind about. Nothing here needs a new account, key, payment or storage choice — it is the same chat, the same tasks, the same local database.

Two things they meet as loss. First, once the chat is long enough, Cairn quietly replaces the older part of the model context with a summary. That summary was built from user and assistant prose only: every file path, issue number, task id, URL and error message that lived in a tool result is gone, so the Coordinator may ask "which task?" about work it started an hour ago — even though Cairn still stores those tool results. Second, they can see the chat answering from a shorter memory but there is no marker of where it happened and no way to read the older part again in the chat.

With this change, at compaction the summarizer input gains a bounded extract of each tool result; the stored summary gains a structured state block built from the database (running tasks with ids, promises to report back, open questions) instead of generated; the history tools finally read the tool results Cairn already kept, so the archived conversation is searchable and pageable per thread; the chat shows one quiet divider at the point of compaction whose panel pages the original; and a task run whose runtime compacted its own context records one line in its trace.

Why now: the Coordinator already spends turns answering "what was that path / issue / task" from memory, and long owner threads lose task ids across compaction (owner decision, 2026-11-28). The data to fix this is already local, and today it is thrown away on purpose: the mirror stores every tool call with its full result (`coordinator/runtime/mirror.ts` writes `result: result.content`), yet `messageText` renders every one of those rows as `payload omitted`, so 100% of pre-compaction tool results are invisible to `search_history`/`read_history` (code fact, reproducible with the history tools' test harness). The summary prompt never asks for a state block even though running tasks, watches and pending questions are queryable. Nothing needs a new mechanism, only the existing one done properly.

| Situation the user meets | What they see | What the system does | Wait / cost |
|---|---|---|---|
| A long chat compacts in the background | Chat keeps working; one quiet divider appears at the end of the older part | Summarizer input gains bounded tool-result extracts; stored summary gains a database-built state block | No user wait; same number of summary calls, each at most a few hundred characters larger per tool result |
| They ask about a path, issue number or error from before compaction | Correct answer, or a history read that returns the tool result | `search_history`/`read_history` render the tool results already in `chief_message` | One extra tool call at most |
| They press the divider | A read-only panel with the older conversation, paged | Reads canonical messages older than the recorded boundary | Under 200 ms, local database |
| Several compactions over days | Dividers only where compaction really happened | One small metadata row per segment, fixed id, idempotent on replay; no copied text | None |
| A task runtime compacts its own context | One line in that run's trace saying the context was compacted | The runtime's boundary is recorded; Cairn never replaces it | None |
| The marker write fails | Compaction still succeeds; no divider | Failure reported to the compaction failure sink under stage `archive` | None |

## Scope

1. **Tool-result extracts (gap 1).** `transcriptLines` keeps a bounded extract for every `toolResult` message instead of dropping it: head, up to six distinct identifiers (URL, file path with optional line, `#n`, task/step/message id, exit code), an error's first line verbatim, and the tail when the text is cut; hard cap 800 characters per result. Tool-call arguments stay bounded as today. The same lines feed the memory-flush transcript. Input growth is measured in the long-transcript proving test and asserted bounded (`<= 800` characters per result, so one 40k batch gains at most tens of KB, and the test records the before/after chunk count).
2. **Structured summary plus a database-built state block (gap 2).** `COORDINATOR_SUMMARY_PROMPT_HEAD` requires five sections: user decisions verbatim with their `#n`, commitments and what each waits on, open questions, tasks in flight with ids and phase, exact identifiers and error text. After folding, the Coordinator hook appends a `<cairn-compaction-state>` block built from the database — running tasks for the thread's scope, the team's watches for this thread (what the Coordinator promised to report back), and pending questions — capped at 1,500 characters. The next fold strips a trailing block with that exact marker and rebuilds it, so it is current, single and never nested. If the database read fails, the summary is still placed (reported, block omitted). With no thread id (unit use) no block is written.
3. **Searchable history, not a second copy (gap 3).** The compacted original is already canonical: `chief_message` is never deleted by compaction and the mirror stores each tool call with its full result. The defect is rendering, not storage: `messageText` returns `[toolcall: name; payload omitted]`, so `search_history` and `read_history` cannot see paths, ids, errors or final values that live in tool results. `messageText` now renders the result text (bounded per message by the tools' existing read limits), and search matches against a bounded rendering (20,000 characters, head + tail with a cut marker) to keep a scan's cost bounded. Their descriptions and the summary prompt say compacted segments are covered. Nothing is copied, so there is no size cap, no GC and no duplicate history.
4. **Divider and the original (gap 4).** When a compaction succeeds, the hook writes one small `chief_message` row of role `system`: `{kind: 'compaction', firstKept, entries, boundaryAt}` with id `compaction-<threadId>-<firstKept>` (idempotent on replay, so no duplicate divider), published through the conversation stream like every other notice. `boundaryAt` is the `createdAt` of the mirrored row for `firstKept`, resolved through `coordinator_entry`; when it cannot be resolved the divider still appears and the panel falls back to the previous divider. The thread page projects that row down to `{kind: 'compaction', id, createdAt}`. The chat renders it with the existing `Marker variant="separator"` inside `NoticeLine` (the same quiet divider `StoppedRow` and note rows use), not a bubble; its action opens the existing `RawTextDialog` with the paged original, with the open state held by the conversation rather than the virtualised row. A new thread-scoped route pages messages older than `boundaryAt` (60,000 characters per page, `nextBefore`). Light, dark and 390 px included. No badge, no notification, and the row never enters model context (seeding already excludes `system` rows).
5. **Task runtime compaction in the run trace (gap 5).** `StepEvent`'s `compaction` member gains optional `trigger` and `preTokens`; Claude Code maps `system/compact_boundary`'s `compact_metadata` into them, pi writes the row at `compaction_end` (its `compaction_start` keeps driving the live compacting phase, unchanged). The daemon writes one `system` transcript row `{kind: 'compaction', trigger?, preTokens?}` through `StepTranscriptStream.nextMessageId()`, the same id space every other transcript row uses, one per completed boundary in a pass. `runTraceItemSchema` gains a `compaction` item and the run page renders one quiet line. ACP runtimes (doubao, gemini, devin, antigravity) declare `compaction: false` and expose no boundary, so no row is fabricated for them; `opencode` is a provider served by pi, so its compactions already arrive as pi's.
6. **Stays unchanged.** Thresholds, `keepRecentTokens`, memory flush, `foldSummary` batching, the summary model route, a runtime's own compaction, and the canonical-message contract. No new tool, no new table, no migration.

## Code areas

- `apps/server/src/coordinator/runtime/compaction.ts`: result extracts, `<state>` append/strip, marker write through a new extension callback (the hook receives `firstKept`, `entries` and `messages`; `messageText`, `mirror.ts` and `coordinator_entry` already exist).
- `packages/shared/src/records/chief.ts`: summary prompt sections.
- `apps/server/src/services/compaction-state.ts` (new): the state block from `todo`, `chief.watches` and pending question rows.
- `apps/server/src/services/conversation-page.ts`: `messageText` and a bounded search rendering for tool calls.
- `apps/server/src/services/chief-history.ts`: use the bounded search rendering in `searchHistory`.
- `apps/server/src/services/message-page.ts` + `apps/server/src/routes-builds.ts`: project the marker row down to metadata.
- `apps/server/src/routes-chief.ts` + a small reader: the divider panel's paged messages.
- `apps/server/src/coordinator/index.ts` + `apps/server/src/coordinator/server-api.ts`: write the marker, publish it to the stream, resolve `boundaryAt` through `coordinator_entry`.
- `packages/shared/src/protocol/chief-tools.ts`: history tool descriptions mention compacted segments.
- `apps/web/src/api/mappers.ts`, `apps/web/src/chief/chief-row-kinds.ts`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/chief/chief-conversation.tsx`, `apps/web/src/components/chat/notice-line.tsx`: divider and its dialog.
- `packages/shared/src/agent-backend.ts`, `apps/daemon/src/backend/claude-code.ts`, `apps/daemon/src/step-pass-events.ts`: optional boundary metadata, one row per boundary.
- `packages/shared/src/records/system-row.ts`, `packages/shared/src/run-trace.ts`, `apps/server/src/services/run-trace.ts`, `apps/web/src/runs/run-page.tsx`: the trace item.
- Living docs updated in the same change: `docs/design/coordinator-context-backend.md` (its "no frontend controls, tool results omitted" rules are reversed here because the owner asked to see and recover what was compacted), `docs/design/run-trace.md`, `docs/spec/17-dual-runtime-execution-surface.md`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Tool result is huge, empty, binary-ish or one long line | Extract stays under 800 characters, never throws, keeps head, tail and identifiers | `apps/server/test/coordinator/compaction.test.ts` (`tool-result extracts keep identifiers, errors and the end of long output`) | this change |
| Tool result is an error | Its first line verbatim, marked as an error | `apps/server/test/coordinator/compaction.test.ts` (`an error result keeps its first line verbatim`) | this change |
| Transcript needs several 40k batches | Every batch carries its own extracts; identifiers are not cut | `apps/server/test/coordinator/compaction.test.ts` (`every batch of a long transcript keeps its identifiers and the prompt's sections`) | this change |
| A long real transcript with a decision, a promise to report back, a pending question and a running task id is folded by a lossy summarizer | Stored summary contains all four verbatim in one state block | `apps/server/test/coordinator/compaction.test.ts` (`a lossy fold still stores live tasks, commitments and pending questions`) | this change |
| The state read throws | Summary is still placed without the block; one reported failure | `apps/server/test/coordinator/compaction.test.ts` (`a failing state read does not block the summary`) | this change |
| A second compaction over an earlier summary | Exactly one state block, rebuilt; stale entries gone | `apps/server/test/coordinator/compaction.test.ts` (`a second compaction rebuilds the state block instead of nesting it`) | this change |
| A user message contains the literal marker | The model's summary text survives except a trailing block; canonical history is untouched | `apps/server/test/coordinator/compaction.test.ts` (`only a trailing state block is stripped`) | this change |
| Crash or replay between summary and marker write | One marker row (same id), one divider | `apps/server/test/coordinator/compaction-archive.test.ts` (`a replayed compaction writes one divider`) | this change |
| Marker write fails | Compaction succeeds, summary placed, failure reported once, no divider | `apps/server/test/coordinator/compaction-archive.test.ts` (`a marker failure does not block the summary`) | this change |
| A fact only in a tool result is asked about after compaction | `search_history` finds it; `read_history` pages the result text | `apps/server/test/coordinator/compaction-archive.test.ts` (`history tools search and page a tool result that compaction removed`) | this change |
| Marker metadata cannot be parsed, or a panel request names another thread/user or a missing id | No divider for the unparseable row; panel shows an error and text never leaks | `apps/server/test/coordinator/compaction-archive.test.ts` (`marker and panel reads are scoped and tolerate bad records`) | this change |
| `boundaryAt` cannot be resolved | Divider appears; panel falls back to messages before the previous divider | `apps/server/test/coordinator/compaction-archive.test.ts` (`an unresolved boundary falls back to the previous divider`) | this change |
| User opens the divider | Dialog shows paged, read-only original; loading, error and long-content scroll states | `apps/web/e2e/compaction-divider.spec.ts` | this change |
| Divider in light, dark and 390 px | Quiet one-line divider, no bubble, readable contrast, dialog usable | `apps/web/e2e/compaction-divider.spec.ts` | this change |
| The marker row reaches the model, suggestions or the chat as a bubble | Nothing: seeding excludes system rows, suggestions ignore it, chat shows only the divider | `apps/server/test/coordinator/seed.test.ts` (`a compaction marker never enters the seeded conversation`) + `apps/web/test/compaction-divider.test.ts` | this change |
| Claude Code compacts | One `compaction` item in the run trace with trigger and pre-tokens | `apps/daemon/test/map-claude-event.test.ts` (`a compact boundary keeps its trigger and pre-tokens`) + `apps/server/test/run-trace.test.ts` (`a compaction row renders as one trace item`) | this change |
| The boundary entry owns several rows (thinking, text, tool call) | The panel ends after the whole entry; no row of the boundary entry is shown as summarized or kept twice | `apps/server/test/coordinator/compaction-archive.test.ts` (`a multi-row boundary entry is excluded as a whole`) | this change |
| The thread is deleted or rewound past the marker | The divider disappears with the messages it marked; a panel request for it returns 404 | `apps/server/test/coordinator/compaction-archive.test.ts` (`a rewind removes the divider it rewinds past`) | this change |
| pi compacts | One row at `compaction_end`; `compaction_start` still only changes the live phase; a start without an end writes nothing | `apps/daemon/test/step-pass-compaction.test.ts` | this change |
| Empty conversation compacts | No marker, no divider | `apps/server/test/coordinator/compaction-archive.test.ts` (`an empty segment writes no marker`) | this change |

## Out of scope

- Replacing or tuning a task runtime's own compaction; only recording its boundary. ACP runtimes expose no boundary, so no row is fabricated for them.
- A live-model summarizer-quality eval in CI: the repo's eval tasks replay scripted model responses, so survival is proven deterministically through the state block and the summarizer input; the model's own prose is verified on production with a real long thread.
- Making the marker or archives part of global ⌘K search, rewind/delete of specific segments, and any retention policy (nothing new is stored).
- Reworking `foldSummary` batching, thresholds or the summary model route (lane `idle-compaction` owns warm-cache compaction of the same file; if it lands first, the state and marker callbacks join its `pendingSummary` path).

## Review

- Verdict: CONCERNS
- Plan-SHA256: 4652edc5409456cc15acb84dba70568814c21406c7236df792de47783587a4eb
- Author-Model: deepseek-v4.1-flash
- Reviewer: pi-review.sh plan (Opus, fresh context)
- Reviewer-Model: anthropic/claude-opus-5-5
- Findings: the reviewed draft planned a second 320,000-char archive copy; finding 1 showed `chief_message` already stores every tool result and `messageText:payload omitted` is the real defect, so the plan was reworked to render canonical history instead (no copy, no cap, no GC), plus: name the `firstKept`/`coordinator_entry` boundary evidence; name every reader of the marker row and prove it never reaches the model or a bubble; give `<state>` a failure, size, no-thread and literal-marker rule; name the daemon boundary id; drop a hollow ACP test and name every proving test; fold the prompt-string test into the long-transcript fold; cover an unparseable marker, multi-row boundary and rewound thread. The reviewed body was replaced wholesale, so Plan-SHA256 here is the body the fix-check verified (the pre-rework body's hash was not captured).
- Fix-check: PASS
- Fix-check-Plan-SHA256: 4652edc5409456cc15acb84dba70568814c21406c7236df792de47783587a4eb
- Body edit after the fix-check: the owner quotation, the divider label and the live-phase name were translated to English for `scripts/english-only-gate.mjs`; no requirement, edge row or test changed.
