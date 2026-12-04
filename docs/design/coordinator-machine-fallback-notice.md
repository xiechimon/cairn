# Coordinator machine-fallback notice — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Record `fallbackFromMachineId` on `chief_turn_machine` when `coordinatorWorkspaceTarget` falls back from an offline preferred capable runner to a backup capable runner, and prepend a factual host note to the first fallback tool output in that step | Disabling non-local cross-runner fallback or changing `ownComputerTarget` routing | `packages/shared/src/records/message.ts`, `apps/server/src/services/coordinator-workspace.ts`, `apps/server/src/services/machine-computer.ts` | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` |
| 2 | Surface a calm `NoticeLine` (`data-testid="chief-machine-fallback"`) in Coordinator chat whenever `chief_turn_machine` carries `fallbackFromMachineId`, resolving machine display names via `machineDisplayName` | Changing `TurnMachines` metadata beside the reply timestamp or adding custom row CSS | `apps/web/src/fixtures/records.ts`, `apps/web/src/api/mappers.ts`, `apps/web/src/chief/chief-message-rows.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/chief-reply-machine-meta.test.ts` |

## User scenario

A user chatting with the Coordinator in a GitHub-backed or plain project expects Coordinator `bash` commands to run on the team's default runner (such as `tw-dev`), where host services or browser login state live. When that preferred runner goes offline and another capable runner (such as the user's MacBook) is online, `coordinatorWorkspaceTarget` falls back to the online backup runner. Previously the switch happened silently, confusing both the model (which ran Mac commands assuming `tw-dev`) and the user (who only saw a faint timestamp suffix). With this change, the first fallback tool result tells the model which machine actually ran the command, and the chat renders one calm `NoticeLine` (`{from} 离线，这轮改在 {to} 上运行` / `{from} is offline, so this turn runs on {to}`) above the reply.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Preferred capable runner is offline while a backup capable runner is online | `coordinatorWorkspaceTarget` sets `fallbackFromMachineId`, `recordTurnMachine` stores it once per `(stepId, machineId)`, the first fallback tool result includes `[<from> is offline; this command ran on <to> instead.]`, and the chat shows one `NoticeLine` (`data-testid="chief-machine-fallback"`) | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts`, `apps/web/test/chief-reply-machine-meta.test.ts` | this change |
| Preferred capable runner is online | `fallbackFromMachineId` is omitted, tool output is unchanged, and no fallback `NoticeLine` renders | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts`, `apps/web/test/chief-reply-machine-meta.test.ts` | this change |
| Fallback or target machine has `computerName` or was later deleted | `MachineFallbackNote` renders `machineDisplayName` when present and falls back cleanly to the machine id when deleted | `apps/web/test/chief-reply-machine-meta.test.ts` | this change |

## Real-model verification

Verified on an isolated `verify-cairn` live stack (real Cairn server, real daemon runner `verify-mac-dd12ad23`, real Vite web UI driven via Playwright) with `opencode-go/iceman-contributor-free` reached through an OpenAI-compatible bridge to the `opencode` CLI:

- Seeded preferred default runner `tw-dev` as offline (`online: 0`) with `team.defaultMachineId` pointing to it, while backup runner `verify-mac-dd12ad23` stayed online.
- Sent Coordinator prompts asking it to run `bash` (`echo FALLBACK_... && hostname`).
- The real model invoked `bash`, received `[tw-dev is offline; this command ran on verify-mac-dd12ad23 instead.]` in the tool result, and cited that exact notice and command output (`FALLBACK_1796354184317`) in its reply.
- Live SQLite `chief_message` persisted the `chief_turn_machine` row with `machineId` set to the backup runner and `fallbackFromMachineId` set to the offline default runner.
- Live Playwright DOM rendered `data-testid="chief-machine-fallback"` as a calm `NoticeLine` separator reading `tw-dev is offline, so this turn runs on verify-mac-dd12ad23` directly above the Coordinator reply bubble.
