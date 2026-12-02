# Direct-Pass Security, D65 Visibility, and Worker hand_back — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Anchor D65 `directThreadMessagesSinceLastTurn` to the latest delivered Coordinator message/step timestamp+rowid tiebreaker and surface unread user thread messages on wake turns (`wake`, `settle`, `gate`, `failed`) as well as user turns without repeating once delivered. | Changing `thread-message` DB schema or modifying non-Coordinator build steps. | `apps/server/src/services/chief/helpers.ts`, `apps/server/src/services/chief/messages.ts`, `apps/server/src/services/chief/steps.ts` | `apps/server/test/thread-message.test.ts` |
| 2 | Add optional owner/allowlist commenter filtering (`allowedLogins`), `isAllowedGithubLogin`, `filterGithubFeedbackByOwner`, and read-only third-party fencing helpers in `githubPrFeedback` so untrusted external PR comments cannot enter Direct-Pass worker execution. | Automatic polling of GitHub PR comments on unassigned repos or auto-rework without owner identity. | `apps/server/src/lib/github-feedback.ts` | `apps/server/test/github-feedback.test.ts` |
| 3 | Route paired-owner IM explicit task messages (`#<seq> <text>` / `/to #<seq> <text>`) through `messageThreadAsUser` in `im/core.ts` when a matching active team todo exists, while keeping unpaired senders rejected by pairing flow. | Changing IM adapter wire sockets or routing casual unmatched messages away from Coordinator. | `apps/server/src/services/im/core.ts` | `apps/server/test/im-direct-pass.test.ts` |
| 4 | Add session-only Worker `hand_back` remote tool (`WORKER_HAND_BACK_TOOL`) returning out-of-scope or cross-project follow-ups to Coordinator via `enqueueOwnershipWake(..., 'hand_back', ...)` and a redacted system conversation note. | Allowing workers to create/split todos directly or modifying daemon runtime code. | `packages/shared/src/protocol/chief-tools.ts`, `apps/server/src/services/machine-claim-payload.ts`, `apps/server/src/services/machines.ts`, `apps/server/src/services/machine-relay.ts`, `apps/server/src/services/worker-questions.ts`, `apps/server/src/services/chief/wakes.ts`, `apps/server/src/services/chief/prompts.ts` | `apps/server/test/worker-hand-back.test.ts` |

## User scenario

When a first-time user steers a running task directly in its task thread or via a paired IM channel using `#7 please also validate webhooks`, the Coordinator reliably sees that direct message on the very next turn (whether triggered by a user message or a wake/settle/gate event); external third-party PR commenters are strictly filtered from Direct-Pass feedback; and if the user asks an active worker thread for work outside its project or task scope, the worker hands it back cleanly to the Coordinator with `hand_back` instead of silently mutating unrelated repositories.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| User steers a task thread directly, then a `wake`/`settle` step fires before Coordinator's next user message | The wake step prompt includes the unread user direct-message note once, and subsequent turns do not repeat it | `apps/server/test/thread-message.test.ts` | this change |
| `thread-message` marker and subsequent Coordinator message happen within the same millisecond | Rowid/tiebreaker ensures direct note is not skipped on equal `createdAt` | `apps/server/test/thread-message.test.ts` | this change |
| PR receives comments from both an allowed owner login and a third-party GitHub user | `githubPrFeedback(..., { allowedLogins })` returns only owner comments while advancing `highWater` and reporting `blockedThirdParty`, and `fenceThirdPartyGithubFeedback` marks third-party text as untrusted data | `apps/server/test/github-feedback.test.ts` | this change |
| Paired IM owner sends `#7 focus on tests` or `/to #7 focus on tests` for a running todo, vs unpaired sender or closed todo | Paired owner message delivers directly to todo `#7` and acknowledges in IM; unpaired sender hits pairing gate; closed task surfaces conflict without crashing | `apps/server/test/im-direct-pass.test.ts` | this change |
| Active session worker calls `hand_back` with out-of-scope reason and follow-up text | Worker conversation records a redacted hand-back system note and Coordinator receives a `hand_back` wake turn with fenced reason/follow-up | `apps/server/test/worker-hand-back.test.ts` | this change |
| Scheduled Reflect silence and poisoned-transcript filtering | Handled in Reflect default silence and RSI hygiene slice | `apps/server/test/reflect-silence.test.ts` | later: slice-4-reflect-rsi |
