# Machines and runners

A machine is a computer enrolled with the control plane. A runner is the daemon process on that machine that accepts work. The distinction matters: a machine may be online while its runner is starting, updating, draining or unable to accept a particular task.

## Enrollment and identity

Enrollment creates machine credentials and registers capabilities with `apps/server`. Treat machine tokens as secrets. Re-enrollment or host migration must avoid confusing two runner identities on the same central server.

The machine registry should expose enough truth for routing and UI:

- online/offline/starting/updating state,
- host platform and important capabilities,
- runner version/build,
- last seen/heartbeat,
- whether the machine can accept new work.

## Connectivity

Runners connect outward to the server. Do not require inbound ports on user machines. The connection must handle reconnects, duplicate delivery and server restarts without losing externally visible task state.

Offline work is not running work. If the target machine is offline, the task should be visibly parked/queued rather than silently pretending progress.

## Workspaces

Repository execution happens in isolated worktrees or task-specific workspaces. The runner owns setup, cleanup, disk guards and branch naming. A workspace that may be referenced by downstream work must not be garbage-collected early.

Local merge and git helpers in `apps/daemon` are operational code paths, not suggestions; changes there affect landing safety and need focused tests.

## Self-update and lifecycle

Runner self-update must drain or preserve active sessions deliberately. A machine that is updating should report that state, avoid accepting incompatible new work, and restart through the platform service path (`runner-launch-agent`/service modules). Process cleanup must use the process-tree helpers.

## Computer and browser access

`apps/daemon/src/computer/` provides high-privilege screen, browser and desktop capabilities. These are gated by host permissions and platform support. Foreground control is especially sensitive: use the existing permission guards and never bypass them because a test or demo is inconvenient.

## Cross-platform truth

Linux headless runners, macOS desktops and laptops do not have identical behavior. Keep capability checks runtime-driven rather than inferring from hostnames. `docs/ops/cross-os-mini.md` records the operational cross-OS verification loop.
