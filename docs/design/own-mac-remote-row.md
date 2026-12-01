# Every machine is treated alike, whatever its kind — plan, 2026-12-01

Owner decision 2026-11-25, product-decisions record: all devices have equal rights; there are no owner or paired tiers. The server side already serves own-computer tools from any machine the owner enrolled (`docs/design/own-mac-enrolled-machines.md`); the owner's 2026-12-01 question whether all his machines are treated alike widens it to every branch on a machine's `kind`. This plan closes the class on the Machines page, in phone pairing and in the tie-breaks, and adds a gate so a new kind branch cannot land unreviewed.

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | A machine row of any kind that advertises own-computer control or the own-computer shell shows its permission state (missing Accessibility, missing Screen Recording, ready) in the row meta line; the permission buttons act only on the row that is the viewer's own host | Phone pairing (USB and adb hardware of the server host, stays local-only); the server-host filesystem and the local-host identity rules in `machines.ts`; the browser candidate ranking | `apps/web/src/resources/own-computer-panel.tsx` | `apps/web/test/own-computer-panel.test.ts` |
| 2 | Phone pairing accepts any Mac runner (`osPlatform` darwin), not only the server host's row, in the API and in the Machines page | The phone driver, pairing flow and consent text | `apps/server/src/routes-phones.ts`, `apps/web/src/resources/phones-panel.tsx`, `apps/web/src/resources/machines-page.tsx` | `apps/web/e2e/machines-phones.spec.ts` |
| 3 | The own-computer and owner-Chrome tie-breaks no longer rank the server host first: the machine used last, then the one seen most recently | Capability and connection checks, which already decide who can serve | `apps/server/src/services/own-computer.ts`, `apps/server/src/services/coordinator-browser.ts` | `apps/server/test/own-computer-enrolled.test.ts` |
| 4 | A check-time gate fails on any new branch on machine kind outside `scripts/machine-kind-allowlist.json`, whose entries each carry a reason | Existing kept sites, listed in the allowlist with why | `scripts/machine-kind-gate.mjs`, `scripts/machine-kind-allowlist.json`, `scripts/prepush.mjs` | `scripts/machine-kind-gate.test.mjs` |

## User scenario

Someone who installed Cairn on a home server and signed their laptop in as a runner opens Machines and sees the laptop row. Before, a laptop that lacked the macOS Accessibility permission looked fine, while the Coordinator quietly refused to operate its apps. Now the row says which permission is missing, exactly as it does for the server's own Mac. The buttons that open System Settings or re-check only work for the Mac the viewer is sitting at, so on another computer's row they stay absent and the text says what to do on that Mac. Nothing new to configure; no accounts or keys.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Remote Mac advertises `ownComputer` and lacks Accessibility | The row shows the missing-permission segment and status text | `apps/web/test/own-computer-panel.test.ts` | this change |
| Remote runner advertises neither capability | No own-computer segment, as before | `apps/web/test/own-computer-panel.test.ts` | this change |
| Desktop app views a Mac row that is not its own | The viewer's bridge is used only when the row id equals the app's runner machine id (`own-computer:machine-id`); other rows show the reported permissions with no buttons | `apps/web/test/own-computer-panel.test.ts` | this change |
| Machine offline, retired or capability withdrawn | Row shows the stored report or, once the machine reports no capability, no segment; server refuses with "no Mac connected" | `apps/server/test/own-computer-enrolled.test.ts` | later: landed in 94391be28 |
| Two capable machines | Server picks its own host first, then most recently seen | `apps/server/test/own-computer-enrolled.test.ts` | later: landed in 94391be28 |
| Two Macs report the capability, one is the server host | The one seen most recently is used, never the host by default | `apps/server/test/own-computer-enrolled.test.ts` | this change |
| A remote Mac runner with a phone on its network | The phone row and the pairing entry appear on that runner like on the server host's own row | `apps/web/e2e/machines-phones.spec.ts` | this change |
| Someone adds `row.kind === 'local'` to route a tool | The check fails until the branch is replaced by a capability route or listed with a reason | `scripts/machine-kind-gate.test.mjs` | this change |

## Sites on `kind` after this change

| Site | Before | After |
|---|---|---|
| `own-computer.ts` tool serving | Only the server host served | Any enrolled machine with the capability (landed in 94391be28) |
| `own-computer.ts` tie-break | Server host first | Most recently seen |
| `coordinator-browser.ts` owner-Chrome rank | Server host before other machines | Last-used machine, then most recently seen |
| `routes-phones.ts` and phones UI | Phones paired through the server host only | Any Mac runner |
| `own-computer-panel.tsx` | Row shown only for the server host | Row shown for any machine reporting the capability; permission buttons act on the row whose id is the viewer's own runner machine id, in local and remote mode alike |
| `machines.ts` (19), `machine.ts` (1) | Server host row identity: hostname, promotion, duplicate retirement, registered-before-connect | Kept: nothing routes a tool or task here |
| `step-local-merge.ts`, `step-local-folder-action.ts`, `coordinator-workspace.ts` (2), `projects.ts` (2) | Repository or project kind, not machine kind | Kept: a folder-backed project is pinned to the runner holding the folder, which is capability, not kind |
| `apps/desktop/src/main.ts`, `sidebar-account.tsx`, `desktop-host-panel.tsx`, `remote-host.ts` | Desktop connection catalog kind | Kept: which server the app talks to |
| `mappers.ts`, `machines-panel.tsx`, `setup-prompt.tsx`, `antigravity-subscriptions.ts` | List order and copy for the server host's own row | Kept: display only, nothing hidden or disabled |
