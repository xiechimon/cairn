# Linux runner self-update and OS identity — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A read-only install (root-owned npm `-g`) stages the release runner into the writable CAIRN home and updates itself | Changing npm publish or the release pipeline | `apps/daemon/src/self-update.ts` | `apps/daemon/test/self-update.test.ts` |
| 2 | The updater accepts the manifest's own (newer) version when the server's target lags the manifest instead of failing `no-asset` | Release-watcher caching | `apps/daemon/src/self-update.ts` | `apps/daemon/test/self-update.test.ts` |
| 3 | A 231 MB runner artifact download is not aborted after 120 s | General network retry policy | `apps/daemon/src/self-update.ts` | `apps/daemon/test/self-update.test.ts` |
| 4 | Capabilities report the machine arch and the Runners row shows distro + arch for linux/darwin/windows | New icon set | `packages/shared/src/records/machine-capabilities.ts`, `apps/daemon/src/machine-capabilities.ts`, `apps/web/src/components/machine-label.tsx`, `apps/web/src/resources/machine-row.tsx` | `packages/shared/test/machine-capabilities.test.ts`, `apps/web/test/machine-row.test.tsx` |

## User scenario

A newcomer on a fresh Linux box runs `npm i -g @xiechimon/cairn-cli` as root per the docs. The installed build reports no OS and no runner protocol, so the Runners row reads "system unknown" and "needs a Cairn update", and the updater refuses because the npm prefix is root-owned. The row must show "Debian · x64" and the runner must move to the release version on its own, without the user running npm again.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Install prefix read-only, CAIRN home writable | row updates on its own | `apps/daemon/test/self-update.test.ts` | this change |
| Server target 0.1.952 while the manifest already serves 0.1.955 | update continues to 0.1.955 | `apps/daemon/test/self-update.test.ts` | this change |
| 231 MB artifact on a slow link | download completes | `apps/daemon/test/self-update.test.ts` | this change |
| Linux/arm64, macOS/x64, win32 | row shows distro and arch | `apps/web/test/machine-row.test.tsx` | this change |
| Runner reports no release version | treated as updatable | `apps/daemon/test/self-update.test.ts` | this change |
