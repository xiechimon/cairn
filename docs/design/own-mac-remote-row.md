# An enrolled remote Mac shows its own-computer state on the Machines page — plan, 2026-12-01

Owner decision 2026-11-25, product-decisions record: all devices have equal rights; there are no owner or paired tiers. The server side already serves own-computer tools from any machine the owner enrolled (`docs/design/own-mac-enrolled-machines.md`); this plan closes the same class on the Machines page.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A machine row of any kind that advertises own-computer control or the own-computer shell shows its permission state (missing Accessibility, missing Screen Recording, ready) in the row meta line; the permission buttons act only on the row that is the viewer's own host | Phone pairing (USB and adb hardware of the server host, stays local-only); the server-host filesystem and the local-host identity rules in `machines.ts`; the browser candidate ranking | `apps/web/src/resources/own-computer-panel.tsx` | `apps/web/test/own-computer-panel.test.ts` |

## User scenario

Someone who installed Cairn on a home server and signed their laptop in as a runner opens Machines and sees the laptop row. Before, a laptop that lacked the macOS Accessibility permission looked fine, while the Coordinator quietly refused to operate its apps. Now the row says which permission is missing, exactly as it does for the server's own Mac. The buttons that open System Settings or re-check only work for the Mac the viewer is sitting at, so on another computer's row they stay absent and the text says what to do on that Mac. Nothing new to configure; no accounts or keys.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Remote Mac advertises `ownComputer` and lacks Accessibility | The row shows the missing-permission segment and status text | `apps/web/test/own-computer-panel.test.ts` | this change |
| Remote runner advertises neither capability | No own-computer segment, as before | `apps/web/test/own-computer-panel.test.ts` | this change |
| Desktop app in local mode views a remote Mac row | The viewer's own permission bridge is not used for that row; the machine's reported permissions are shown | `apps/web/test/own-computer-panel.test.ts` | later: bridge is an effect; covered by reading `machine.kind === 'local'` guard, no SSR hook |
| Machine offline, retired or capability withdrawn | Row shows the stored report or, once the machine reports no capability, no segment; server refuses with "no Mac connected" | `apps/server/test/own-computer-enrolled.test.ts` | later: landed in 94391be28 |
| Two capable machines | Server picks its own host first, then most recently seen | `apps/server/test/own-computer-enrolled.test.ts` | later: landed in 94391be28 |
