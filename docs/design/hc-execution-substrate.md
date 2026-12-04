# herdr-core (hc) execution substrate & terminal bridge — plan, 2026-12-04

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Per-task isolation command builder for the 4 supported harnesses (`claude`, `devin`, `agy`, `pi`), idempotent `.git/info/exclude` `.cairn/` guard, and env-only secret injection | Legacy `apps/daemon/src/backend/**` adapters and modifying user global CLI configs | `apps/server/src/services/hc-harness.ts`, `apps/server/src/services/hc-client.ts` | `apps/server/test/hc-harness.test.ts` |
| 2 | Thin `herdr-core` (`hc`) client wrapper (`probe`, `machines`, `terminals`, `run`, `send`, `read`, `kill`, framed `hc connect` live stream), authenticated Cairn REST routes (`/api/teams/:teamId/hc/*`), signed Worker callback (`POST /api/hc/report`), and on-demand WS terminal bridge (`/api/teams/:teamId/hc/terminals/:id/ws`) with `humanIntervened` tracking | Coordinator runtime changes (`apps/server/src/coordinator/**`), deleting `apps/daemon`, and Web SidePanel UI | `apps/server/src/services/hc-client.ts`, `apps/server/src/services/hc-terminal-socket.ts`, `apps/server/src/routes-hc.ts`, `apps/server/src/routes.ts`, `apps/server/src/index.ts`, `apps/server/src/context.ts`, `packages/shared/src/remote-access.ts` | `apps/server/test/hc-substrate.test.ts` |
| 3 | Web SidePanel embedded `@xterm/xterm` terminal view & fullscreen takeover | Server `hc` substrate (covered by rows 1–2) | `apps/web/src/board/hc-terminal-pane.tsx` | `apps/web/e2e/hc-terminal.spec.ts` |
| 4 | Meta-Coordinator ↔ Project-Coordinator async delegation, unhosted repo Tailscale snapshot sync, and `apps/daemon` retirement | Slice 1 `hc` execution substrate | `apps/server/src/coordinator/runtime/tools.ts` | `apps/server/test/coordinator/delegation.test.ts` |

## User scenario

A developer running Cairn on a host with `herdr-core` (`hc`) and Tailscale SSH wants to launch isolated coding-agent tasks (`claude`, `devin`, `agy`, or `pi`) across their machines without installing or maintaining `cairn-daemon`, receive explicit Worker progress/question/completion reports via a per-task signed callback token, and open an on-demand live terminal stream in the browser whenever a Worker blocks. If `hc` is missing or its server is stopped, Cairn reports a clear `unavailable` status instead of crashing or silently failing; task briefs and `.cairn/` files are excluded via `.git/info/exclude` so `git add -A` never commits temporary task state, and secrets travel only through process environment variables.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `hc` binary missing or `hc server` unreachable | `GET /api/teams/:teamId/hc/status` returns `{ available: false, error }`; mutating `hc` endpoints return 503 with structured reason | `apps/server/test/hc-substrate.test.ts` | this change |
| Unknown harness kind, invalid terminal name, or malformed request body | Rejected with 400 validation error before spawning any process | `apps/server/test/hc-harness.test.ts` | this change |
| `.cairn/` brief/config materialized inside a repo or git worktree | `ensureCairnGitExclude` resolves the real gitdir `info/exclude` (including `.git` pointer files) and adds `.cairn/` idempotently without duplicating lines; secrets appear only in env | `apps/server/test/hc-harness.test.ts` | this change |
| Worker calls `POST /api/hc/report` with missing, expired, or tampered token | Rejected with 401; valid task report token accepts structured `progress`/`done`/`ask`/`failed` report and updates stored reports | `apps/server/test/hc-substrate.test.ts` | this change |
| On-demand WS terminal stream opened with invalid or reused single-use ticket | Upgrade rejected cleanly; valid ticket streams live framed `hc connect` output, records `humanIntervened = true` on client input, captures tail output on close, and terminates the child stream with zero orphans | `apps/server/test/hc-substrate.test.ts` | this change |
| Web SidePanel `@xterm/xterm` auto-fit resize & fullscreen takeover | Terminal fits SidePanel width and expands to fullscreen on click | `apps/web/e2e/hc-terminal.spec.ts` | later: hc-slice-2 |
| Meta-Coordinator async delegation & 3-round self-repair circuit breaker | Project Coordinator retries locally up to 3 times before escalating a QuestionCard | `apps/server/test/coordinator/delegation.test.ts` | later: hc-slice-3 |
| Unhosted local-only repo Tailscale snapshot sync | Local dirty worktree syncs cleanly to remote worktree and delivers back to a new branch | `apps/server/test/hc-local-sync.test.ts` | later: hc-slice-3 |
