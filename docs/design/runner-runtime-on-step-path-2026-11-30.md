# Bundled Node runtime for runner steps — plan, 2026-11-30

Found while running the first sandbox task on the freshly installed Debian runner: the install ships Node 22 (`~/.cairn/runtime/current/bin/node`) because the machine had none, yet a task that ran `node -v` reported `node: command not found`. The step environment only inherits the runner process PATH, and a login shell (`bash -lc`, what agent tools use) resets PATH from `/etc/profile`, dropping the runtime directory in both cases.

The machine's own toolchain stays first: the runtime is appended to PATH, so a system `node` keeps winning.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | When `<cairnHome>/runtime/current/bin/node` exists, append that directory to the step PATH (after the machine's own directories), and export `CAIRN_NODE_RUNTIME`; when it does not exist, leave PATH untouched. | Prepending the runtime, installing more tools into it, changing the runner's own PATH. | `apps/daemon/src/step-env.ts` | `apps/daemon/test/step-env.test.ts` |
| 2 | Keep the runtime reachable after a login shell resets PATH: the isolated-home login profiles append `CAIRN_NODE_RUNTIME` when it is not already present, for normal and read-only steps. | Rewriting `/etc/profile`, writing the real user's shell profile, changing the host-tool launchers. | `apps/daemon/src/developer-access.ts` | `apps/daemon/test/step-env.test.ts` |

## User scenario

A user adds a bare Linux box from Add Runner. Cairn installs its own Node because the machine has none, the runner comes online, and a task asks `node -v` or runs a Node script. The task now finds `node` — the same binary the runner itself uses — instead of failing with `command not found`; on a machine that already has Node, that machine's Node still wins, so nothing changes for users who manage their own toolchain.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The machine has its own Node | The machine's `node` runs; the bundled one is only at the end of PATH | `apps/daemon/test/step-env.test.ts` | this change |
| The machine has no Node but Cairn installed its runtime | Task commands find the bundled Node | `apps/daemon/test/step-env.test.ts` | this change |
| The agent runs commands through a login shell | The profile re-adds the runtime after `/etc/profile` resets PATH | `apps/daemon/test/step-env.test.ts` | this change |
| A read-only step | Same runtime reachability, no host sign-in tools | `apps/daemon/test/step-env.test.ts` | this change |
| No bundled runtime (desktop app, host runner) | PATH and profiles are unchanged | `apps/daemon/test/step-env.test.ts` | this change |
