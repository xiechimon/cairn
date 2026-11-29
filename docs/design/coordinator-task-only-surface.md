# Coordinator runs on Cairn's tools only — plan, 2026-11-29

The incident this fixes: on 2026-11-28 21:36, the owner asked the Coordinator on the main channel (model `devin/swe-2-1-medium`, `chief-01a1e512-…`) to add a work-time countdown script to "this repository". The turn ran `exec` (`pwd && ls -la && git status`), saw that its own scratch folder was not a git repository, wrote `worktime.py` with a heredoc `cat > worktime.py`, wrote a README, and answered that both files were now in the repository, with `file://` links into `runner-homes/remote-macmini/workspaces/chief-01a1e512…/`. No task was created. In the same minute the same request on a Doubao thread inside a project created `worktime.py` with the runtime's own `Write file` tool first and called Cairn's `create_todo` only afterwards, handing the task a path in its own scratch folder.

Root causes found with that evidence:

1. `agentTurnPolicyFor` defaults a Coordinator turn to `readOnly: false, lockedDown: false, remoteToolsOnly: false` (`packages/shared/src/agent-turn.ts`), so an ACP Coordinator turn runs in the vendor's permissive mode (`bypass` on Devin, `bypass_permissions` on Doubao, `auto` on Antigravity, `bypassPermissions` on Claude Code) with the vendor's own shell and file editors (`apps/daemon/src/backend/acp.ts`, devin bypass block). Task creation was offered and used in that same minute on the other runtime, so this is a surface and ranking defect, not a missing tool.
2. Cairn's system prompt reaches Devin, Doubao and Gemini only as text prepended to the *user* message (`apps/daemon/src/backend/acp.ts`, `sessionPrompt`), while the vendor's own system prompt keeps the system role; only Claude Code and Antigravity accept it as a real system prompt (`sessionMeta`). A coding agent's persona therefore outranks the Coordinator's rules on exactly the runtimes that have the vendor's editors.
3. No server record guards where a file is. `<delivery>` and `rewriteTerminalClaims` cover merged, landed, pushed, released and passing-tests claims, so a sentence placing files in the repository went through untouched.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A Coordinator turn on any daemon (ACP) runtime — Devin, Claude Code, Antigravity, Doubao, Gemini — runs in `relay-only` mode: Cairn's relay tools only, the runtime's own shell, editors and file readers denied by the existing ACP permission gate and vendor mode selection. Task steps keep today's permissions. | The in-server Coordinator runtime (already relay-only through its tool list), task/build/review steps, plan/execute/ask_user/notify_user tool semantics, `user_computer_shell` (a Cairn relay tool, still offered where the machine supports it). | `apps/daemon/src/step-session-opts.ts`, `docs/design/coordinator-normal-permissions.md` | `apps/daemon/test/step-session-opts.test.ts`, `apps/daemon/test/coordinator-normal-permissions.test.ts` |
| 2 | A sentence that says files went into a repository is true only when the turn's task records a commit push or a finished merge; otherwise the server rewrites the streamed and stored reply, and `notify_user` refuses it with the recorded state. | Claims about a path the Coordinator produced itself (a converted PDF, an edited document) — those are not repository claims; VCS state beyond push/merge; moving the existing merged/landed/pushed/released/tests guard. | `packages/shared/src/records/terminal-claims.ts`, `apps/server/src/services/chief.ts` | `apps/server/test/coordinator-repo-claim.test.ts` |

## User scenario

Someone who installed Cairn today opens the Coordinator, points at a project and says "add a small tool to this repository". With Devin selected, the Coordinator now has only Cairn's tools: it cannot open an editor or a shell of its own, so the work it can start is a task — it calls create_todo in the project, says the task is queued on their computer, and the task's report is the only place a commit, push or merge appears. If it answers that the files are in the repository anyway, the reply the user sees says the change is not in the repository yet, with the recorded state (no push, no merge). Nothing new is installed, no account or key is added, and the turn stores nothing beyond the task and messages Cairn already wrote. Where the Coordinator's machine is a headless runner, a quick command the user wanted inline ("run uptime and paste it") becomes a small task instead of running in the chat, because that runtime no longer offers the Coordinator a shell of its own.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Devin or Doubao Coordinator turn tries an editor or shell call | The call is denied to the model with a named reason; the turn continues on Cairn tools; no file appears in the scratch folder | `apps/daemon/test/coordinator-normal-permissions.test.ts` | this change |
| Coordinator turn resumes a thread session opened before this change | The turn starts a fresh session with the new surface (tool digest differs), no stale permissive session is reused | `apps/daemon/test/coordinator-normal-permissions.test.ts` | this change |
| Mail, memory-edit or background-summary Coordinator turn | Stays `relay-only` as today | `apps/daemon/test/coordinator-normal-permissions.test.ts` | this change |
| Build, review and subagent steps | Keep today's `read-only`/`normal` policy and skill lists | `apps/daemon/test/step-session-opts.test.ts` | this change |
| The Coordinator says the files are in the repository with no task, or a task that never pushed | The stored and streamed reply says nothing is committed to the repository yet; `notify_user` fails with the recorded state and nothing is posted | `apps/server/test/coordinator-repo-claim.test.ts` | this change |
| A task in the turn pushed a commit, or a merge step finished | The same sentence passes unchanged | `apps/server/test/coordinator-repo-claim.test.ts` | this change |
| A sentence that merely mentions an empty repository, or a file the turn made in its own folder | Passes unchanged; the repository guard only matches placement claims | `apps/server/test/coordinator-repo-claim.test.ts` | this change |
| A Coordinator turn on a machine with a configured local MCP server | The runtime session lists that server and its tool call is allowed, while `exec` and the file editors stay denied; a turn without the grant lists only Cairn's host server | `apps/daemon/test/coordinator-mcp-tools.test.ts` | this change |
| A Devin Coordinator turn with the user's MCP servers granted | Devin runs in its Code (`accept-edits`) mode, the only one measured to call a non-read-only MCP tool while still asking Cairn before `exec` and file edits (Ask mode hides those tools, Smart and Bypass run the shell without asking); the gate refuses the shell and the editor, allows the MCP call | `apps/daemon/test/coordinator-mcp-tools.test.ts` | this change |

## Out of scope

- Moving or loosening the existing terminal-claim outcomes (merged, landed, pushed, released, tests).
- Giving the Coordinator a Cairn tool that runs a command on the machine it runs on; `user_computer_shell` stays the only shell, offered where the machine supports the owner's computer.
- Which MCP servers a user configures, or new coordinator MCP tools. A Coordinator turn keeps the granted MCP servers of its machine (owner decision 2026-11-29: the Coordinator reads pages through his Browser MCP, so the incident class is writes and repository claims, not reads); it still may not run the runtime's shell or editors.
- The in-server runtime, plan-gate process, and any UI.
