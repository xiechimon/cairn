# Tailnet Add Runner on a brand-new computer — plan, 2026-11-30

Found while installing Cairn from production **Add Runner** on a never-enrolled Debian 12 GCE VM (`cairn-enroll-test`). Three product defects block the owner's scenario (Add Runner → pick the discovered computer → install → online) on a machine that has never had Cairn:

1. The server never learns the peer's SSH host key. Discovery already receives `sshHostKeys` from `tailscale status --json`, but the plain-`ssh` transport (used on macOS servers) runs with `StrictHostKeyChecking=yes` and no key source, so the first install fails `host-key-unknown` and the row only offers Retry, which fails the same way.
2. A failure in the install step renders no explanation: `errorCopy` exists but is only drawn for the enrolling and starting steps, so the user sees "Setup failed" with no sentence and no next action.
3. A fresh Debian 12 has no Node.js, and the bootstrap refuses with `no-node`. The dialog promises to install and start the runner; the user has no command to run and no link.

Direction 2 remains the design; this change makes its first real install finish on a new machine.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Pin the peer's discovered SSH host keys on the bootstrap job (new `hostKeys` column, refreshed from discovery when a retry runs), and for the plain-`ssh` transport write a job-scoped `known_hosts` from those keys with `StrictHostKeyChecking=yes`; a key that differs from the discovered set still fails `host-key-unknown`/`host-key-changed`. | Trusting `accept-new`/`StrictHostKeyChecking=no`, editing the user's own `known_hosts`, changing the `tailscale ssh` transport, and any Tailscale ACL change. | `apps/server/src/services/runner-bootstrap.ts`, `apps/server/src/index.ts`, `apps/server/src/db/schema.ts`, `apps/server/drizzle/0281_runner_bootstrap_host_keys.sql`, `apps/server/drizzle/meta/*` | `apps/server/test/runner-bootstrap-host-keys.test.ts` |
| 2 | Draw the install-step failure with the same title/message card as the other steps, so a failure always names the cause and keeps Retry; `no-node` copy names the version and what the installer tried. | Restyling the wizard, adding a new state, changing the manual path. | `apps/web/src/resources/tailnet-runner-wizard.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/e2e/machine-tailnet-add.spec.ts` |
| 3 | When the target has no Node.js 22.19+, download the official Node 22 LTS `tar.gz` for its OS/arch into `~/.cairn/runtime`, verify the published SHA-256, and use it for install, enrollment and start; reuse an existing 22.19+ Node and keep the rest of the install unchanged. | Installing Node system-wide, `sudo`, apt/npm/homebrew, pinning one patch version forever, changing the published CLI download. | `apps/server/src/services/runner-bootstrap-script.ts` | `apps/server/test/runner-bootstrap-node.test.ts` |
| 4 | A peer whose earlier bootstrap created a machine row that never connected stays addable, and starting again clears that never-connected row so the computer ends with exactly one row; a machine that connected before keeps the peer marked as enrolled. | Deleting a machine that ever connected, merging rows by hand, changing enrollment authorization. | `apps/server/src/services/runner-bootstrap.ts` | `apps/server/test/runner-bootstrap-retry.test.ts` |
| 5 | A Tailscale policy refusal (`tailnet policy does not permit you to SSH as user X`) is classified as `auth-refused`, so the dialog offers the login-user field instead of a generic retry. | Editing the user's ACL, guessing a login user, accepting a password. | `apps/server/src/services/runner-bootstrap.ts` | `apps/server/test/runner-bootstrap-errors.test.ts` |
| 6 | Every progress line the remote script prints carries the server's `CAIRN_BOOTSTRAP` marker, the Linux user unit enables lingering before it starts so the runner survives the install session, and a machine without systemd or launchd starts the runner detached instead of blocking the script. | Changing the marker protocol, adding a second service manager, running the installer as root. | `apps/server/src/services/runner-bootstrap-script.ts` | `apps/server/test/runner-bootstrap-script.test.ts` |

## User scenario

Someone who installed Cairn today opens **Runners → Add Runner** on their Mac and sees the Linux box from their tailnet listed as directly addable. They click it and press the add button; Cairn reaches it over Tailscale, installs the CLI, enrolls it, starts it, and the machine turns online — they never open a terminal on that computer and never type its address. The only credential is the short-lived Cairn enrollment token written under that machine's home. If the machine has no Node.js, Cairn downloads a private copy instead of asking them to; if Tailscale asks to confirm the SSH connection, the dialog shows the link and waits; if a step fails anyway, the row says why in one sentence and offers Retry.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| The peer was never contacted over SSH before | The install proceeds using the host key Tailscale reported for that node | `apps/server/test/runner-bootstrap-host-keys.test.ts` | this change |
| The peer presents a different host key than Tailscale reports | "The SSH host key changed", no install runs | `apps/server/test/runner-bootstrap-host-keys.test.ts` | this change |
| A retry runs after the peer re-keyed | The refreshed keys are used; the row updates instead of dead-ending | `apps/server/test/runner-bootstrap-host-keys.test.ts` | this change |
| The server's Tailscale client reports no host keys for the peer | The job keeps today's `host-key-unknown` failure and Retry | `apps/server/test/runner-bootstrap-host-keys.test.ts` | this change |
| The install step fails (SSH, disk, npm) | The install step shows the cause sentence and Retry | `apps/web/e2e/machine-tailnet-add.spec.ts` | this change |
| The target has no Node.js at all | Cairn downloads Node 22 LTS, verifies the SHA-256 and continues to enroll | `apps/server/test/runner-bootstrap-node.test.ts` | this change |
| The target already has Node.js 22.19+ | No download; the existing `node` is used | `apps/server/test/runner-bootstrap-node.test.ts` | this change |
| The target's Node.js is older than 22.19 | The downloaded runtime is used instead of the old binary | `apps/server/test/runner-bootstrap-node.test.ts` | this change |
| The Node download or checksum fails | a plain Node.js sentence with Retry; nothing half-extracted stays in `~/.cairn/runtime/current` | `apps/server/test/runner-bootstrap-node.test.ts` | this change |
| The first install fails before the runner connects | The peer stays addable and the next install leaves one row for that computer | `apps/server/test/runner-bootstrap-retry.test.ts` | this change |
| A machine that connected before is now offline | It keeps its enrolled row and cannot be added twice | `apps/server/test/runner-bootstrap-retry.test.ts` | this change |
| Tailscale SSH check mode holds the first connection | Unchanged: the dialog shows the confirmation link and "Confirmed, continue" | `apps/server/test/runner-bootstrap-errors.test.ts` | later: existing behaviour, no change |
| The target's login user differs from the server's OS user | Unchanged: "This computer did not allow Cairn to sign in" with the login-user field | `apps/web/e2e/machine-tailnet-add.spec.ts` | later: existing behaviour, no change |
| The tailnet policy refuses the server's login user | The dialog names the refusal and offers the login-user field; retrying with a permitted user continues | `apps/server/test/runner-bootstrap-errors.test.ts` | this change |
| The runner starts but the server never sees the install finish | The script reports installed and starting with the marker the server reads, so the row shows the version and comes online | `apps/server/test/runner-bootstrap-script.test.ts` | this change |
| The target has no lingering user manager | The Linux unit enables lingering so the runner keeps running after the install session ends | `apps/server/test/runner-bootstrap-script.test.ts` | this change |
| The target has neither systemd nor launchd | The runner starts detached and the install reports starting instead of waiting forever | `apps/server/test/runner-bootstrap-script.test.ts` | this change |
