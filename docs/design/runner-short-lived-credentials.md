# Runner Short-Lived Credentials — plan, 2026-12-01

Prior art: `docs/research/runner-short-lived-credentials-2026-12-01.md`. Replaces `docs/design/runner-token-rotation.md` (deleted) and the scheduled rotation in `docs/design/settings-trim.md`. Owner decision (ian, 2026-12-01): users never see or handle a Runner token; a leaked credential must stop working by itself; "Delete Runner" stays the one action for a lost or untrusted computer.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Delete manual and scheduled token rotation: `POST /api/machines/:id/rotate-token`, `token.rotate` stream event, token-rotate claim and ack routes, daemon handler and `pending-token-rotation.json`, `dueEvent` rows of kind `machine-token-rotate`, columns `machine.pendingTokenHash` and `machine.tokenReauthRequired`, registry rows, feature-map entry, `docs/design/runner-token-rotation.md` | Any new credential behavior; revoke and delete semantics | `apps/server/src/services/machine-revoke.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/db/schema.ts`, `packages/shared/src/protocol/machine-wire.ts`, `apps/daemon/src/machine-loop.ts` | `apps/server/test/machine-credential-removal.test.ts` |
| 2 | Server: device public key per machine, one-time bind with the enrollment token, stateless challenge, signed-challenge to 10 minute HMAC access token, bearer check that accepts access tokens and (until bind) the legacy token, in-flight checks that survive expiry | Enrollment flows keep returning the enrollment token unchanged; no UI | `apps/server/src/services/machine-credential.ts`, `apps/server/src/services/machines.ts`, `apps/server/src/routes-machine.ts`, `apps/server/src/db/schema.ts`, `packages/shared/src/protocol/machine-wire.ts` | `apps/server/test/machine-credential.test.ts` |
| 3 | Runner side (CLI daemon and desktop): Ed25519 key in `device.json`, bind right after enrollment, background renewal, one replay on 401, `machine.json` without a token once bound, legacy fallback when the server has no bind route | Server changes; any prompt or setting | `apps/daemon/src/machine-credential.ts`, `packages/shared/src/node/runner-credential.ts`, `apps/daemon/src/machine-loop.ts`, `apps/daemon/src/state.ts`, `apps/desktop/src/runner.ts`, `packages/shared/src/protocol/executor.ts` | `apps/daemon/test/machine-credential.test.ts` |

## User scenario

A newcomer installs Cairn and pairs a computer: on the desktop app the local Runner pairs itself, on another computer they run one command and approve it in the browser, or a headless box is paired with an API key. They never see the word token for a Runner, and there is no Runner token menu item, setting, banner or copy button. Behind the scenes the computer makes a private key in its own Cairn folder (the `device.json` file, readable only by the user) and shows the server only the public half once, right after pairing. From then on the computer proves it holds the key and gets a credential that lasts ten minutes; it renews it quietly while it works. If the user ever pastes a log, a screenshot or a config file into a chat, no Runner credential in it is still valid ten minutes later, and nothing in the files they could paste is a usable password (the private key is never sent anywhere and is not in `machine.json`). If a computer is lost or no longer trusted, they open Settings -> Runners and press `Delete Runner`; its credentials stop working at once. Nothing is asked of them that costs money, needs a new account or a key; the key is stored only on that computer. If the server cannot be reached the Runner shows Offline as today and reconnects by itself; if the computer was deleted it shows the existing "needs re-pairing" message.

## Scenario table

| Situation | What the user sees | What the system does | Wait and cost |
|---|---|---|---|
| Fresh pairing on a new server | Same pairing flow as today, nothing new | Enrollment returns a one-time pairing secret; the Runner binds its public key with it at once, drops the secret, then renews a ten minute credential | One extra request at pairing |
| Existing paired Runner after the server upgrades, Runner still old | Nothing; Runner stays Online | Server keeps accepting that Runner's old token because no key is bound | None |
| Existing paired Runner after the Runner updates, server still old | Nothing; Runner stays Online | Bind returns 404, the Runner keeps using the old token and tries again at its next connect | One failed request per connect |
| Existing paired Runner, both new | Nothing; Runner stays Online | First connect binds the key, the old token stops working, the file on disk loses it | One request, once |
| Token pasted into a log | Nothing | Dead within ten minutes; the long-lived secret is never sent after bind | None |
| Lost computer | Press `Delete Runner` | Row retired, key and enrollment secret cleared, in-flight and new requests get 401 | None |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Rotate route, token.rotate event, claim/ack routes, rotation columns and scheduled rotation are gone | Runners row menu unchanged (default, delete); no rotation behavior anywhere | `apps/server/test/machine-credential-removal.test.ts` | this change |
| Migration drops `pendingTokenHash`, `tokenReauthRequired` and deletes leftover `machine-token-rotate` due events without touching `tokenHash` | Paired Runners stay Online across the upgrade | `apps/server/test/machine-credential-removal.test.ts` | this change |
| Access token expires in the middle of a step | Step keeps running; the long poll and the open stream stay up; the next request is renewed and replayed once | `apps/server/test/machine-credential.test.ts` | this change |
| Server restarts | Runner stays Online; the same access token still verifies, challenges older than 60 seconds are refused and re-requested | `apps/server/test/machine-credential.test.ts` | this change |
| Clock skew between Runner and server | Nothing; expiry and challenge age use only the server clock and the Runner counts down from the time it received the response | `apps/daemon/test/machine-credential.test.ts` | this change |
| Offline for days then back | Runner mints a new credential from its key with no pairing step | `apps/daemon/test/machine-credential.test.ts` | this change |
| Two Runners claim the same machine (same enrollment secret used twice) | The second bind is refused with 401, the first key stays; the second Runner shows the existing re-pairing message | `apps/server/test/machine-credential.test.ts` | this change |
| A signature from a different key, a replayed challenge or an expired challenge | 401, no token issued | `apps/server/test/machine-credential.test.ts` | this change |
| Machine deleted while a renewal is in flight | Renewal returns 401 with the same retired-machine answer; the Runner stops renewing and shows the existing re-pairing message | `apps/server/test/machine-credential.test.ts` | this change |
| Re-pairing the same computer (`cairn logout` then start) | Same row, same defaults and routes; key is bound again; tokens minted before are rejected at once | `apps/server/test/machine-credential.test.ts` | this change |
| Desktop sleep and wake | On wake the first request may meet an expired credential, gets 401, renews and replays once; no user-visible error | `apps/daemon/test/machine-credential.test.ts` | this change |
| Old Runner on new server, new Runner on old server | See scenario table; neither is stranded | `apps/daemon/test/machine-credential.test.ts` | this change |
| Runner with no host key (Windows) re-pairs under a new name | Still one row per computer: the enrollment presents the device public key with a signature over a server nonce, and only a valid signature reuses the row that has it bound (a bare or forged key falls through); host key stays the match for Runners that never bound | `apps/server/test/machine-credential.test.ts` | this change |
| Local desktop Runner (`apps/desktop/src/runner.ts`) verifies its stored machine at startup | Starts without a token in `machine.json`; no re-pairing prompt | `apps/daemon/test/machine-credential.test.ts` | this change |

## State, readers and writers

- `machine.devicePublicKey` (new, nullable): written by bind (only while null) and cleared by revoke, delete, and re-enrollment; read by the token route and the bearer check.
- `machine.tokenHash` keeps its meaning as the stable credential generation: written by enrollment and cleared by revoke; the claim-scope, relay and computer-screen checks that compare it keep working because it no longer changes under a live Runner.
- Access token: `cmt1.<machineId>.<expiryMs>.<mac>`, mac = HMAC over machine id, expiry, public key and `tokenHash` with a key derived from the server secret box; nothing is stored. Challenge: `<expiryMs>.<mac>` over machine id, 60 seconds.

## Out of scope

- A device attestation or hardware-backed key store; a user-visible list of keys.
- Rotating the key pair on a schedule (the key never leaves the computer; deleting the Runner replaces it).
