# OAR takeover residual audit — 2026-12-08

Scope: second-pass repository audit for the OAR vNext takeover after Wave 21–22 (CodeBuddy lanes) and Wave 23-A…E (Devin lanes), plus the W23-E residual-service closure in this worktree. Evidence below is read from this worktree unless a sibling branch is explicitly named.

## 1. W23-E closure implemented in this worktree

Behavior comparison:

| Scenario | Before W23-E | After W23-E |
|---|---|---|
| Coordinator turn finishes after its input was consumed | `chief_thread.activeRun` stayed non-null forever because every consumed receipt was treated as live work | consumed receipts remain durable history but no longer pin `activeRun`; queued pending inputs still keep the thread active |
| Owner withdraws a message already consumed by the running turn | the user message could be deleted even though the model had already read it | withdraw fails with 409 and the message remains |
| Coordinator turn exceeds the awake-time safety budget | `sweepOverlongChiefTurns` was a complete no-op | the sweep writes the live `chief-stop-*` row and signals the in-server runtime |
| A placed turn is stopped | `stoppedCoordinatorTurns` always returned `[]`, so no durable stopped-note cancellation could be written | stop rows are mapped back to consumed input request ids |
| Ownership failure/blocked wake already exists | `liveOwnershipWakes` always returned `[]`, causing duplicate wakes and no adoption | live wake rows are rebuilt from `coordinator_input` provenance |
| Ownership handoff deadline is rescheduled | deadline was re-anchored to “now”, incorrectly extending the 30-minute budget | deadline is anchored to the wake input's original `createdAt` |
| Active task orchestration | `activeOrchestrationTodoIds` always returned an empty set | active orchestration is read from live coordinator inputs |
| Scheduled Coordinator turn | schedule prompt policy/timezone was never applied and `schedule.lastRunStatus` stayed `started` | `schedule.lastRunStepId` reconnects policy, timezone, and completion settlement |
| Approved deletion of a task with live OAR worker | `todo.delete` always executed because the old claimed-step probe was gone | approval fails closed when the linked session is `opening`/`active`/`warm_idle`/`disposed` |
| Initial input owner identity | later consumed steer owners could mutate the initial request snapshot; non-canonical migrated input ids could not be consumed by their step id | initial owner sets are frozen with receipt-aware rules and unbound inputs recover canonical request ids |

Exact implementation anchors:

- `apps/server/src/services/coordinator-inputs.ts:127` `liveCoordinatorInputs` reconstructs live work from `coordinator_input` plus `chief_thread.activeRun`.
- `apps/server/src/services/coordinator-inputs.ts:185` `stoppedCoordinatorTurns` maps `chief-stop-*` rows to consumed request ids.
- `apps/server/src/services/coordinator-inputs.ts:325` and `:384` freeze initial owner identity for prepared inputs.
- `apps/server/src/services/chief-turns.ts:93` maps live inputs to the structural turn shape used by existing control helpers.
- `apps/server/src/services/chief-turns.ts:246` withdraw now rejects already-started/consumed turns and uses the runtime steer-withdraw registry for submitted steers.
- `apps/server/src/services/chief-turns.ts:418` overlong-turn sweep is live again.
- `apps/server/src/services/coordinator-steps.ts:177` durable in-server claims write `activeRun={phase,stepId,claimedAt}`.
- `apps/server/src/services/coordinator-steps.ts:213`, `:609`, `:693` reconnect schedule timezone/policy/settlement through `schedule.lastRunStepId`.
- `apps/server/src/services/owner-state.ts:202` active orchestration scan; `:246` handoff deadline anchoring.
- `apps/server/src/services/action-proposals.ts:520` live-OAR delete guard.
- Focused regression coverage: `apps/server/test/oar-residual-controls.test.ts:42`, `:66`, `:85`, `:114`, `:146`, `:169`, `:180`, `:221` (8 tests).

## 1b. Four remaining server tail items closed in this worktree

The four items that used to be gaps 1–4 of section 6 are now closed. Behavior comparison:

| Scenario | Before | After |
|---|---|---|
| Owner handoff finds an unstarted wake | `cancelUnstartedWake` no-ops; the queued wake and its `ownership-handoff` due event stay forever | the pending `coordinator_input` wake is released, its due event deleted, `activeRun` settled, and the todo doc republished (`owner.ts:83`) |
| A handoff deadline fires for an unclaimed wake | `handoffUnclaimedOwnershipWake` always returns `null`, so the todo stays stuck in owner handoff | the pending wake is resolved from `coordinator_input`, its original deadline compared against `now`, then cancelled and reconciled (`owner.ts:175`) |
| A wake is re-adopted after losing its due event | the deadline was re-anchored to `now`, silently extending the 30-minute budget by the age of the wake | the due event is anchored to the wake input's own `createdAt` (`owner.ts:140`) |
| A user steers a queued message into a running turn | `steerChiefMessage` always returned `{steered:false}` even though the endpoint and composer both call it | the queued `initial` input is retargeted as a `steer` of the claimed turn and the in-process Coordinator signal fires (`chief-turns.ts:312`, `:327`) |
| A new message lands on a dead in-server turn | `endDeadChiefTurn` always returned `false`, so a dead claim could block every later turn | liveness is read from `activeRun.claimedAt`, thread activity, the last assistant entry and the live stream activity; a silent claimed turn is stopped and settled (`chief-turns.ts:389`, `:408`) |
| A host `coordinator_run` binding write fails | `input-replay.test.ts:334` expected two `coordinator_input` rows although the queued turn row is bound in place; the test could never pass | the test now asserts the single consumed producer input and the **two** committed run bindings (the retried binding and the tool-round binding), both owned by that producer (`input-replay.test.ts:323`, `:348`) |

Exact implementation anchors:

- `apps/server/src/services/owner.ts:71` resolves the live wake as the `initial` `coordinator_input` row; `:104` also checks its state before treating a wake as intact.
- `apps/server/src/services/chief-turns.ts:327` reuses `steerQueuedCoordinatorTurns` + `signalCoordinator(threadId, 'steer')` for the live API/UI steer callers (`routes-chief.ts:299`, `chief/messages.ts:225`).
- `apps/server/src/services/chief-turns.ts:408` uses the 45-second `DEAD_TURN_MS` liveness threshold and settles the claim after a dead-stop.
- Regression coverage: `oar-residual-controls.test.ts:341`, `:379`, `:407`, `:450` (4 new tests, all four fail on the parent source) plus the corrected `coordinator/input-replay.test.ts:323`.

## 2. Verification evidence in this worktree

Measured on the W23-E working tree:

- `pnpm --filter @xiechimon/cairn exec vitest run test/oar-residual-controls.test.ts` — **12/12 passed** (8 W23-E tests plus the 4 tail-item regressions).
- `pnpm --filter @xiechimon/cairn exec vitest run test/coordinator-inputs.test.ts` — **20/20 passed**.
- `pnpm --filter @xiechimon/cairn exec vitest run test/coordinator-native-holds.test.ts` — **2/2 passed**.
- `pnpm --filter @xiechimon/cairn exec vitest run test/coordinator-turn.test.ts` — **16/16 passed**.
- `pnpm --filter @xiechimon/cairn exec vitest run test/action-proposals.test.ts` — **41/41 passed**.
- `pnpm --filter @xiechimon/cairn exec vitest run test/coordinator/input-replay.test.ts` — **8/8 passed** (was 7/8 before the stale two-row expectation was corrected).
- `CAIRN_LOCAL_HEAVY=1 pnpm --filter @xiechimon/cairn exec vitest run test/oar-residual-controls.test.ts test/coordinator-inputs.test.ts test/coordinator-native-holds.test.ts test/coordinator-turn.test.ts test/action-proposals.test.ts test/coordinator/input-replay.test.ts` — **6 files, 99/99 passed**.
- Owner-path regressions: `ambient-owner` 12/12, `coordinator-owner-sources` 5/5, `coordinator-owner-turn` 4/4, `chief-wake-atomic` 3/3, `archived-push` 10/10 — **34/34 passed**.
- `pnpm --filter @xiechimon/cairn typecheck` — passed.
- `pnpm exec biome check <touched files>` — passed after formatting.
- `node scripts/oar-zero-stale-scan.mjs --strict` — passed; **1,792 files scanned**, retired endpoints `0`, legacy symbols `46`, step imports `0`, step queries `36`, step definitions `1`, and all **16** strict zero-hit guarantees held.

Red-first check: all four new `oar-residual-controls.test.ts` regressions fail on the parent source (`expected 'pending' to be 'released'`, `expected undefined to be <dueAt>`, `{steered:false}`, `expected false to be true`). The corrected `input-replay.test.ts:323` assertion keeps the two-row expectation on `coordinator_run` (two committed bindings) and verifies the single consumed producer input by identity, state and receipt — it is stronger than the stale `toHaveLength(2)` on `coordinator_input`, which the OAR refactor had changed from 1 to 2 when it replaced the separate `step` row with a turn row bound in place.

Pre-existing, unrelated: `test/due-events.test.ts` has 2 failures on both this worktree and the untouched parent source (once-schedule timer cases); no change in this lane touches that path.

## 3. Wave coverage map at current branch tips

### Covered by Wave 21 (web UX lanes)

- `feat/w21a-task-card-anchor` tip `e0ed00991`: touches only `apps/web/src/chief/chief-task-refs.ts`, its test, `apps/web/test/thread-activity.test.ts`, and `apps/web/vitest.config.ts`. This covers the TaskCard anchoring defect named in the roadmap (`docs/design/oar-vnext-architecture-and-plan.md:243`).
- `feat/w21b-right-panel-route2` tip `0356c8d88`: touches `apps/web/src/board/task-stream-view.tsx`, `apps/web/src/oar/{stream-model.ts,stream-view.tsx,worker-stream-panel.tsx}`, related web tests, and `apps/web/src/i18n/en.ts`. This covers the Route-2/unified-worker-chat rendering defect named at roadmap `:243`.

### Covered by Wave 22 (trace / inspector lanes)

- `feat/w22a-oar-trace-store` tip `55aeb9112`: `run-target.ts` resolves session targets (`git show` observed `sessionTarget` at `run-target.ts:97` and todo/session candidate lookup at `:121`); `run-trace.ts` maps durable stream records (`:736` and `:740`) and reads worker sessions (`:390`-`:392`); `routes-runs.ts` wires stream storage (`:19`, `:58`). Files: `apps/server/src/routes-runs.ts`, `services/{oar-stream-store.ts,oar-worker-dispatch.ts,run-target.ts,run-trace.ts}`, `packages/shared/src/run-trace.ts`, `apps/server/test/oar-run-trace.test.ts`.
- `feat/w22b-inspect-run-oar` tip `68ca9cfd0`: `inspect-run.ts` reads OAR stream files (`:55`, `:969`) and exposes recent OAR sessions (`:888`-`:889`); it still honestly reports empty legacy build `steps` at `:458`-`:459` and empty Coordinator legacy `turns` at `:742`-`:744` for non-OAR historical shapes. Files include `apps/server/test/inspect-run-oar.test.ts` and web trace UI files.

### Covered by Wave 23-A/B (server lanes)

- `feat/w23a-oar-stop-queue` tip `efea92911`: reconnects task stop/steer/restart/queue seams. Branch evidence: `build-stop.ts:42`-`:52` chooses OAR `abort`/`dispose`; `build-stop.ts:94` and `:111`-`:115` fail when no live OAR execution exists; `queued-send.ts:185`-`:192` defines live worker-session statuses and lookup; `build-steer.ts:135`-`:155` relays live input to OAR sessions; `retry-policy.ts:208` reads the session table directly. Files are disjoint from W23-E.
- `feat/w23b-oar-status-progress` tip `d0986d34a`: reconnects status/progress reads. Branch evidence: `todo-read.ts:131`-`:156` reads OAR JSONL tails; `todo-read.ts:250`-`:254` resolves worker sessions; `bootstrap.ts:77`-`:83` uses worker sessions for startup visibility; `conversation-model.ts:88`-`:89` reads worker session model state; `build-rows.ts:31`-`:33` uses session creation time. Files are disjoint from W23-E.
- `feat/w23c-oar-controls-routing` and `feat/w23d-oar-safety-ops` are still exactly at base `61a4a3b89` with no implementation diff. Their planned coverage must not be counted as done.
- `feat/w23e-oar-residual-audit` is this lane; see section 1.

## 4. Zero-stale/T3.3 disposition

Current strict scan facts:

- `apps/server/src`: retired endpoints `0`, step imports `0`, step queries `0`; remaining legacy symbols are in `apps/server/src/routes-conversations.ts`, and the only step-table definition is `apps/server/src/db/schema-generation.ts:19`.
- `apps/server/test`: retired endpoints `0`, step imports `0`; 36 step queries remain only in `coordinator-migration.test.ts`, `historical-migrations.test.ts`, `remove-doubao-subscription.test.ts`, `retire-migrations.test.ts`, `routing-rules.test.ts`, and `step-side-tables-migration.test.ts`.
- `integration`, `eval`, `apps/daemon/src`: zero for every scan detector.
- `apps/web/src`: four legacy symbols remain in `apps/web/src/api/message-cache.ts` and `apps/web/src/api/query-persist.ts`; imports/queries/definitions are zero.

Disposition:

1. `apps/server/src/db/schema-generation.ts:19` is still an intentional historical-schema regeneration artifact, matching the roadmap snapshot at `docs/design/oar-vnext-architecture-and-plan.md:245`. T3.3 still needs an explicit final decision: keep it permanently as migration metadata or move it outside live schema generation.
2. `apps/server/src/routes-conversations.ts:55`/`:76` still expose `steerPending`; `apps/server/src/services/builds.ts:103` is still the neutral `readSteerPending` stub. This is also named in roadmap `:245` and remains open T3.3 disposition, not a hidden execution path.
3. The 36 server-test step queries are migration/history verification only. They are intentionally tolerated by the strict scanner today, but T3.3 cannot be called fully closed while they remain unclassified as permanent historical fixtures.

## 5. Intentionally retired P2 stubs — not counted as gaps

Roadmap `docs/design/oar-vnext-architecture-and-plan.md:359`-`:360` explicitly retires legacy step queue/lease/step-group machinery, DAG blockers, background turns, model dispatch eligibility, and the `steerPending` transitional stub. Consistent with that decision:

- `apps/server/src/services/owner-state.ts:81` `heldByBlockers` stays false because blocker-DAG ownership is deferred/retired, not because an OAR replacement is missing.
- `apps/server/src/services/chief-turns.ts:102`-`:115` quota-parked/rerun helpers stay neutral because the quota side tables are retired.
- `apps/server/src/services/chief-turns.ts:332`-`:374` machine-step steer hold/ack helpers are no-ops because native steering is carried by `coordinator_input` and the runtime.
- `apps/server/src/services/coordinator-steps.ts:236`-`:238` turn-state baseline, `:662`-`:665` memory usage, and `:942`-`:944` reused-instruction trace stay absent because the step side tables were retired.
- `apps/server/src/services/chief/steps.ts:115`-`:123` quota-parked release and `:285`-`:292` abandoned legacy worker-step sweep are intentionally empty; worker liveness belongs to OAR session lifecycle.
- `apps/server/src/services/agent-turn-kernel.ts:96`-`:108` stall-recovery hold release and `:157`-`:159` stop-pending clearing are intentionally empty because those step rows are gone.
- `apps/server/src/services/step-queue.ts`, `step-lease.ts`, `build-step-enqueue.ts`, `step-groups/*`, `background-turn.ts`, and `im-transcript-backfill.ts` remain retirement shims rather than live execution implementations.

## 6. Genuine remaining gaps after Wave 21–23 branch tips + W23-E

These are not explained away as intentional P2 retirement:

Items 1–4 (ownership handoff orchestration, explicit steer helper, dead-turn inference and the `input-replay` host-binding retry expectation) are closed in section 1b and are no longer gaps.

1. **Gate 1 unsupported-op UI rejection remains unproven.** Repository search found no OAR UI capability matrix that consumes typed `rejected` results and disables controls; the roadmap itself marks this unproven at `docs/design/oar-vnext-architecture-and-plan.md:395`.
2. **Gate 2 server kill/restart and lid-sleep/network reconnect remain unproven** despite strong dispose/resume and orphan evidence (`oar-vnext-architecture-and-plan.md:396`).
3. **Gate 3 sensitive approvals, rate-limit relay, and real-model single-task closure remain unproven** (`oar-vnext-architecture-and-plan.md:397`). There is UI rendering for `rate_limited` (`apps/web/src/oar/worker-stream-panel.tsx:222`-`:227`), but no end-to-end relay proof.
4. **Gate 4 sandbox/CSP escape and historical-session determinism remain unproven** (`oar-vnext-architecture-and-plan.md:398`); the completed Playwright sweep was visual/a11y, not a sandbox breakout spec.
5. **Gate 5 50+ file scroll and CJK IME in situ remain unproven** (`oar-vnext-architecture-and-plan.md:399`).
6. **Gate 6 packaged Tauri memory and 8-hour live-in remain unproven** (`oar-vnext-architecture-and-plan.md:400`).
7. **Gate 7 bundle/TTI/tab-switch/10k-scroll measurements remain absent** (`oar-vnext-architecture-and-plan.md:401`).
8. **T2.1 daemon self-update proof is incomplete as product evidence.** `apps/daemon/src/self-update.ts` exists and `apps/daemon/src/runtime/oar/worker-lifecycle.ts:233` documents self-update drain disposal, but this audit found no real proof tied to the Gate/phase acceptance evidence that a runner self-updates while preserving OAR sessions honestly.
9. **T5.x Tauri 2 shell remains queued, not implemented in this repository state** (`oar-vnext-architecture-and-plan.md:387`-`:389`); Linux WebKitGTK is explicitly unproven at `:275`.
10. **W23-C controls-routing and W23-D safety-ops have no implementation.** Both branches are still `61a4a3b89`; any controls-routing or safety-ops scope assigned there must be treated as open.

## 7. Bottom line

The W23-E lane closes the highest-risk residual Coordinator-control disconnects in its owned files: activeRun leakage, stopped-turn receipts, unsafe withdraw, overlong stops, ownership wake adoption, orchestration visibility, schedule settlement, delete protection, and input-owner immutability. This worktree additionally closes the four server tail items: owner handoff wake cancellation, deadline anchoring and deadline firing, the live explicit steer helper, liveness-based dead-turn detection, and the stale `input-replay` two-row expectation. The strict zero-stale gates still hold.

The repository is nevertheless **not** fully post-Wave-23 closed. The largest honest remainder is no longer the dropped `step` table or the four server tail items; it is the unimplemented/unproven product evidence around W23-C/D lanes, Gate 1–7 acceptance proofs and T5.x shell work.
