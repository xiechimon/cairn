# Self-use acceptance evals on the host

Two systemd user timers on the daemon host run the self-use evals (`eval/self-use/`, plan in `docs/design/self-use-acceptance-evals.md`). Units are in `scripts/ops/systemd/`.

| Timer | Does | Cost |
|---|---|---|
| `cairn-self-use-scorecard.timer`, daily 00:30 UTC | `scripts/ops/self-use-scorecard.mjs`: production runs over the last 3 days plus the last 7 results per scenario from the history file. Loads no provider key | none |
| `cairn-self-use-weekly.timer`, Sunday 02:00 UTC | `pnpm run eval:self-use-weekly`: the five scenarios once each, one repetition, appended to the history file | at most 4.6 USD a run (the sum of the scenario caps); the week limit below holds the month under 26 USD |

Both run from `~/cairn-eval/repo`, a dedicated clone that is not a lane worktree. Each run starts by fetching `origin/main` and checking it out detached. The weekly unit then runs `pnpm install --frozen-lockfile`.

## Guards

- `SELF_USE_REQUIRE_SANDBOX=1`: the run refuses (exit 78) when bubblewrap cannot start a sandbox, so the eval shell never runs on the bare host.
- `SELF_USE_WEEKLY_BUDGET_USD=6`: before each scenario the run adds the trailing seven days of history and the scenario's cap; if that passes 6 it stops, records the run as `incomplete`, and exits 3 so the unit shows failed.
- The provider key comes from `~/.config/cairn/self-use-acceptance.env` (`EnvironmentFile`), never from the repository.

## Install

After the change that adds these units is on `main`, run `scripts/ops/install-self-use-eval.sh` on the host. It clones or updates the checkout, installs dependencies, copies the four units to `~/.config/systemd/user/`, reloads and enables both timers. It touches no other unit.

Check with `systemctl --user list-timers 'cairn-self-use-*'`, run the free one with `systemctl --user start cairn-self-use-scorecard.service` and read it with `journalctl --user -u cairn-self-use-scorecard.service`.

## Switch the eval Coordinator to Sonnet

The eval Coordinator defaults to `claude-haiku-5-5`. To change it, uncomment the `Environment=SELF_USE_COORDINATOR_MODEL=claude-sonnet-5-5` line in `~/.config/systemd/user/cairn-self-use-weekly.service` (or edit the unit in the repository and reinstall) and run `systemctl --user daemon-reload`. Task runs stay on `claude-sonnet-5-5`.
