# Onboarding out-of-box polish (#2 / #3 / #4) — plan, 2026-12-01

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Allow manual Runner setup via `window.location.origin` and 8-char approval code (`ApproveByCode`) in `CreateMachineDialog` across all non-ready Tailscale states (`off`, `needs-operator`, `needs-https`, `occupied`, `verifying`, `not-installed`, `not-connected`, `unreachable`, `failed`) and in `MachineAuthorizePage`, with Tailscale demoted to an optional remote-access section | Changes to `TailnetRunnerWizard` one-click Tailscale peer installation or `PhonePairDialog` | `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/routes/machine-authorize-page.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/create-machine-dialog-no-tailscale-wall.test.ts` |
| 2 | Initialize the server sign-in password from `CAIRN_PASSWORD` on first boot when no password is stored yet, refuse invalid `CAIRN_PASSWORD` on boot, expose `cairn` on container `PATH` in `Dockerfile`, add optional `CAIRN_PASSWORD` to `deploy/vps/docker-compose.yml` / `.env.example`, register `CAIRN_PASSWORD` in `scripts/product-surface-registry.json`, and update VPS/getting-started/config docs | Re-introducing access-token paste login in the browser or changing existing `CAIRN_REQUIRE_TOKEN=1` refusal | `apps/server/src/server-owner.ts`, `apps/server/src/index.ts`, `packages/shared/src/brand.ts`, `Dockerfile`, `scripts/docker-entrypoint.sh`, `deploy/vps/docker-compose.yml`, `deploy/vps/.env.example`, `scripts/product-surface-registry.json`, `docs/deploy/self-hosted-vps.md`, `docs/getting-started.md`, `docs/configuration.md` | `apps/server/test/owner-password.test.ts` |
| 3 | Print an openable `http://<host>:<port>/app` URL and the `cairn` CLI install source (`install-runner.sh`) in `startupMessage` on server listen | Changing `tokenAuthStartupLines` token-auth wording | `apps/server/src/startup-log.ts`, `apps/server/src/index.ts` | `apps/server/test/startup-log.test.ts` |

## User scenario

Someone who cloned Cairn or started the Docker/VPS image today opens the server logs or browser for the first time without Tailscale and without a desktop app:

1. In `pnpm start` logs, they immediately see a clickable `http://127.0.0.1:8787/app` URL and how to install the `cairn` CLI (`install-runner.sh`), instead of being told to run an uninstalled `cairn` command or `<server-url>`.
2. In Docker/VPS (`CAIRN_REQUIRE_TOKEN=1`), setting `CAIRN_PASSWORD` initializes `<CAIRN_HOME>/owner-password.json` on first boot so they can open `/app` and sign in right away with their password (or run `cairn password` inside the container via `PATH`), instead of hitting a dead-end "no sign-in password is set" screen.
3. In **Add Runner** and `/app/machines/authorize`, even when Tailscale is not installed, not connected, or Serve is off, they immediately see the install command, `cairn start --server <window.location.origin>`, and the 8-character approval code input (`ApproveByCode`), with Tailscale shown below as an optional cross-network option.

- **Accounts, keys, and storage**: `CAIRN_PASSWORD` is never stored in plain text or logged; it is hashed with scrypt into `<CAIRN_HOME>/owner-password.json` (`0600`) only when that file does not exist yet.
- **Failure view**: an invalid `CAIRN_PASSWORD` (`< 8` or `> 256` chars) exits `1` before opening the DB or port without printing the password value; an invalid or expired 8-char pairing code shows the inline toast error in `ApproveByCode`.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| `CreateMachineDialog` opened when Tailscale Serve is `off` or `needs-operator` | Manual desktop/CLI tabs with `window.location.origin` and `ApproveByCode` are immediately usable; Tailscale sits below as optional with inline enable/retry and `Done` in footer | `apps/web/test/create-machine-dialog-no-tailscale-wall.test.ts` | this change |
| `/app/machines/authorize` opened with no `?enroll=` and Tailscale `not-connected` or `not-installed` | Install command, `cairn start --server <window.location.origin>`, and `ApproveByCode` 8-character code input render immediately instead of blocking | `apps/web/test/create-machine-dialog-no-tailscale-wall.test.ts` | this change |
| `CreateMachineDialog` and `/app/machines/authorize` when Tailscale IS `ready` | `start --server` uses the verified Tailscale URL rather than `window.location.origin` | `apps/web/e2e/machine-add-dialog.spec.ts` | this change |
| Fresh server boot with `CAIRN_REQUIRE_TOKEN=1`, `CAIRN_TOKEN`, and valid `CAIRN_PASSWORD` | `owner-password.json` (`0600`) is initialized automatically and `/api/auth/password` signs in with `204` | `apps/server/test/owner-password.test.ts` | this change |
| Server restart with `CAIRN_PASSWORD` still in env after the user changed their password | Existing `owner-password.json` is preserved and not overwritten by `CAIRN_PASSWORD` | `apps/server/test/owner-password.test.ts` | this change |
| Fresh boot with `CAIRN_PASSWORD` shorter than 8 characters (or empty string) | Short `CAIRN_PASSWORD` refuses boot (`exit 1`) naming `CAIRN_PASSWORD` without logging the secret; empty string counts as unset | `apps/server/test/owner-password.test.ts` | this change |
| `Dockerfile` exposes `cairn` on `PATH` inside the container | `cairn password` / `cairn token` work directly inside the container without manual `node dist/index.mjs` paths | `apps/server/test/owner-password.test.ts` | this change |
| `startupMessage` called with `{ host: '127.0.0.1', port: 8787 }` or `{ host: '0.0.0.0', port: 8787 }` | Logs openable `http://127.0.0.1:8787/app` URL and `install-runner.sh` source for `cairn` | `apps/server/test/startup-log.test.ts` | this change |
