# Side panel: one head row with a title switcher — plan, 2026-12-03

Owner report and choice (his words, 2026-12-03), reproduced for the record:

```
我希望我们来探讨一下这个小窗口的设计，感觉貌似是有点不太合理的？
针对不同的文件我觉得我们应该有不同的设计，以及我们到底上面要不要放一个类似于浏览器tab的东西
```

In English: the side panel's small window looks unreasonable; different file types should get different designs, and should the top carry something like browser tabs at all. He was shown two grayscale directions as a clickable prototype and answered `1. 方向1`: a single view with a title switcher. The prototype is the visual specification; reference products were not walked, because no browser channel was available on the host that built this.

| Situation | Before | After |
|---|---|---|
| One file open | Two head rows (about 92px), the file name twice | One 48px row, the file name once |
| Five files open | Tabs squeezed down to icons | A files button with the count 5; the title opens a menu that switches and closes files |
| Panels and files | Mixed in one tab row | Open panels are icons on the left; files only occupy the title |
| Tools per file type | The same row for every type, plus `导出 ▾` with one item | Tools change per type and sit right of the title; only web artifacts keep `导出 ▾` |

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The head is one row: a files button with the open-file count, one icon per open panel, `+`, then the title (the file name once, or the panel's name), the type's tools, full screen and close. Files have no tabs. While a panel shows, the files button returns to the last viewed file and no file tool shows. | Panel bodies, the chat header's panel buttons, the launcher, which panels exist and the open / close / release lifecycle of `docs/design/p0-2-unified-side-panel.md`. | `apps/web/src/board/side-panel-tab-bar.tsx`, `apps/web/src/board/side-panel-head.tsx`, `apps/web/src/board/home-c.tsx` | `apps/web/test/side-panel-head.test.ts` |
| 2 | The title is a menu: the open files with a check on the current one and a close on every other, download, open in browser, close this file, close other files. A panel's title offers close this panel and close other panels. `Close others` acts inside its own group: from a file it closes files, from a panel it closes panels. | File order, the session-storage shape, what closing releases. | `apps/web/src/board/side-panel-head.tsx`, `apps/web/src/board/side-panel-store.ts`, `apps/web/src/board/artifact/file-artifact.tsx` | `apps/web/test/side-panel-store.test.ts` |
| 3 | Tools follow the file type and sit right of the title: zoom for images and PDF, preview / source and copy for Markdown, SVG and code, comments and history where the file has versions; download is an icon; only pages keep `导出 ▾` and share. | What each tool does; no tool is added. | `apps/web/src/board/artifact/artifact-toolbar.tsx`, `apps/web/src/board/artifact/file-artifact.tsx`, `apps/web/src/board/artifact/page-artifact.tsx`, `apps/web/src/board/design/design-export.tsx`, `apps/web/src/board/design/design-share.tsx` | `apps/web/e2e/chief-files.spec.ts` |
| 4 | A tight row gives way in a fixed order and never clips a control: tools shed first (button words and the extension below 800px of title-and-tool room, a page's zoom stepper below 520px and its viewport switch below 400px, a file's zoom stepper below 340px), then the open-panel icons fold into the `+` menu, and when the title and tools would still get under 340px they move to their own 44px row under the head (a phone, a panel dragged narrow, a panel covering the chat beside an open sidebar). | Panel width, its default and its drag limits; the chat / file switch below 1101px. | `apps/web/src/board/side-panel-tab-bar.tsx`, `apps/web/src/board/side-panel-head.tsx`, `apps/web/src/board/artifact/page-artifact.tsx`, `apps/web/src/board/artifact/viewers/zoom.tsx` | `apps/web/e2e/design-view.spec.ts` |
| 5 | Body details from the prototype: an image fills the panel width by default, a spreadsheet's sheet switcher sits at the bottom, a PDF shows its page position in the head. | The PDF body is already centred with margins. | `apps/web/src/board/artifact/viewers/zoom-image.tsx`, `apps/web/src/vendor-open-design/viewers/document-preview-viewer.tsx`, `apps/web/src/board/artifact/viewers/pdf-viewer.tsx` | `apps/web/e2e/artifact-kinds.spec.ts` |

## User scenario

A newcomer asks the Coordinator to compare three job offers and gets back a Markdown report, a PDF, a spreadsheet, a screenshot and a small web page. They click the report: the panel opens beside the chat with one row on top that reads `调研报告` once, with preview / source, copy and a download icon to its right. Each further file they open raises the number on the files button instead of adding a tab; clicking the title lists all five, switches with one click and closes any of them from the same list. Opening the web page swaps the tools for comments, history, export and share; opening the Machines panel turns the title into `执行机`, hides the file tools, and the files button takes them back to the page they were reading. Nothing needs an account, a key or storage beyond what the panel already used; a file that fails to load keeps the same head with its name, so it can still be switched away from or closed.

## Decisions

- **Open panels only, plus `+`.** The prototype draws four fixed panel icons; the app has six panels and a 560px default panel, where six fixed icons leave no room for a title. The chat header beside the panel already carries the fixed panel buttons. Undo: render `availablePanes` instead of `panes` in the head's `nav`.
- **48px, not 44px.** The side panel head is 48px across the design system and lines up with the chat header. Undo: `h-12` to `h-11` on the head.
- **The count is a plain number** beside the files icon, not the blue count badge, which is reserved for things waiting on the user.
- **A panel's title is a small menu** (close this panel, close other panels), so closing a panel keeps a keyboard and touch path now that tabs and their close buttons are gone.
- **Download is both an icon and a menu row** (`D`), as in the prototype; `在浏览器打开` stays a menu row.
- **A page keeps its existing tools** (zoom, viewport, source, share) beyond the four the prototype draws; at the default 560px they do not all fit beside a readable name, so the zoom stepper and the viewport switch show only when the panel is wider. The viewport stays in the title menu and zoom on its keys and pinch at every width. Undo: raise or drop the two `@max-[…]:hidden` wrappers in `page-artifact.tsx`.
- **Image fill is a zoom value, not a mode.** An image narrower than the panel opens at the zoom that fills the panel width (capped at 400%), so the zoom button reads a percentage; `适应` (or `Cmd/Ctrl+0`) returns to the whole image at its own size. Larger images open on `适应` as before. Undo: delete the `filled` effect in `zoom-image.tsx`.
- **A workbook's sheets are bottom tabs.** An `.xlsx` with more than one sheet shows one sheet at a time with a `工作表` tab strip under the body; one sheet shows no strip.
- **PDF page position sits right of zoom** (`2 / 7`, scroll-driven for pages, current slide for a deck) and sheds below 360px of tool room, before the zoom stepper does at 340px, so it never clips a control; zoom is the control, the position is a read-out. Undo: raise or remove `@max-[360px]:hidden` on `artifact-pdf-position`.
- **Two rows when one cannot hold the tools.** Below 340px of room the title and tools take the 44px row main used, so no control is lost on a phone.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| One file open | The name once, in the title; the files button reads `打开的文件 1`; no tab | `apps/web/test/side-panel-head.test.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| Five files open | One title, the count 5, no other file's name in the head; the title menu lists all five | `apps/web/test/side-panel-head.test.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| A panel is showing while files are open | The title is the panel's name, its icon is current, no file title or tool; the files button keeps its count | `apps/web/test/side-panel-head.test.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| `关闭其他文件` with panels open, `关闭其他面板` with files open | Only the other files, or only the other panels, close; each closed item runs its release hook | `apps/web/test/side-panel-store.test.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| Switching and closing files from the title menu | The clicked file shows; a row's close removes that file and keeps the current one; closing the last file returns to the previous panel or closes the side panel | `apps/web/e2e/chief-files.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| Closing a panel that holds a browser stream or a trace | The panel's icon menu or title menu closes it and the stream, control lease and trace are released as before | `apps/web/e2e/unified-side-panel.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| A page in the default 560px panel beside the chat | One row, the name readable, every shown control inside the panel; the viewport switch is in the title menu and returns to the row in full screen | `apps/web/e2e/design-view.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| 390px phone | The chat / file switch, files button and close on the first row; the title and tools on a second row with no horizontal overflow | `apps/web/e2e/design-view.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| Long file name | The name clips inside its own button; no tool moves or leaves the panel | `apps/web/e2e/artifact-comments.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| Mac desktop window with the panel leftmost | The first head control still starts past the traffic lights | `apps/web/e2e/shell-desktop-titlebar-inset.spec.ts` | later: landed in slice 1 (536cd7945, 358382e8c) |
| An image smaller than the panel | It fills the panel width by default and `适应` still shows the whole image | `apps/web/e2e/artifact-kinds.spec.ts`, `apps/web/test/zoom.test.ts` | this change |
| A workbook with several sheets | A sheet switcher at the bottom shows one sheet at a time | `apps/web/e2e/chief-files.spec.ts` | this change |
| A multi-page PDF | The head shows the page position beside zoom | `apps/web/e2e/artifact-kinds.spec.ts` | this change |
