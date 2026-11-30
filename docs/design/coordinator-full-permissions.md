# Coordinator acts on its own judgement: no event-turn provenance citation, schedules on every task step, no ask-first rules — plan, 2026-11-30

Follows `docs/design/coordinator-direct-edit.md`, which gave the Coordinator its own shell and edits and removed the filing refusals. This change removes the remaining gates that had no security reason.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | `ask_user` and `notify_user` in an event turn no longer have to cite the event: the server records the turn's own provenance (the event's, or `wake` when none is on the prompt) and never refuses the call for a missing or different value. The `provenance` parameter leaves both tools, the daemon ask channel, the in-server runtime and the prompt. | Mail and report restricted-turn allowlists, outbound approval on untrusted turns, which turns count as untrusted. | `apps/server/src/services/chief.ts`, `apps/server/src/services/chief-tools.ts`, `apps/server/src/services/machine-relay.ts`, `packages/shared/src/records/message.ts`, `packages/shared/src/protocol/chief-tools.ts`, `apps/daemon/src/ask-channel.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/coordinator/runtime/responsiveness.ts` | `apps/server/test/chief-quiet-1784.test.ts`, `apps/server/test/coordinator/responsiveness.test.ts` |
| 2 | Every task step can set its thread's reminder or schedule: review, verify and merge steps get the schedule tools in their claim and the relay runs them; the Coordinator keeps scheduling through `schedule_todo`. | Schedule cadence minimums, the consecutive-run cap, trigger schedules, scope checks across machines. | `apps/server/src/services/machine-relay.ts`, `apps/server/src/services/machine-claim-payload.ts` | `apps/server/test/thread-schedule-tool.test.ts`, `apps/server/test/relay-tool-registry.test.ts` |
| 3 | The ask-first and refuse-first wording leaves the prompt and tool descriptions: the "bring a task's direction question to the user instead of deciding" rule, the `create_todo` text that a bound message "returns 409", and `move_task`'s "only when the owner asks for that in words" and "never infer" rules, so the Coordinator may move a task when another computer serves it better. | The delivery and terminal-claim rule, the correction ritual, the untrusted-content section, `merge_builds` only on user instruction, `delete_todos` approval, the live-twin duplicate guard. | `apps/server/src/services/chief.ts`, `packages/shared/src/protocol/chief-tools.ts` | `apps/server/test/chief-router-tools.test.ts` |

## User scenario

Someone who installed Cairn today asks the Coordinator to watch a task. When the task fails, the event turn tells them what happened through `notify_user`; before, the message was refused and nobody heard anything whenever the model did not copy the event's provenance tag exactly. A review task that wants to check back on CI in fifteen minutes now sets itself a reminder instead of being refused. When a task's computer goes offline, the Coordinator may move it to another computer without waiting for the user to say so, and when a task asks a direction question the Coordinator answers what it can decide itself. Nothing is installed, no account, key or payment is involved, and nothing new is stored. When the Coordinator still needs the user (money, credentials, irreversible or outward actions), it asks exactly as before.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `notify_user` in an event turn without provenance, or with a different value | The message reaches the user and records the event as its source | `apps/server/test/chief-quiet-1784.test.ts` | this change |
| `ask_user` over the relay and over the blocking channel in an event turn | The question card reaches the user and records the event as its source | `apps/server/test/chief-quiet-1784.test.ts` | this change |
| `notify_user` from the in-server runtime in an event turn | The notice is posted; the tool schema has no provenance parameter | `apps/server/test/coordinator/responsiveness.test.ts` | this change |
| A daemon ask over the blocking channel | The ask body carries only the questions | `apps/daemon/test/ask-channel-state.test.ts` | this change |
| A Slack question asked from an event turn | The card is posted and answered as before | `apps/server/test/im-slack.test.ts` | this change |
| A task-done wake | The wake text no longer tells the Coordinator to copy a provenance value | `apps/server/test/issue-fence.test.ts` | this change |
| A review, verify or merge step sets a reminder | The schedule is created and readable; its claim lists the schedule tools | `apps/server/test/thread-schedule-tool.test.ts` | this change |
| A Coordinator step calls a thread schedule tool | It resolves to the Coordinator's own tool namespace, not the task one | `apps/server/test/relay-tool-registry.test.ts` | this change |
| The prompt and tool descriptions | No provenance instructions, no "returns 409", `move_task` usable on judgement | `apps/server/test/chief-router-tools.test.ts` | this change |

## Out of scope

- Model fallback and switching (another lane owns them), including the difficulty plumbing behind `tierFallbackChain`.
- The acceptance gate and the eval suite.
- Approvals kept for a security reason: leaving the sandbox, saved website passwords, destructive deletes, outbound sends on untrusted turns, protected secrets, `merge_builds` only on user turns, the approval-card id spoofing guard, skill create and update permission, and the mail and report restricted-turn allowlists.
