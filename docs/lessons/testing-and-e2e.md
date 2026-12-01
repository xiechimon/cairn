# Testing and E2E lessons

- **Offline worktree deps**: install with `pnpm install --frozen-lockfile --ignore-scripts --offline` (or set `PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false` when reusing copied `node_modules`) before running tests (`#1514`, `#1586`).
- **Loopback integration & proxy**: check `git config --global --get http.proxy` and run loopback integration suites with `NO_PROXY=127.0.0.1,localhost`, without Linux `timeout` on macOS (`#1624`).
- **Node version**: use the `.nvmrc` Node version (`fnm exec --using=24.14.0`) and run timing-sensitive script suites serially (`#2200`).
- **Wait and read output**: wait for queued/async verification runs to exit and run package verification commands from their own package directory (`#1686`, `#1753`); tee long test output to a log file (`#1574`).
- **UI geometry & JSDoc**: measure layout via `getBoundingClientRect` in the page rather than 2x screenshot pixels (`#1706`); check diffs so neighboring JSDoc does not stick to newly inserted components (`#1611`).
- **E2E flake triage**: reproduce suspected flakes with `playwright test <spec> --repeat-each=<n> --workers=1` under load and check `git diff origin/main..HEAD -- apps/web` (`#1856`).
