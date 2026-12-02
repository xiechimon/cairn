# P0-4 Prior-Art Research: IM Lifecycle Feedback & Quiet Schedule Exits

Date: 2026-12-02
Owner: Cairn P0-4 (`p0-4-im-feedback-quiet-schedules`)
Reference repository inspected via `gh api`: `nightly-labs/openbot` (`docs/messaging.md`, `docs/architecture/channels-and-messaging.md`, `docs/architecture/providers.md`, `docs/architecture/agents.md`)

## 1. Quiet Schedule Exits (`routine_no_update` -> `schedule_no_update`)

### OpenBot Design ([Observed] from `nightly-labs/openbot`)

1. **Tool surface & prompt**:
   - `routine_no_update` is exposed directly as a built-in tool on scheduled/routine turns ([Observed] in `docs/architecture/providers.md` & `docs/architecture/agents.md`).
   - Calling it signals that the routine inspected its target state and found nothing actionable to report to the user.
2. **Outcome & guards**:
   - Calling `routine_no_update` on a normal interactive turn or after emitting user-facing deliverables/failures fails/refuses rather than silencing a real reply ([Observed]).
   - A failed routine run can never be marked quiet; errors still surface so broken schedules are never hidden silently ([Observed]).
3. **Chat vs. trace separation**:
   - Quiet runs suppress chat clutter, push/IM notifications, and completion noise, while preserving run history/trace records marked with a distinct quiet (`no_update`) status so operators can audit what ran and why nothing was sent ([Observed]).

### Cairn Fit & Comparison

| Option | Pros | Cons | Decision |
|---|---|---|---|
| A. Expose `schedule_no_update` in Coordinator & worker schedule tools (`CORE_COORDINATOR_TOOLS` + `WORKER_SCHEDULE_TOOLS`), enforce `scheduleId !== null` + guard against conflicting user notices/failures, persist `stepSchedule.noUpdate`, set `schedule.lastRunStatus = 'no_update'`, skip `notifyScheduleTarget` & `todo_done` chat clutter, surface `no_update` in Run Trace & Schedule UI | Works across both Coordinator thread schedules and task schedules without altering persistent `ThreadState` offer signatures; clean separation of notifications vs. run auditability | Requires small schema column (`stepSchedule.noUpdate`) + Drizzle migration | **Selected** |
| B. Infer quietness by parsing magic string markers like `NO_REPLY` from assistant text | No tool schema change | Fragile string matching; leaks raw markers when streaming or partially rendered; harder for model to reason about vs. explicit tool refusal outside schedules | Rejected |
| C. Dynamically hide tool per turn from tool registry | Model never sees tool on non-scheduled turns | Breaks Cairn `server-runtime.ts` persistent `ThreadState` per `chiefThread` whose `offerSignature()` stays constant across interactive and scheduled turns | Rejected |

## 2. IM Lifecycle Feedback, Sender-Only Auth, and In-Thread Stop/Cancel

### OpenBot Design ([Observed] from `docs/messaging.md`, `docs/architecture/channels-and-messaging.md`)

1. **Slack lifecycle choreography**:
   - Immediate arrival reaction (`eyes`) as soon as an inbound message is accepted ([Observed]).
   - Working placeholder message (`"Working on it..."`) posted while the turn runs, later replaced (`chat.update`) by the final answer or removed cleanly if answered elsewhere ([Observed]).
   - Final completion reaction replaces `eyes` with `white_check_mark` (success), `x` (failure), or `black_square_for_stop` (stopped) ([Observed]).
   - All outbound/status updates for a thread are serialized per conversation key so placeholders never race or appear after the final reply ([Observed]).
2. **Sender-only approval & stop**:
   - Card action buttons and in-thread replies check the originating sender ID (`originSenderId`), rejecting other participants cleanly without mutating or settling the pending card ([Observed]).
   - Sending `stop` or `cancel` inside a channel/DM thread halts only the active turn started by that sender (or authorized requester) and settles feedback to stopped (`⏹`) ([Observed]).
3. **Platform degradation**:
   - Platforms without reactions/message-edit APIs (Cairn's WeChat iLink polling adapter) must degrade gracefully via text fallbacks without blocking message delivery ([Inferred] from WeChat iLink `sendmessage`-only protocol in `apps/server/src/services/im/wechat.ts`).

### Cairn Fit & Comparison

| Option | Pros | Cons | Decision |
|---|---|---|---|
| A. Extend `LiveSession` with optional lifecycle hooks (`react`, `postStatus`, `replaceStatus`, `clearStatus`) implemented by Slack, persisted `originSenderId` on card `externalEffect.payload`, and `stop`/`cancel` command handling in `im/core.ts` + `endChiefStepAsStopped` `imTurnFinished` dispatch | Keeps existing `ImAdapter` / fake test adapters backwards compatible; persists sender ownership across restarts; serializes via existing `queueChains`; handles Slack `eyes` -> working -> final/`✅`/`❌`/`⏹` cleanly and degrades cleanly on WeChat | Slack tests with fixed HTTP mock queues need lifecycle responses added | **Selected** |
| B. Put Slack reaction/placeholder state exclusively in Coordinator runtime | Doesn't touch `im/core.ts` | Breaks for daemon-executed/queued steps, misses arrival ack before turn claim, and fragments IM state outside `im/core.ts` | Rejected |
| C. Store `originSenderId` only in an in-memory Map | Zero payload change | Lost on server restart while `externalEffect` approval cards remain interactive in Slack threads | Rejected |
