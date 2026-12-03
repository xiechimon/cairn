# DialogShell surface elevation and PairingDialog polish — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Upgrade standard floating card `DialogShell` panels (`DIALOG_PANEL_CLS`) to `bg-popover`, `shadow-(--e3)`, `ring-0`, and 4px-grid breathing padding (`px-6`, `pt-6`, `top-5 right-5`, `pt-5 pb-6`/`pb-2`, `pt-3 pb-6`), while keeping `DIALOG_FACE` (`bare` / `viewportRoot`) on `bg-dialog-surface` | `--dialog-surface` token in `shadcn.css`, full-page `RouteDialog` / `search-panel` surfaces, `AlertDialogShell` structural overrides | `apps/web/src/components/ui/dialog-shell.tsx` | `apps/web/test/dialog-shell-surface.test.ts` |
| 2 | Polish `PairingDialog`: move validity copy to footer `hint`, wrap `QrCode` in a quiet `--qr-light` tray, replace `break-all` target text with a single-line `truncate` + `title` pill, and promote `Copy link` to solid primary button | `SignInPasswordDialog`, WebRTC transport, pairing token APIs | `apps/web/src/routes/remote-access-page.tsx`, `apps/web/src/i18n/en.ts` | `apps/web/test/dialog-shell-surface.test.ts` |

## User scenario

When a user opens any floating modal dialog (such as Pair a new device on Remote access), the card lifts above the canvas and backdrop on the brighter `popover` paper surface with a single `--e3` elevation ring and shadow, generous 24px side breathing room, a quiet framed QR code, a non-splitting single-line target pill with full origin hover title, a bottom-left validity hint, and a solid primary Copy link action on the bottom right.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Standard floating dialog vs `bare` full-size route dialog | Standard `DialogShell` renders `bg-popover`, `shadow-(--e3)`, `ring-0` (cancelling `DialogContent`'s `ring-1`), and 24px horizontal padding; `bare` mode keeps `DIALOG_FACE` (`bg-dialog-surface`) | `apps/web/test/dialog-shell-surface.test.ts` | this change |
| Long `workers.dev` or `wss://` pairing target origin | Target origin renders in a single-line `truncate` pill with full `displayTarget` in `title` and never breaks mid-domain with `break-all` | `apps/web/test/dialog-shell-surface.test.ts` | this change |
| Footer hint + solid primary button alignment and i18n | Validity copy sits in bottom-left `hint` (`5 分钟内有效，只能用一次。` / `Valid for 5 minutes, works once.`) beside solid default-variant Copy link button, without increasing `ui-debt-gate` helperText count | `apps/web/test/dialog-shell-surface.test.ts` | this change |
| Viewport height capping, scroll gutter, and WebRTC pairing flow | Dialog body scrolls while footer stays pinned; WebRTC zero-LAN pairing dialog contains signal origin | `apps/web/e2e/dialog-viewport.spec.ts` | later: ci-e2e-visual-baseline |
