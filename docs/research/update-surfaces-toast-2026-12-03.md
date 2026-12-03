# Update surfaces: page refresh entry and remote-update toast

Date: 2026-12-03
Question: how should Cairn show (a) a newer server-served web build and (b) remote-host update lifecycle states without a full-width bottom bar?

## Comparison

| Source | What it does | Trade-offs | Evidence |
|---|---|---|---|
| Amp macOS | The app checks for updates hourly and downloads in the background; when ready, the app menu shows **Update Ready: Relaunch**. `Cmd+R` reloads the Portal on screen and `Shift+Cmd+R` reloads the window. | Keeps app update, page reload, and window reload as separate actions; the update entry is persistent but small. | Observed, official docs: https://ampcode.com/docs/apps/mac |
| Amp Linux | The package is updated through the system package manager; the open app keeps running the old version and the sidebar shows **Relaunch to Update**. `Ctrl+R` reloads the portal tab and `Ctrl+Shift+R` reloads the window. | A small sidebar entry fits an update that can wait; the operating system/package manager owns the install. | Observed, official docs: https://ampcode.com/docs/apps/linux |
| Amp running app | Not operated in this lane. | blocked: no logged-in Amp desktop client is available on this host, so no visual or motion claim is taken from the app itself. | blocked |
| Cairn current | `RemoteUpdateBar` shares one bottom bar between the low-urgency web deploy prompt (`A newer version of this page is ready / Refresh page`) and remote-host updating/failure states. | The full-width bar gives a low-cost refresh the visual weight of a system warning, and two different meanings compete for one surface. | Observed, `apps/web/src/board/remote-update-bar.tsx` before this change |
| Sonner toast | Toasts support `id`, `duration`, `action`, `onDismiss`, and `onAutoClose`; action clicks close by default and run the callback. | Supports one updating toast whose content can change, plus a persistent error toast with retry. A toast is smaller than a bottom bar but can still preserve a required action. | Observed, official docs: https://sonner.emilkowal.ski/toast |

## Pattern that fits Cairn

- Web deploy pending is a low-urgency persistent affordance, not a notification event. It belongs in the sidebar footer as a small refresh button, matching Amp's small relaunch/update entry pattern. `Cmd/Ctrl+R` remains the keyboard path.
- Remote-host update lifecycle is event/state feedback, not a persistent layout region. It should not consume height or shift phone tabs/composer. A toast is the right product-level shape because the user asked to remove the bottom bar.
- Quiet progress states can auto-close after they have been seen. Error states need an action; they should stay until dismissed or resolved so retry is not lost.
- Remote update, desktop app update, and web page refresh remain three separate meanings. They must not share one icon or one action.

## Recommendation

1. Add a small refresh button to the sidebar footer when `newDeployPrompt` has a pending entry; clicking it calls the existing draft-preserving `newDeployPrompt.refresh()` path.
2. Remove `RemoteUpdateBar` from page layouts and remove the layout height variable it controlled.
3. Mount a remote-update toast controller in the main app shell. Use one stable toast id so progress updates the same toast rather than stacking; suppress repeats after close/auto-close for the same state key, but show again when the phase/reason changes.
4. Keep error actions (`重试` / `重新检查`) in the toast and keep error duration persistent.
5. Update the desktop preload fallback for older web builds from an injected bottom strip to an injected floating toast-like card, while retaining compatibility with the existing `cairnRemoteBar` mounted marker so old and new desktop/web combinations do not double-render.

Touches: `apps/web/src/board/sidebar.tsx`, new sidebar deploy button module, `apps/web/src/board/remote-update-toast.tsx`, `apps/web/src/pages/shell.tsx`, `apps/web/src/routes/board-page.tsx`, `apps/web/src/board/phone-tabs.tsx`, `apps/web/src/styles/shadcn.css`, `apps/desktop/src/preload.ts`, web unit/e2e tests.
