# Multi-machine dispatch: how other products place and move work

- Date: 2026-11-29
- Workstream: `multi-machine-dispatch`
- Scope: how Devin, Codex cloud, Amp, Cursor background agents, GitHub Actions self-hosted runners and Buildkite agents choose the machine for a piece of work, how they express a hard requirement (platform, labels), and whether they move work between machines. This file is the prior-art input for `docs/design/multi-machine-dispatch-2026-11-29.md`.

## Owner intent

> Send a task to whichever machine has less load (spoken, with the default runner only a higher priority) ... if a task strictly needs this machine, send it there, and support moving tasks between machines. I want to move my development environment to Cairn quickly; today I develop through herdr and one machine feels bad. (Translated from the owner's 2026-11-29 message.)

Three requirements come out of it, and the comparison below is judged against them:

1. The default runner is a preference, not a lock; live load decides where the next task goes.
2. A task can name a hard requirement (a computer, or a platform such as macOS) and is never placed elsewhere.
3. A task can be moved to another machine after it has started.

## Comparison

| Product | Placement | Hard requirement | Load signal | Move running work | Primary source |
|---|---|---|---|---|---|
| Amp runners | The user picks a runner (host + directory) per thread or with `--executor runner:<id>`; a runner serves remote threads only when `amp.remoteThreadCreation.enabled` is set. There is no automatic placement across runners. | The picked runner and its folders; there is no platform label. | None published; the operator sizes the runner. | No. A thread is bound to the runner that serves it. | [Amp Runners](https://ampcode.com/docs/cli/runners) |
| GitHub Actions self-hosted | A job's `runs-on` is matched against runner labels (`self-hosted`, OS, architecture, custom). GitHub routes to any matching **online and idle** runner. If none matches, the job stays queued. Labels are the requirement and the selector at once. | All labels in `runs-on` must be present on the runner (`runs-on: [self-hosted, linux]`). | Idle/online only; a busy runner is simply not chosen. Providers add autoscaling around that. | No. A queued job can be cancelled and re-run. | [Choosing the runner for a job](https://docs.github.com/actions/using-jobs/choosing-the-runner-for-a-job), [self-hosted reference](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) |
| Buildkite agents | Agents carry tags; a step's `agents` map is matched against tags, with `queue` as the common router. Priorities let several agents serve one queue and prefer larger machines (`--priority`), which is the documented spillover/load-balancing strategy. | Every named tag must match; an unmatched step waits. | Priority ordering, not live CPU. Operators use priority + spawn counts. | No. Retry re-dispatches a new job. | [buildkite-agent start](https://buildkite.com/docs/agent/cli/reference/start), [agent prioritization](https://buildkite.com/docs/agent/self-hosted/prioritization), [queues](https://buildkite.com/docs/agent/queues) |
| Devin | Linux by default; an org admin can set the platform or a session can request macOS. Cloud sessions get their own VM, and macOS sessions give up an idle Mac VM and resume from a snapshot. | The chosen platform is a hard requirement (`!mac` in Slack, `platform: "macos"` in the API). | Not load based: a session gets a VM from the provider's pool. | Yes, in effect: the session's snapshot (dependencies, files, code changes) is restored on a new VM. | [macOS support](https://docs.devin.ai/onboard-devin/environment/macos-support), [Devin gets a Mac](https://devin.ai/blog/devin-gets-a-mac), [EC2 Mac scaling](https://aws.amazon.com/blogs/architecture/ai-coding-agents-on-amazon-ec2-mac-how-cognition-scales-devin-for-macos/) |
| Codex cloud | Each task names a **published environment** (setup + repo). The default environment is used when the user does not choose. Tasks can be continued across devices. | The environment, not an OS label; the environment fixes what the container has. | Provider-managed containers; not exposed. | The task continues in its environment; nothing moves it to a different environment. | [Using Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud), [Codex Cloud docs](https://learn.chatgpt.com/docs/cloud) |
| Cursor background/cloud agents | Cloud agents run on Cursor-managed VMs; self-hosted machines are now offered as an option. The user starts an agent rather than picking a host. | The chosen execution mode (cloud VM vs self-hosted machine). | Provider-managed. | Not documented as moving a running agent between machines; the VM is rebuilt per run. | [Cursor Cloud Agents](https://cursor.com/docs), [self-hosted machines announcement](https://x.com/cursor_ai/status/2036873885665419773?lang=en) |
| T3 Code (reference already used in this repo) | Each machine is its own environment; opt-in load balancing for new drafts only. | Candidates must have the project and provider. | A new draft may go to another machine; a running one does not move. | No. | `docs/research/machine-execution-plane.md` and `default-runner-and-platform-routing.md` |

## What the field agrees on

1. **Requirements are labels, not guesses.** GitHub Actions and Buildkite both make the task declare `(label, value)` pairs and route only to runners that carry all of them. A platform need is one such pair. None routes a platform task to a machine of another platform "to keep it moving".
2. **A default is an ordering, not a pin.** GitHub Actions queues a job until an idle matching runner appears; Buildkite uses priorities to prefer one agent class. Neither treats a "default runner" as the only machine that may take work.
3. **Running work is sticky.** Amp, Codex, Cursor and T3 all keep a running thread on its machine (or environment). Devin is the exception, and it pays for it with VM snapshots: moving work is only possible because the *workspace state* is saved and restored, not because a live process migrates.
4. **Moving is a state transfer, not a process migration.** Devin's disk snapshot is the mechanism. For a git-based system the equivalent is: commit and push the work branch, recreate the workspace from that branch on the target, and start a fresh agent session there with the task context.

## What Cairn should take

- Keep the default runner as a **preference**: it takes work while it is calm; a calm other runner takes it when the default is under strain; nothing waits on load.
- Keep a hard platform requirement as a **capability** (`requiredCapabilities.os`, already stored on the task): a Linux runner never claims a macOS task, even when no Mac is online.
- Add **move** as an explicit owner action (spoken or API), implemented as a state transfer: stop the current step keeping changes (the daemon commits and pushes the work branch), record the target machine on the task, and let the next step start there with a fresh session on the recreated workspace. A live process never migrates; the branch does.
- Do not add a movable-snapshot mechanism. Cairn's data plane is git, so the branch plus the confirmed plan and the task text are the context a new session needs.

## Sources read directly in this repository

- `apps/server/src/services/machine-routing.ts` — `resolveWorkerCandidates`, `poolResolution`, `platformFallbackMachineId`.
- `apps/server/src/services/machine-claim.ts` — session affinity (`sessionMachineId`), `priorSessionOf`, fresh-session decision.
- `apps/server/src/services/runner-offline.ts` — `runnerOverrideFor` (the current "run on" path, which refuses a started task).
- `apps/daemon/src/step-session-opener.ts` — a session that cannot resume falls back to a fresh session with the task prompt, plan note and work-branch note.
- `apps/server/src/services/build-stop.ts` — stop keeps the phase and the changes; a queued message can continue the build after the stop.
