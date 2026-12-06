# Agent runtimes

Cairn has two agent roles with different runtime needs.

## Coordinator

The Coordinator is the personal-assistant loop in `apps/server/src/coordinator/`. It is always available to the owner, uses the configured model providers, and is responsible for conversation, memory, schedules, lightweight direct tools and deciding when work should become a task. It is not a code runner: heavy repository execution belongs on the execution plane.

Coordinator-facing behavior should be implemented as explicit server services/tools. Do not shell out to arbitrary host commands from the Coordinator path.

## Workers

Workers execute tasks in `apps/daemon`. The daemon prepares a workspace, constructs the runtime environment, starts the selected agent runtime, relays input/output, watches completion, and handles stop/steer/resume behavior. The runner is responsible for process-tree cleanup and for preserving enough session identity to resume or inspect a run.

The current worker implementation still contains step/harness-specific machinery (`step-*`, machine-loop and related modules). New architecture should move toward the unified runtime seam described in `oar-vnext.md` instead of adding another one-off runtime path.

## Runtime adapter contract

A runtime adapter should expose a small contract rather than leaking CLI-specific behavior through the product:

- install/auth/capability discovery,
- model selection,
- session start and resume,
- structured event stream,
- user input/steering/queueing,
- approval and question handling,
- abort/dispose and process cleanup,
- token/quota/error classification where available.

CLI-specific details belong inside the adapter. Product code should consume normalized states such as running, waiting for approval, needs input, rate limited, failed and completed.

## Steering and control

User input while a worker is busy must have one well-defined behavior per runtime:

- steer/interrupt when the runtime supports it,
- queue when it does not,
- stop/abort through the runner control path.

The UI and server should not invent divergent meanings for these actions. If a capability is unavailable, hide or explain the action instead of pretending it worked.

## Reliability expectations

- Runner reconnects must not duplicate externally visible work.
- Process termination must include child processes, not only the top-level CLI.
- Rate limits and auth failures are user-visible states, not stack traces.
- Resume is a runtime capability; where unsupported, start a clearly marked new session rather than fabricating continuity.
- Runtime tests should use recorded/fake harnesses in unit tests and real provider smoke only in explicitly marked integration paths.
