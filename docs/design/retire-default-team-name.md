# Retire default single-user team name — plan, 2026-12-02

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Seed fresh databases with neutral `DEFAULT_TEAM_NAME` (`Cairn`) instead of `<displayName>'s team`, clean legacy `"Owner's team"` and legacy `'s team` default rows on startup, preserve custom non-default team names, and exclude `DEFAULT_TEAM_NAME` from failure-cluster redaction so `'Cairn'` is not scrubbed. | Dropping `team.name` from SQLite/Drizzle schema, altering `TeamRecord` wire shape, or modifying `team.id` FKs. | `apps/server/src/db/seed.ts`, `apps/server/src/services/self-improve-signals.ts` | `apps/server/test/retire-default-team-name.test.ts` |
| 2 | Remove `teamName` plumbing and `"Xmon Dai's team"` fixture constant; replace team-joining copy across Runner pairing dialogs, Tailnet wizard, and browser authorization page with neutral host/Runner registration wording and matching `en.ts` dictionary keys. | Renaming general `team`-scoped vocabulary (`CONTEXT.md` secrets, global memory, routing labels). | `apps/web/src/resources/machines-page.tsx`, `apps/web/src/resources/create-machine-dialog.tsx`, `apps/web/src/resources/tailnet-runner-wizard.tsx`, `apps/web/src/routes/machine-authorize-page.tsx`, `apps/web/src/i18n/en.ts`, `apps/web/src/fixtures/core.ts`, `apps/web/src/fixtures/fixtures.ts` | `apps/web/test/retire-default-team-name-copy.test.ts` |

## User scenario

A user running Cairn for personal single-owner workflows installs or restarts the Cairn server (with `tw-dev` as the upgraded legacy instance) and opens Settings -> Runners -> Add Runner (desktop or CLI manual tab, Tailnet SSH bootstrap wizard, or `/app/machines/authorize?enroll=...` from a MacBook). Previously, `GET /api/teams` returned `"Owner's team"` (or `"<user>'s team"`) and every pairing dialog asked them to join `"Owner's team"` / `"Xmon Dai's team"` or `"join your team"`. After this change, `seed(db)` upgrades legacy default team names to the neutral `Cairn` value (without touching custom names or breaking `self-improve-signals` text), and every Runner pairing flow speaks strictly in terms of connecting and registering a Runner with this Cairn host.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Fresh DB initialized with `DEFAULT_TEAM_NAME` (`Cairn`) regardless of OS username or `'Owner'` fallback | `/api/teams` and `/api/bootstrap` return `name: 'Cairn'`, never `"Owner's team"` or `"<user>'s team"` | `apps/server/test/retire-default-team-name.test.ts` | this change |
| Legacy upgraded DB starting up with `"Owner's team"` or legacy `"<user>'s team"` row | Startup `seed(db)` rewrites legacy default team name to `'Cairn'` and is idempotent on restart | `apps/server/test/retire-default-team-name.test.ts` | this change |
| Synthetic or custom non-default `team.name` (e.g. `'Private Team'`) on restart and in `collectFailureClusters()` | Custom team name survives `seed(db)` unchanged and continues to be redacted in signals, while `DEFAULT_TEAM_NAME` `'Cairn'` is never scrubbed as `<REDACTED>` | `apps/server/test/retire-default-team-name.test.ts` | this change |
| Runner pairing UI (`CreateMachineDialog` desktop + CLI tabs, `TailnetRunnerWizard` peer progress + enrollment error, `MachineAuthorizePage` pending state) and `TEAM_NAME` cleanup | Renders neutral host/Runner connection copy in zh and en without `"Owner's team"`, `"Xmon Dai's team"`, team-joining prompts, or unused `en.ts` keys | `apps/web/test/retire-default-team-name-copy.test.ts` | this change |
| Browser E2E checks for add-machine dialog, Tailnet bootstrap wizard, and authorize page | Existing manual, Tailnet, and authorize user flows pass end-to-end with updated neutral Runner registration copy | `apps/web/e2e/machine-add-dialog.spec.ts` | this change |
| Existing DB migration table seed test and shared team record fixture referencing legacy sample names | Uses neutral `'Cairn'` team record sample without breaking wire schema validation | `apps/server/test/retire-default-team-name.test.ts` | this change |

## UI brief

Surface: settings (Runners dialog & `/app/machines/authorize`). Goal: retire single-user `"Owner's team"` / team-joining wording from Runner connection UI without altering layout, controls, or interaction structure. Reference: `docs/design/references/settings/t3code-environments.jpg` (quiet host/environment connection copy without multi-tenant team ceremony). Rules checked (`node scripts/design-rules-for.mjs`): `P1`, `P3`, `P4`, `P7`, `C1`, `C5`, `T5` (`CONTEXT.md` + `apps/web/test/unslop-signs.test.ts`), `i18n-coverage.test.ts`. No new surface, control, or motion is added (`P2` exempt: copy and prop cleanup on existing dialogs/route).

| Component | Affected states and acceptance |
|---|---|
| `CreateMachineDialog` (`apps/web/src/resources/create-machine-dialog.tsx`) | Live 1440px and 390px, light and dark: desktop tab connect hint and CLI approval-code hint read cleanly with neutral host/Runner registration copy; identical layout and focus/dismiss behavior. |
| `TailnetRunnerWizard` (`apps/web/src/resources/tailnet-runner-wizard.tsx`) | Stubbed discovery/enrolling/enrollment-error states: intro text, step-2 title, and enrollment failure title use Runner registration wording with zero team-joining prompts. |
| `MachineAuthorizePage` (`apps/web/src/routes/machine-authorize-page.tsx`) | Live/mocked pending enroll state (`/app/machines/authorize?enroll=...`) at 1440px and 390px light/dark: pending description asks to connect to this Cairn host; idle/confirm/error/authorized states unchanged. |
