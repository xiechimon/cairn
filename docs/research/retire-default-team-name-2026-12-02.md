# Retire Default Single-User Team Name Research (2026-12-02)

Tag convention: `` `实测` `` (directly verified in repository files or primary product docs in this session), `` `推断` `` (derived from `` `实测` `` facts), `` `猜测` `` (unverified).

> Goal: Stop synthesizing `"Owner's team"` / `` `${displayName}'s team` `` in Cairn's single-owner server seed, clean up legacy stored rows on startup, and remove team-name prompts from Runner pairing UIs without breaking existing DB schemas or multi-surface team APIs.

---

## 1. Current State Audit in Cairn (`` `实测` ``)

1. **Legacy user-name migration stopped halfway at the team row**:
   - `docs/design/owner-default-name.md` migrated `user.displayName === 'Owner'` on startup to `defaultOwnerName()` (`os.userInfo().username`), leaving `team.name` untouched in `apps/server/src/db/seed.ts`.
   - On fresh installs, `apps/server/src/db/seed.ts` still executes `` const teamName = `${displayName}'s team`; ``, while existing databases upgraded from the earlier `'Owner'` seed continue returning `team.name = "Owner's team"` from `GET /api/teams` and `GET /api/bootstrap`.
2. **Schema & runtime consumers of `team.name`**:
   - `apps/server/src/db/schema/core.ts` defines `team.name` as `text('name').notNull()`, and `packages/shared/src/records/team.ts` exposes `name: z.string()` on `teamRecordSchema`.
   - Across `apps/server/src`, `apps/daemon/src`, and `packages/shared/src`, the only non-seed reader of `team.name` is `apps/server/src/services/self-improve-signals.ts`, which appends every `team.name` row to `extraRedactTerms` passed into `sanitizeSignalText()` (`term.length >= 3` replacement with `<REDACTED>`). Storing a product word like `'Cairn'` in `team.name` without filtering it out of `teamTerms` would accidentally scrub `"Cairn"` from failure summaries.
   - Zero routes in `apps/server/src` allow creating, switching, or renaming `team.name` (`team` updates only touch `defaultMachineId` and `providerOrder`).
3. **User-facing leakage in Runner pairing surfaces**:
   - `apps/web/src/resources/machines-page.tsx` reads `teamsQ.data?.[0]?.name` (or fixture `TEAM_NAME = "Xmon Dai's team"` in `apps/web/src/fixtures/core.ts`) and threads `teamName` through `CreateMachineDialog` (`apps/web/src/resources/create-machine-dialog.tsx`) and `TailnetRunnerWizard` (`apps/web/src/resources/tailnet-runner-wizard.tsx`).
   - Three pairing surfaces still speak as if the single owner were joining a multi-person workspace team (see `create-machine-dialog.tsx`, `tailnet-runner-wizard.tsx`, and `machine-authorize-page.tsx`), while sibling keys in `apps/web/src/i18n/en.ts` already use host-connection copy (`Connect existing Cairn host` / `connect as a Runner automatically after sign-in`).

---

## 2. Prior-Art Comparison Table

| Source | How single-user host & runner pairing works | Trade-offs / Risks | Verdict for Cairn |
|---|---|---|---|
| **1. OpenBot** (`nightly-labs/openbot`, `` `实测` `` in `docs/research/openbot-feature-audit-2026-12-02.md` rows 23–24, 32 and repo `docs/self-hosted-server.md`) | Distinguishes personal host/Joined servers from multi-user shared servers. Personal server claims (`POST /v2/server-claims` -> `redeem`) and host pairing link a computer directly to the owner's Cairn/OpenBot account without inventing a `"Owner's team"` string in enrollment prompts. | Retains multi-tenant role structures strictly for shared workspaces rather than leaking fake team names into single-user node enrollment. | **Adopt naming boundary**: stop generating `"<owner>'s team"` and drop team-name wording from Runner pairing prompts while keeping internal `team.id` FKs intact. |
| **2. Amp** (`ampcode.com/manual`, `` `实测` ``) | Uses Workspace names and `--share` labels exclusively when collaborating across workspace members; personal local runners bind cleanly without fabricating a synthetic `"Owner's workspace/team"` banner during pairing. | Workspace API metadata remains stable behind the scenes while CLI/UI copy reflects direct runner/host registration. | **Supports Option A**: keep `TeamRecord` wire shape compatible, clean visible pairing copy and seed values. |
| **3. t3code** (`docs/design/references/settings/t3code-environments.jpg`, `` `实测` ``) | Renders Environments (`+ Add environment`) cleanly as connected hosts under `Settings / Environments`, with zero team-membership ceremony around connecting a computer. | Minimalist labeling gives users no confusion about personal vs team spaces. | **Visual & copy alignment**: Runner dialog steps read as connecting/registering a Runner to this Cairn host. |
| **4. Cairn full DB/API schema removal** (`` `推断` ``) | Drop `team.name` column and remove `name` from `teamRecordSchema` and `/api/teams`. | High blast radius (`packages/shared` snapshots, existing desktop/client builds expecting `TeamRecord.name`, Drizzle migration). Unnecessary for single-owner cleanup (`owner decision: Option A`). | **Reject now**: keep schema/wire compatible with neutral internal constant `DEFAULT_TEAM_NAME = 'Cairn'`. |
| **5. Cairn Status Quo** (`` `实测` ``) | Continues seeding `` `${displayName}'s team` `` and leaving `"Owner's team"` in upgraded DBs while Interpolating it into `"Join team {team}"`. | Confusing outdated `"Owner's team"` / `"Xmon Dai's team"` strings keep appearing to users. | **Reject**. |

---

## 3. Recommended Pattern & Touched Areas (`` `实测` `` & `` `推断` ``)

1. **Server seed & redaction guard (`apps/server/src/db/seed.ts`, `apps/server/src/services/self-improve-signals.ts`)**:
   - Export `DEFAULT_TEAM_NAME = 'Cairn'` from `apps/server/src/db/seed.ts`.
   - Seed new databases with `DEFAULT_TEAM_NAME` instead of `` `${displayName}'s team` ``.
   - On startup (`seed(db)`), migrate legacy single-user default team names (`"Owner's team"` or legacy auto-generated `"'s team"` rows) to `DEFAULT_TEAM_NAME`, while preserving any custom non-default team names (for example synthetic names like `'Private Team'` in tests).
   - Exclude `DEFAULT_TEAM_NAME` from `teamTerms` in `collectFailureClusters()` (`apps/server/src/services/self-improve-signals.ts`) so the product name `'Cairn'` is never scrubbed as `<REDACTED>`, while custom team names remain redacted.
2. **Runner pairing UI, fixtures & i18n (`apps/web/src/resources/machines-page.tsx`, `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/resources/tailnet-runner-wizard.tsx`, `apps/web/src/routes/machine-authorize-page.tsx`, `apps/web/src/i18n/en.ts`, `apps/web/src/fixtures/core.ts`, `apps/web/src/fixtures/fixtures.ts`)**:
   - Remove the `teamName` prop from `CreateMachineDialog` and `TailnetRunnerWizard` and remove unused `TEAM_NAME` (`"Xmon Dai's team"`) from `apps/web/src/fixtures/core.ts` and `apps/web/src/fixtures/fixtures.ts`.
   - Replace the five team-joining strings in pairing copy and `apps/web/src/i18n/en.ts` with direct Cairn-host / Runner-registration wording aligned with existing copy in `apps/web/src/routes/machine-authorize-page.tsx` and `apps/web/src/i18n/en.ts`.
   - Wait-free scope note (confirmed Option A):
   - Keep `team` table IDs/FKs, `TeamRecord.name` API shape, and `CONTEXT.md` team-scoped vocabulary (`team secrets`, `team entries`, `team notes`, `team API keys`) unchanged in this slice.
