# Total memory on every computer row — plan, 2026-11-29

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Each online computer in the tray carries its total memory in whole GB, rounded up from the `memoryTotalMb` every Runner already reports | New Runner fields or probes; the daemon already reports `memoryTotalMb` on macOS, Linux and Windows | `apps/web/src/tray/tray-groups.ts` | `apps/web/test/tray-groups.test.ts` |
| 2 | The native menu reading shows `内存 23% / 24 GB` (en `Memory 23% / 24 GB`) and its tooltip and spoken label carry the same total | Reordering or restyling the reading; which parts drop when the line is too narrow | `apps/web/src/tray/tray-native.ts`, `apps/web/src/i18n/en.ts` | `apps/web/test/tray-native.test.ts` |
| 3 | The web popover, the only tray on Windows and Linux, shows the total beside its computer gauge (`23% · 24 GB`) and its tooltip carries it too | How the gauge percent and its levels are computed | `apps/web/src/tray/tray-groups.ts`, `apps/web/src/tray/tray-meta.tsx` | `apps/web/test/tray-meta.test.ts` |

## User scenario

Someone who just added a second computer, for example a 24 GB cloud machine, opens the Cairn menu bar menu and sees each computer's row read `内存 23% / 24 GB · CPU 99% · 负载 10.6 / 6 核`, so they can tell how large each machine is without opening anything. Nothing new is asked of them: the total comes from what each Runner already reports. A Runner too old to report its total keeps the old `内存 23%` reading.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Linux VM whose OS keeps part of 24 GB back (reports 23 976 MB) | `/ 24 GB`, rounded up, not 23 | `apps/web/test/tray-groups.test.ts` | this change |
| Older Runner that never reported `memoryTotalMb` | `内存 23%` with no total and the old tooltip | `apps/web/test/tray-groups.test.ts` | this change |
| English app language | `Memory 42% / 24 GB` and a matching English tooltip | `apps/web/test/tray-native.test.ts` | this change |
| Web popover on Windows or Linux | The gauge reads `23% · 24 GB`; an older Runner keeps the bare `23%` | `apps/web/test/tray-meta.test.ts` | this change |
| Offline or unreported computer | Unchanged: offline or not-yet-reported line, no stale numbers | `apps/web/test/tray-native.test.ts` | this change |

## Out of scope

- Runner reporting changes; `memoryTotalMb` is already in every Runner's hardware report.
- Settings or Runners pages, which show no memory figures today.
