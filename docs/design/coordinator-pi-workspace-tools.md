# Coordinator workspace tools on any model — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The in-server (pi) Coordinator is offered `bash`, `read`, `edit` and `write` when a team computer reports `coordinatorWorkspace`; a call is routed as a computer call to one connected capable computer with the conversation's workspace (conversation id, channel project and repo) and its result lands in the turn | Harness (ACP) Coordinator runs, which already have their own shell and file tools; task steps | `packages/shared/src/protocol/coordinator-workspace.ts`, `apps/server/src/services/coordinator-workspace.ts`, `apps/server/src/services/machine-computer.ts`, `apps/server/src/coordinator/runtime/tools.ts` | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` |
| 2 | The runner advertises `coordinatorWorkspace`, prepares the same working folder a harness Coordinator turn gets (project checkout, else the conversation folder) and runs the pi coding-agent tools there with Cairn secrets stripped from the child environment | New sandboxing beyond what harness runs get; git credentials for the Coordinator (harness Coordinator turns get none either) | `apps/daemon/src/backend/coordinator-workspace-tools.ts`, `apps/daemon/src/computer/coordinator-workspace.ts`, `apps/daemon/src/computer/dispatch.ts`, `apps/daemon/src/machine-loop.ts` | `apps/daemon/test/computer-coordinator-workspace.test.ts` |

## User scenario

Someone installs Cairn today, adds an API-key model (for example an OpenCode Go key) as the Coordinator model and opens Cairn on their Mac, which becomes the team's computer. In a channel for their project they type "run echo hi" or "add a line to README.md". Before this change the in-server Coordinator had no shell or file tools, so it could only hand the job to a task. Now it runs the command, or edits the file, on that Mac inside the project's folder (the same folder a harness Coordinator turn uses) and answers with the output. Nothing new is asked of them: no account, key or setting. When no computer that can run the tools is connected, the Coordinator says so in plain words and suggests opening Cairn on a computer or handing the work to a task. A turn woken by mail, a memory edit or a background summary refuses the tools, as harness turns lose their tools on such turns.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| pi turn calls `bash` with a team computer connected | The command runs on that computer and the Coordinator answers with its output | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` | this change |
| No capable computer connected, or only computers on an older Cairn without the capability | The Coordinator says nothing ran and why; old runners are never sent the call | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` | this change |
| Turn woken by mail, a memory edit or a background summary | The tool refuses with "cannot run commands or change files"; nothing runs | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` | this change |
| Runner receives `bash` and `edit` calls | Output comes back from the conversation folder, and the edit lands in the file | `apps/daemon/test/computer-coordinator-workspace.test.ts` | this change |
| Channel project with a local repo whose computer is offline | The Coordinator says the computer holding the project folder is not connected; it does not run on another computer | `apps/server/test/coordinator/coordinator-workspace-tools.test.ts` | later: Coordinator workspace follow-up |
| Long or failing command | Non-zero exit returns the output plus "Command exited with code N"; output over the frame limit is cut with a marker; a command runs at most its timeout (default five minutes) | `apps/daemon/test/computer-coordinator-workspace.test.ts` | later: Coordinator workspace follow-up |
