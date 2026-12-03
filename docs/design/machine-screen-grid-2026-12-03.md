# Machine screen grid and Cairn virtual desktop (2026-12-03)

Owner direction, approved with "I agree" after the merged prototype. The owner lines are translated because repository content is English:

> My ideal state is that every computer shows a small screen in this area, and I can click any one to take over. What do you think?

> For Linux without a desktop, can we not automatically install a desktop?

Research: `docs/research/machine-screen-thumbnails-and-headless-desktop-2026-12-03.md`. Prototype: `.claude/prototypes/machine-screen-grid/index.html` (not shipped).

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Stable team-level screen target rows for every machine that reports `computer` capability | No thumbnail stream, virtual desktop, or viewer layout change | `apps/server/src/services/computer-feed.ts`, `apps/server/src/services/computer-access.ts`, `apps/server/src/routes-computers.ts`, `apps/server/src/db/schema/machines.ts`, `packages/shared/src/protocol/computer.ts` | `apps/server/test/computer-routes.test.ts` |
| 2 | The execution-machine panel prefers the machine-scoped screen target, while Coordinator takeover keeps using private execution rows | No visual row redesign and no change to agent-browser rows | `apps/web/src/board/machines-panel.tsx`, `apps/web/src/chief/takeover-card.tsx` | `apps/server/test/computer-screen.test.ts` |

## User scenario

A newcomer installs Cairn on a MacBook and enrolls a second computer. When they open the execution-machine panel, each computer that can expose a screen has its own stable screen target; the second computer does not lose screen access merely because the Coordinator computer row was created first or still points at an offline machine.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Two machines report screen capability, one online and one offline | Both machines get stable `machine:<machineId>` rows; opening the feed twice does not duplicate them | `apps/server/test/computer-routes.test.ts` | this change |
| An offline machine previously reported screen capability | Its machine screen row remains visible as offline while no Coordinator execution row is invented for it | `apps/server/test/computer-routes.test.ts` | this change |
| Two users share a team machine | Each user still sees only their own Coordinator execution row, while both can use the team machine screen target | `apps/server/test/computer-private-audience.test.ts` | this change |
| The viewer opens a machine-scoped target | The screen channel carries the machine scope rather than borrowing the Coordinator computer identity | `apps/server/test/computer-screen.test.ts` | this change |
| Panel thumbnails open and close with the machine panel | Low-quality streams run only while the panel is open | `apps/web/e2e/machines-computer-card.spec.ts` | later: slice 5 |
| Headless Linux starts its virtual desktop for the first time | The viewer shows starting, ready, failed or unsupported instead of a dead-end no-display line | `apps/daemon/test/computer-real-display.test.ts` | later: slice 4 |

## Scenario table

| # | Situation | Before | End state |
|---|---|---|---|
| 1 | Open the execution-machine panel | Rows are machine names and status text; screen access is hidden in a menu and depends on one Coordinator computer row | Every machine row has one small screen tile |
| 2 | A machine has a real display | The entry can be missing because the single Coordinator computer row is bound to another machine | That machine has a stable per-machine screen target and shows its real screen only |
| 3 | A machine is offline | No screen context | The tile says the machine is offline; no stream starts |
| 4 | Screen Recording permission is missing | The large viewer can explain it, but the list gives no signal | The tile and the viewer use the same named state with one repair action |
| 5 | Click a tile | There is no tile; the menu item opens the viewer directly | The screen opens beside Coordinator in watch-only mode |
| 6 | Press Take over | The viewer can take control in a dialog | The screen expands to a full accurate-input surface; Give back returns to watch-only |
| 7 | Close the panel or viewer | Existing large streams close; no list thumbnails exist | Thumbnail streams stop when the panel closes; the large stream stops when its viewer closes |
| 8 | Headless Linux such as a devbox | "This computer has no display" is a dead end | The machine can provide an explicitly named Cairn virtual desktop |
| 9 | First open of that virtual desktop | No path | The runner starts the virtual desktop on demand and the viewer shows starting, ready or failed |
| 10 | The host lacks the virtual-desktop pieces or the platform cannot support them | No distinction | A named unsupported or missing-dependency state appears; Cairn never silently installs GNOME/KDE or a full desktop environment |

## Decisions

- Every execution machine that reports a screen-capable computer gets its own stable `computer` row with scope key `machine:<machineId>` and kind `machine`. Coordinator execution rows remain private to their owner; machine rows are team machine screen targets, matching the existing team-level ownership of execution machines.
- The machine list uses low-quality, low-frame-rate thumbnails only while the panel is open. Closing the panel stops them. The tiles are for scanning state, not controlling machines.
- Clicking a tile opens watch-only. Pointer and keyboard input require the explicit Take over action. Take over expands to full screen because accurate input needs the full picture; Give back returns to watch-only.
- Watching is docked, not modal (dispatcher decision D1, 2026-12-03, following the owner's approved "watch beside Coordinator" direction): while nobody holds control, the screen sits in the machines side panel on the right and the Coordinator conversation stays usable. Only Take over switches the same viewer to a modal full screen; Give back or Shrink docks it again. One viewer and one Take over / Give back toggle serve both layouts, so the rapid-press rule (C24, last press wins) keeps its existing test.
- On a phone (dispatcher decision D2) the docked screen fills the machines panel with Take over beneath the picture; Take over goes full screen.
- The `?pane=machines&machine=<id>&screen=1` link (dispatcher decision D3) opens the docked watch-only view, the same as clicking the tile.
- Real-display machines keep showing their real display. Cairn does not create a second fake screen for them.
- A headless Linux runner may create one lightweight Cairn virtual desktop on demand. It is named as a Cairn virtual desktop, never presented as a physical display. It is not a full desktop environment install.
- The older decisions in `real-screen-own-browser.md` that said “no always-on tile” and “Cairn creates no display” are superseded for these two narrowed cases: panel-open thumbnails and the explicitly named headless-Linux virtual desktop.

## Slices

1. Stable per-machine screen records (this change): create and authorize `machine:<machineId>` computer rows, keep Coordinator execution rows private, and make the machine panel prefer the machine row for screen access.
2. Panel structure: add the tile frame and state rendering to each machine row, with fixture states and real-copy empty states.
3. Watch and control layout: open the large viewer beside Coordinator, then expand to full screen only after Take over.
4. Virtual desktop lifecycle: runner detection, on-demand start, explicit dependency/unsupported states, and real-screen capture from that display.
5. Thumbnail streaming: low-quality/low-frame-rate panel-open streams, close lifecycle, backpressure and multi-machine limits.
6. Real-machine acceptance: Mac real screen, Linux real screen, Linux headless virtual desktop, offline machine, permission-denied machine, panel close, repeated open, runner restart and old-runner behavior.
