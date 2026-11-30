# Tray menu follows the app language — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The keep-awake tile title the desktop rebuilds from a page's flat menu uses the app UI locale (locale the page sends with the menu, else the persisted UI locale, else the OS locale), never the OS locale alone | The page's own strings, the wire schema and older shells that ignore the extra locale argument | `apps/desktop/src/locale.ts`, `apps/desktop/src/main.ts` | `apps/desktop/scripts/tray-locale.test.ts` |
| 2 | The skeleton menu (before the page publishes), the native menu rebuild and the Electron fallback menu all read the same resolved UI locale | Tray icon art, tooltip text and the web popover | `apps/desktop/src/main.ts`, `apps/desktop/src/preload.ts`, `apps/web/src/tray/tray-page.tsx`, `apps/web/src/desktop-shell.ts` | `apps/desktop/scripts/tray-locale.test.ts` |
| 3 | Changing the app language while running rebuilds the native menu and the Electron fallback menu, not only the app menu | Window titles and in-page copy | `apps/desktop/src/main.ts` | `apps/desktop/scripts/tray-locale.test.ts` |

## User scenario

Someone whose macOS reports English launches Cairn with the interface in Chinese. The page sends every tray row in Chinese, but the keep-awake tile is rebuilt inside the desktop process, so it alone says "Stay awake" next to Chinese rows. After this change the tile uses the same Chinese title as the rest, and switching the language in Settings while Cairn runs switches the tray immediately instead of after a restart. If the tray page never loads, the tray still uses the last language the app used, and if no language was ever chosen it follows the OS.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| macOS reports English while the app UI is Chinese | Every tray row, including the keep-awake title, is Chinese | `apps/desktop/scripts/tray-locale.test.ts` | this change |
| No locale persisted yet and no page menu | Tray follows the OS locale | `apps/desktop/scripts/tray-locale.test.ts` | this change |
| App UI English on a Chinese macOS | Every tray row is English, including Stay awake | `apps/desktop/scripts/tray-locale.test.ts` | this change |
| Language changed in Settings while Cairn runs | Native menu and fallback menu rebuild in the new language on the next publish | `apps/desktop/scripts/tray-locale.test.ts` | this change |
| Older page that does not send a locale | Desktop falls back to the persisted UI locale, then the OS locale | `apps/desktop/scripts/tray-locale.test.ts` | this change |
| Native helper crashed, Electron fallback tray in use | Its context menu uses the same resolved locale and follows runner/power changes | `apps/desktop/scripts/tray-locale.test.ts` | this change |
