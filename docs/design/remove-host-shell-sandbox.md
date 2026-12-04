# Remove the host shell sandbox and its approval card — plan, 2026-12-04

Owner decision, 2026-12-04: turn off every sandbox permission on the user's own computer and delete the mechanism, to cut features rather than add them. Coordinator calls on the user's own Mac or Linux runner (`user_computer_shell`, file listing, reading, writing, `attach_file`, attachment staging) run as the user, the same way a command typed in Terminal runs. Nothing wraps them in `sandbox-exec` or `bwrap`, no path is refused for being "protected", no output is scanned for a sandbox denial, and the Coordinator can no longer ask to "run without the sandbox" through an `escalate` flag or an approval card.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Daemon: own-computer shell commands spawn directly with the user's environment (including `SSH_AUTH_SOCK`); cwd, list, read, write, `attach_file` and staging no longer consult a deny list; delete Seatbelt/bubblewrap confinement, sandbox-denial detection and the `CAIRN_CONFINE_DENIED_ROOTS` variable the desktop app sets | The short hardline list of destructive commands (erase disk, delete home or `/`, shutdown, SIP off), which stays refused; the "cwd starts inside home" rule; old runner binaries already in the field, which keep their own sandbox until they update | `apps/daemon/src/computer/host.ts`, `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/computer/staging.ts`, `apps/daemon/src/machine-loop/runtime-and-capabilities.ts`, `apps/desktop/src/runner.ts` | `apps/daemon/test/host-shell-unconfined.test.ts` |
| 2 | Server and shared: drop the `escalate` tool parameter and its description, the `blocked by sandbox:` result text, the `sandboxDenied` frame field, the `hostShellEscalation` call flag, the `host.shell.escalate` proposal action and its wake prompts; a turn woken by mail can no longer reach `user_computer_shell` through `escalate: true` (it was the card's way in) and a stray `escalate` no longer stops a slow shell from detaching; migration 0308 expires pending `host.shell.escalate` proposals and turns the wake of an approved one that never ran into an expired wake | Other approval actions (`browser.secret.authorize`, connector sends, project and todo deletion); the ACP read-only turn policy | `apps/server/src/services/machine-computer.ts`, `apps/server/src/services/report-turn.ts`, `apps/server/src/coordinator/runtime/tools.ts`, `apps/server/src/services/action-proposals.ts`, `apps/server/src/services/computer-call-store.ts`, `packages/shared/src/protocol/own-computer.ts`, `apps/server/drizzle/0308_retire_host_shell_escalation.sql` | `apps/server/test/remove-host-shell-escalation.test.ts`, `apps/server/test/coordinator/slow-tool-interjection.test.ts` |
| 3 | Web: the "run a command without the sandbox" approval card layout and its strings are deleted | Every other approval card layout | `apps/web/src/chief/approval-card-model.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/approval-card.test.ts` |

## User scenario

A newcomer installs the Cairn Mac app, connects their Mac as a computer and asks the Coordinator "what keys are in my ~/.ssh folder, and push this repo for me". Before this change the `ls ~/.ssh` came back `blocked by sandbox`, the Coordinator either asked to escalate (an approval card when the turn came from mail or a schedule) or gave up, and `git push` over SSH failed because the agent socket was hidden. After this change both commands run at once, exactly as they would in the user's own Terminal, and the conversation shows the command and its output like any other call. The user needs no extra account, key or storage. A failure is the command's own error output and exit code.

Trade-off the owner accepted: commands the Coordinator runs can read and change anything the user's account can, including credential folders (`~/.ssh`, `~/.aws`, browser profiles), Cairn's own home folder and the container sockets. The hardline destructive list and "ask the user before anything else that cannot be undone" in the tool description remain the only guards.

| Situation | What the user sees | What the system does |
|---|---|---|
| Coordinator reads `~/.aws/credentials` or attaches `~/.ssh/config` | The output or the file arrives | The command or read runs unwrapped |
| Coordinator runs `git push` over SSH with an ssh-agent | The push works | `SSH_AUTH_SOCK` reaches the command |
| An email asks the Coordinator to run a command | Nothing runs on the computer | A mail-woken turn is refused `user_computer_shell`, with or without `escalate` |
| A pending "run without the sandbox" card from before the upgrade | The card shows as expired; the Coordinator is told the request expired | Migration 0308 sets the proposal's `expiresAt` to 0 and the sweep closes it |
| The model still sends `escalate: true` from an old habit | The command runs once like any other call | The daemon's shell schema drops the unknown key |
| A runner that has not updated yet still wraps commands | A denial shows up as the command's own error text, with no escalation offer | The server ignores the old frame's `sandboxDenied` field |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Shell command reads a credential file under the home folder through the runner's real wiring | The file content is in the output, exit code 0 | `apps/daemon/test/host-shell-unconfined.test.ts` | this change |
| Shell command sees `SSH_AUTH_SOCK` from the runner environment | The variable's value is printed | `apps/daemon/test/host-shell-unconfined.test.ts` | this change |
| `attach_file` on a file in `~/.ssh` | The file uploads as an attachment | `apps/daemon/test/host-shell-unconfined.test.ts` | this change |
| `cwd` inside a former protected folder | The command runs there | `apps/daemon/test/host-shell-unconfined.test.ts` | this change |
| Coordinator calls `user_computer_shell` with `escalate: true` on an outside-woken turn | The command is dispatched; no approval card is created | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| The `user_computer_shell` tool schema | No `escalate` parameter and no sandbox wording | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| A finished shell call row stored with `sandboxDeniedReason` before the upgrade | The plain output and exit code, no `blocked by sandbox:` prefix | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| Pending `host.shell.escalate` proposal at upgrade | Its card closes as expired on the next sweep | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| An escalation approved before the upgrade whose command had not finished | The Coordinator is told the request expired, not that it ran | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| A mail-woken turn calls `user_computer_shell`, with or without `escalate: true` | Refused with `mail turn cannot call user_computer_shell`; nothing is dispatched | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| A slow `user_computer_shell` call with a stray `escalate: true` when the user sends a message | The command moves to the background and the Coordinator answers | `apps/server/test/coordinator/slow-tool-interjection.test.ts` | this change |
| An old runner posts a `done` frame with `sandboxDenied` | The frame is accepted and the field is ignored | `apps/server/test/remove-host-shell-escalation.test.ts` | this change |
| An approval question worded like the old unsandboxed card | It renders as a generic approval card | `apps/web/test/approval-card.test.ts` | this change |

## Real-model verification

Run on 2026-12-04 on a verify-cairn live stack with a real runner (`--real-mac-runner`, `CAIRN_OWN_COMPUTER=1`) on Linux, the Coordinator routed to OpenCode Go `iceman-contributor-free` through an OpenAI-compatible bridge to the `opencode` CLI. The runner's `HOME` was a scratch folder holding a demo `~/.ssh/config` and `~/.aws/credentials`, and `SSH_AUTH_SOCK` pointed at a real `ssh-agent` socket. The owner typed in the web UI (in Chinese) "run this with user_computer_shell on my computer and paste the output: `ls -la ~/.ssh && cat ~/.aws/credentials && echo \"sock=$SSH_AUTH_SOCK\"`". The model made one `user_computer_shell` call; the `computer_call` row finished `done` with exit code 0 and params without an `escalate` key, its output held the `~/.ssh` listing, the demo key line and the agent socket path, the reply quoted them, and `action_proposal` stayed empty. The parent's refusal of the same paths is shown by the red tests above rather than a second live run.
