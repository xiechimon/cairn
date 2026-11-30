# Application menu follows the app language — plan, 2026-11-30

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Every application-menu item carries an explicit label in the app language: app menu, File, Edit, View, History and the Window title, with roles kept only for behavior | The tray menu, context menu and page UI already localize themselves | `apps/desktop/src/app-menu.ts` | `apps/desktop/scripts/app-menu-locale.test.ts` |
| 2 | Electron's generated Window submenu (Minimize, Zoom, Bring All to Front) is relabeled after the native Menu is built, so opening Window shows the app language too | Window titles and AppKit's dynamic window list stay untouched | `apps/desktop/src/app-menu.ts`, `apps/desktop/src/main.ts` | `apps/desktop/scripts/app-menu-locale.test.ts` |
| 3 | The menu is rebuilt from the new language at runtime, including the generated Window submenu | macOS-provided panels (About, Services) keep their OS language | `apps/desktop/src/main.ts` | `apps/desktop/scripts/app-menu-locale.test.ts` |

## User scenario

Someone runs Cairn with a Chinese interface and opens the menu bar: the File, Edit, View and History menus are already Chinese, but the last menu says Window in English, and opening it shows Minimize, Zoom and Bring All to Front in English because those labels come from Electron's built-in role strings rather than the app's language. After this change the last menu and its three items are Chinese too, while the open-window list keeps the real window titles. Changing the language in Settings while Cairn runs rebuilds the whole menu, not only the custom entries. There is no Help menu in this app, so nothing is added.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Chinese app, macOS reports another language | Every menu and submenu label, including Window's generated items, is Chinese | `apps/desktop/scripts/app-menu-locale.test.ts` | this change |
| English app | Every label is English, and the same roles still drive the actions | `apps/desktop/scripts/app-menu-locale.test.ts` | this change |
| Language changed in Settings while running | The rebuilt menu uses the new language for both custom and generated items | `apps/desktop/scripts/app-menu-locale.test.ts` | this change |
| Open windows listed in the Window menu | Window titles are not translated or replaced | `apps/desktop/scripts/app-menu-locale.test.ts` | this change |
| Non-macOS window menu | Minimize and Close keep their labels and roles | `apps/desktop/scripts/app-menu-locale.test.ts` | this change |
