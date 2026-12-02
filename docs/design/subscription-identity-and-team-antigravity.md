# Multi-runner Antigravity sharing, account identity & remote sign-in — plan, 2026-12-02

Research: `docs/research/subscription-identity-and-team-antigravity-2026-12-02.md`

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Allow any online authenticated Runner in the team to execute, verify, and supply models for an active host-login Antigravity subscription instead of pinning a single `runnerId`; replace `"Signed in on X, not on Y"` wording with `"Only available on X"` / `"Available on N runners"` | Exporting/distributing Google OAuth tokens across machines, DB schema changes, `accountName` extraction, or remote `agy acp --login` WS protocol | `apps/server/src/services/antigravity-subscriptions.ts`, `apps/web/src/resources/subscription-detail.tsx`, `apps/web/src/i18n/en.ts`, `docs/design/antigravity-subscription-source.md` | `apps/server/test/antigravity-subscriptions.test.ts` |
| 2 | Persist nullable non-sensitive `accountName` on `antigravity_subscription`, `claude_subscription`, `devin_subscription`, and `provider`, extract it safely from `/api/oauth/profile`, JWT claims, and host capability reports (when supplied without secrets) without failing primary flows or sending secrets, and display it alongside labels in list, detail, and warning banners | Modifying local CLI files outside Cairn, scraping encrypted CLI stores for email, auto-overwriting user-chosen `label`, or transferring Antigravity OAuth tokens | `packages/shared/src/account-name.ts`, `apps/server/src/db/schema.ts`, `packages/shared/src/antigravity-subscription.ts`, `apps/server/src/services/antigravity-subscriptions.ts`, `apps/server/src/services/claude-subscriptions.ts`, `apps/server/src/services/codex-device-login.ts`, `apps/web/src/resources/subscription-detail.tsx` | `apps/server/test/claude-subscriptions.test.ts` |
| 3 | Add in-UI remote `agy acp --login` flow over machine WS + owner HTTPS routes with strict Google OAuth URL / code validation, single active session and orphan cleanup per runner, and `"Sign in on {machine}"` dialog in Settings | Running headless shell terminals in the browser, caching Google refresh tokens server-side, or bypassing 2FA | `packages/shared/src/antigravity-login-url.ts`, `packages/shared/src/protocol/machine-wire.ts`, `apps/daemon/src/backend/antigravity-remote-login.ts`, `apps/server/src/services/machine-antigravity-login.ts`, `apps/web/src/resources/antigravity-subscriptions.tsx` | `packages/shared/test/antigravity-login-url.test.ts` |

## User scenario

When a person connects both a MacBook and a headless Linux VPS Runner to Cairn with multiple AI vendor accounts, they open **Settings -> Providers -> Antigravity** (or Claude / Devin / Codex):

- Previously, host-login Antigravity only ran on one pinned Runner (`"Signed in on Mac, not on VPS"`), accounts only showed generic names (`Claude 订阅`), and signing `agy` into a headless VPS required SSHing in manually.
- Now, every online Runner with a native `agy` login shares the team's active Antigravity subscription automatically (`"Only available on Mac"` -> `"Available on 2 runners"` once signed in on both), each subscription displays the signed-in email/username cleanly alongside its label, and clicking `"Sign in on VPS"` opens an in-app authorization-code flow powered by official `agy acp --login` without leaving Cairn.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Host-login Antigravity subscription in a multi-runner team where multiple Runners are signed in (`authenticated: true`) or the formerly associated Runner is offline while another signed-in Runner is online | Both signed-in Runners can claim/run steps (`runnerLogin: 'ok'`, `"Available on N runners"`); unsigned Runners are rejected (`antigravitySubscriptionAllowsRunner === false`) | `apps/server/test/antigravity-subscriptions.test.ts` | later: landed-in-slice-1 |
| Multi-runner Antigravity status with 1 signed-in + N signed-out Runners vs >=2 signed-in Runners vs bound offline Runner | Detail renders `"Only available on X"` when 1 machine has `agy` login, `"Available on N runners"` when N>=2 have `agy` login, and never `"Signed in on X, not on Y"` | `apps/web/test/subscription-relogin.test.ts` | later: landed-in-slice-1 |
| Bound/selected Antigravity Runner loses login (`missing_local_login`) or cannot verify (`unavailable`) while another Runner is signed in | Warning still surfaces accurately alongside `"Only available on <signedIn>"` and `verify` checks the fallback signed-in Runner when available | `apps/web/test/antigravity-verification.test.ts` | later: landed-in-slice-1 |
| Anthropic `/api/oauth/profile`, Codex/Devin JWT claims, or Antigravity Runner capability reports non-sensitive email; profile error/opaque token falls back cleanly | `accountName` persists as sanitized text (`<=200` chars, zero secret substrings) and renders once beside `label`; errors degrade silently to `null` | `apps/server/test/claude-subscriptions.test.ts` | this change |
| Remote `agy acp --login` receives malformed URL/redirect or pasted code with control chars, times out after 5m, or Runner disconnects mid-login | Server rejects invalid URLs/codes with 400, terminates child process cleanly on cancel/disconnect/timeout, and refreshes presence immediately on exit 0 | `apps/server/test/machine-antigravity-login.test.ts` | later: slice-3-remote-agy-login |
