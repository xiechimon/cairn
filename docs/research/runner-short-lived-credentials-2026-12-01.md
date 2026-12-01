# Prior Art: Short-Lived, Device-Bound Runner Credentials (2026-12-01)

Question: how do device-bound agents keep a leaked credential from staying useful, without asking the user to rotate anything by hand? Labels: Measured = read from the primary source this session, Inferred = derived from Measured and checkable, Guess = the rest.

## Sources

| Source | What it does | Label | Link |
|---|---|---|---|
| GitHub Actions self-hosted runner (auth design doc) | At configuration an RSA key pair is created and the private key stays in a file on disk (DPAPI on Windows, file permissions elsewhere). Registration uses a time-limited registration token and sends only the public key. At startup the listener "asks the Token Service for an OAuth token which is signed with the RSA private key"; the returned OAuth token is what the long poll uses. The page does not state the OAuth token lifetime or its renewal. Job tokens live until the job ends. | Measured | https://github.com/actions/runner/blob/main/docs/design/auth.md |
| Tailscale machine and node keys | The machine key identifies the physical device to the coordination server, is generated on install and cannot be rotated. The node key is regenerated on each authentication and only its public half is sent to the coordination server. Removing a device in the admin console immediately revokes its node key. The page does not describe expiry mechanics. | Measured | https://tailscale.com/kb/1010/machine-and-node-key-concepts |
| RFC 7523 (JWT as client authentication) | Client proves identity with a signed assertion carrying `iss`, `sub`, `aud`, `exp`; the server rejects expired ones and may reject ones with an unreasonably far `exp`. `jti` replay tracking is optional ("MAY"). | Measured | https://datatracker.ietf.org/doc/html/rfc7523 |
| RFC 9449 (DPoP) | "The primary aim of DPoP is to prevent unauthorized or illegitimate parties from using leaked or stolen access tokens" by proving possession of a key. Server-provided nonces "yield the same result even in the face of arbitrarily large clock skews" and reduce replay; proofs are accepted only for seconds or minutes after creation. | Measured (first 100000 of 115509 characters read) | https://datatracker.ietf.org/doc/html/rfc9449 |
| Cairn today | `hostKey` is `sha256("cairn-host-v2\n" + hardware id)` (`packages/shared/src/node/host-identity.ts`): a stable fingerprint, not a secret, and `null` on Windows. `device.json` holds only `{ deviceId }`. The Runner bearer token is a static 64-hex string in `machine.json`, rotated on a 7-day timer by the mechanism this change deletes. | Measured | `packages/shared/src/node/host-identity.ts`, `apps/daemon/src/state.ts` |

## Findings that change the design

1. Measured: the per-device key named in the owner's brief does not exist as a secret. `hostKey` can be recomputed by anyone who knows a machine's hardware id, so "proves possession of hostKey" would prove nothing. The proof key must be new: an asymmetric key pair created on the Runner, private half never sent anywhere.
2. Inferred from GitHub and Tailscale: the established pattern is exactly that: key pair on the device, public half registered once, the private half signs a challenge, the server answers with a short-lived credential. Tailscale also shows the same split of a long-lived device identity from a renewable access credential.
3. Inferred from RFC 9449: a server-issued nonce is the smallest way to survive clock skew and bounded replay; a client-timestamp proof needs a skew allowance. The challenge is therefore server-generated.
4. Inferred: GitHub's removal story (delete the runner, re-register) matches Cairn's single "delete Runner" action for a lost computer; nothing in these sources offers user-driven token rotation as a separate action.
5. Guess: a 10 minute access token is short enough that a token pasted into a log is dead before anyone reads it, and long enough that renewal traffic is negligible (one challenge and one token request per Runner per roughly 6 minutes). No source gives Cairn's number; it is a constant in one file and cheap to change.

## Recommendation (feeds `docs/design/runner-short-lived-credentials.md`)

Ed25519 key pair per Runner, registered once through the existing enrollment token (bind). A stateless challenge and a stateless HMAC access token on the server keep restarts harmless. Delete the manual and scheduled rotation mechanism.
