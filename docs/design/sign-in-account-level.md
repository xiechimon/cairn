# Account-level sign-in with the server password — plan, 2026-11-30

The desktop half of this work (change the server address from the unreachable screen, keep the Runner row) is planned in [desktop-server-moved.md](desktop-server-moved.md).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Server sign-in password: `cairn password` (server and Runner CLI) sets a random one; `GET`/`PUT /api/remote/sign-in-password` reads its state and sets it for the owner (never a paired device), signing out other password sessions; `POST /api/auth/password` signs a browser in with it, rate-limited per peer; the sign-in config reports `passwordSet`; the sign-in screen shows the account sign-in (Clerk when configured, otherwise the password) and never a pairing code or an access-token field; Settings → Remote access gets a "Sign-in password" row | Clerk and Cloudflare Access verification, the QR/link pairing grant, bearer tokens for CLI, Runner and API clients | `packages/shared/src/node/owner-password.ts`, `apps/server/src/services/owner-password.ts`, `apps/server/src/routes-core.ts`, `apps/server/src/lib/token-auth.ts`, `apps/server/src/server-command.ts`, `apps/daemon/src/cli.ts`, `apps/web/src/overlay/token-gate.tsx`, `apps/web/src/api/auth.ts`, `apps/web/src/routes/remote-access-page.tsx` | `apps/server/test/owner-password.test.ts`, `apps/web/test/auth-gate-close.test.ts` |
| 2 | Remove pair-by-approval (`/api/remote/pair/request`, `/claim`, `/api/remote/pairing-requests*`, the `pairing_request` table and the browser mark cookie, migration 0294), the approval banner and section, and the access-token sign-in (`POST /api/auth/session`, the gate's token form and its copy), with their tests and docs | The `#pair=` link grant and paired-device tokens, IM sender pairing and its banner | `apps/server/src/routes-remote.ts`, `apps/server/src/services/pairing-requests.ts`, `apps/server/src/services/browser-session.ts`, `apps/server/src/lib/request-origin.ts`, `apps/server/drizzle/0294_drop_pairing_request.sql`, `apps/web/src/overlay/im-pairing-request-banner.tsx`, `scripts/doc-retired-terms/pair-by-approval.json` | `apps/server/test/owner-password.test.ts` |
| 3 | A browser or device that reaches the server through Tailscale, and a browser on the server computer, is the owner with no password: the private tailnet socket and `tailscale serve` identity (checked with `tailscale whois`) sign in; direct loopback signs in unless `CAIRN_REQUIRE_TOKEN` is set | Funnel, tagged and shared devices, any tailnet-side access policy, the `/proc` same-uid loopback check | `apps/server/src/lib/ambient-owner.ts`, `apps/server/src/lib/token-auth.ts`, `apps/server/src/services/tailscale-serve.ts`, `apps/server/src/routes-core.ts`, `SECURITY.md` | `apps/server/test/ambient-owner.test.ts`, `apps/server/test/tailnet-owner.test.ts` |

## User scenario

Someone who installed Cairn today runs the server on another computer (or the Mac app hosts it) and opens it on a new laptop or a phone. They see "Sign in to Cairn" with one password field. The password is the one set once for this server: under Settings → Remote access → Sign-in password in the owner's signed-in Cairn, or with `cairn password` on the server host. If the owner configured Clerk, the same screen is the Clerk account sign-in, with "Sign in with password" when a password is also set. Nothing asks another device to approve a code, and no secret token from a file is pasted into a browser. The password is stored on the server as a scrypt hash in `<CAIRN_HOME>/owner-password.json` (mode 0600); no account outside the server is involved, and nothing is paid.

Why: the owner moved his server and got stuck: the new server's sign-in asked for approval from a signed-in device that did not exist, and the escape needed a secret token ordinary users never see. His words: "this should be at the account level; the server should handle its own security" and "this approval design is completely unnecessary".

| Situation | What they see | What the system does | Wait and cost |
|---|---|---|---|
| New laptop or phone, password set | "Sign in to Cairn", password field | Verifies the scrypt hash, issues a browser session | One request |
| Wrong password | "Wrong password. Try again." | 401, counts a failure for this peer | None |
| Many wrong passwords | "Too many attempts. Try again later." | 429 after 10 failures in 10 minutes per peer or 100 overall | Up to 10 minutes |
| Server has no password yet | Where to set it: Settings → Remote access, or `cairn password` on the server | Password route answers 409 | One-time setup |
| Clerk configured | Clerk sign-in, with "Sign in with password" when a password is also set | Existing Clerk exchange | Unchanged |
| Phone with a pairing QR code | The app opens | Existing one-time link grant | Unchanged |
| Server with auth off | No sign-in screen, no "Sign-in password" row | Unchanged | None |
| Phone or laptop on the owner's tailnet opens the Serve address | The app opens at once, no password or code | Verifies the Tailscale identity, treats the device as the owner | One request |
| Browser on the server computer | The app opens at once | Direct loopback request with a loopback host is the owner | None |
| Tagged or shared tailnet device, or Funnel | "Sign in to Cairn" with the password field | No identity accepted | None |

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Sign-in screen on a server with no Clerk | The password form; no pairing code, no token field | `apps/web/test/auth-gate-close.test.ts`, `apps/web/e2e/token-gate.spec.ts` | this change |
| Correct password | Session cookie; the app opens | `apps/server/test/owner-password.test.ts` | this change |
| Wrong password, then the 11th attempt | 401 each time, then 429; another peer still signs in | `apps/server/test/owner-password.test.ts` | this change |
| No password set | 409 `password-not-set`; the gate says where to set one | `apps/server/test/owner-password.test.ts`, `apps/web/e2e/token-gate.spec.ts` | this change |
| Signed-out caller sets the password | 401; the password is unchanged | `apps/server/test/owner-password.test.ts` | this change |
| Owner sets the password; a paired device tries | Owner: 204 and the state reads `set`; device: 403 and no "Sign-in password" row | `apps/server/test/owner-password.test.ts` | this change |
| Password changed while another browser holds a password session | That browser is signed out; the one that changed it stays signed in | `apps/server/test/owner-password.test.ts` | this change |
| Password session on a server the Mac app hosts | Writes succeed without the owner channel | `apps/server/test/owner-password.test.ts` | this change |
| Tailnet device through Serve, no cookie | 200 and the app, no gate | `tailscale whois` confirms the login for the forwarded address | `apps/server/test/ambient-owner.test.ts` | this change |
| Identity header with no matching whois, no forwarded address, or Funnel | 401, password gate | Refused | `apps/server/test/ambient-owner.test.ts` | this change |
| Tailnet write from another site | 403 | Same-origin proof required | `apps/server/test/tailnet-owner.test.ts` | this change |
| Relayed or rebinding-host request on loopback, or container mode | 401, password gate | Not the owner | `apps/server/test/ambient-owner.test.ts` | this change |
| Approval routes and token sign-in after removal | 401 or 404, never a session cookie | `apps/server/test/owner-password.test.ts` | this change |
