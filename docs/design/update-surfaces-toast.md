# Update surfaces toast plan

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Show a pending server-served web build as a small sidebar refresh button using the existing draft-preserving refresh path; remove the bottom update bar; move remote-host update states to toast while preserving retry actions | Desktop app updater behavior, remote updater protocol, automatic page reload policy | `apps/web/src/board/web-deploy-refresh-button.tsx`, `apps/web/src/board/remote-update-toast.tsx`, `apps/web/src/board/sidebar.tsx`, `apps/web/src/pages/shell.tsx`, `apps/web/src/routes/board-page.tsx`, `apps/web/e2e/desktop-update.spec.ts`, `apps/web/test/reload-on-new-deploy.test.ts`, `apps/web/test/remote-version.test.ts` | `apps/web/test/reload-on-new-deploy.test.ts`, `apps/web/e2e/desktop-update.spec.ts` |

## Owner decision

The owner found the quiet bottom bar too prominent and asked for a small button like Amp, with Cmd+R also refreshing; after the prototype he chose option 2 without any bottom bar and with remote host updates moved to a toast. Ctrl/Cmd+R keeps the native browser and Electron reload (drafts flush on `pagehide`); the refresh button's tooltip shows the shortcut.

## User scenario

A user is typing in the Coordinator composer when a server deploy finishes. Before, a full-width bottom bar consumed the shell for a low-urgency refresh and remote update progress shared the same surface. After, the page refresh waits as a small sidebar button, while remote update progress or failure appears as a toast without moving the composer or phone tabs.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| New server web build while the sidebar is docked, collapsed, or in the phone drawer | No bottom bar; a compact refresh button remains reachable and uses the deploy refresh callback | `apps/web/test/reload-on-new-deploy.test.ts`, live-stack probe | this change |
| Remote update moves from failure to download/restart | One toast at a time; progress has no stale failure retry action; failure keeps retry; no layout height is reserved | `apps/web/e2e/desktop-update.spec.ts` | this change |
| User closes a remote failure toast, a new attempt starts, and the same failure recurs | The failure toast with its retry action comes back; only repeats of the state that was closed stay hidden | `apps/web/e2e/desktop-update.spec.ts` | this change |
| A toast with a fixed or collapsed id is shown again while its closed copy is still animating out | A new toast with a working action appears; the closing copy cannot take it down, because every showing after a close gets a fresh id | `apps/web/test/query-client-mutation-errors.test.ts`, `apps/web/e2e/desktop-update.spec.ts` | this change |
