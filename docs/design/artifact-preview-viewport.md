# Artifact preview viewport and chrome — plan, 2026-12-01

Owner report (his words, 2026-12-01), reproduced for the record:

```
bug：
1. 文字遮挡红绿灯按钮
2. 当我放大缩小，选择平板手机时候，他不是在网页里缩放的那种，以及选择平板手机的时候也只是将它进行一个截断，这个功能是就是这样还是没完善
```

In English: the file panel's text covers the window's traffic-light buttons, and
zooming or choosing tablet/phone is not page zoom — choosing them only crops the
page; is that how it is meant to be, or unfinished?

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | The artifact panel head keeps its first control clear of the macOS traffic lights whenever the panel is the leftmost column, at every window width (today the inset rule only runs at >= 1101px, so at 760–1100px with the sidebar collapsed the `对话 / 文件` switch sits on the lights). | Other shells (page topbar, settings, task panel) already covered by their own rules. | `apps/web/src/styles/app.css` | `apps/web/e2e/shell-desktop-titlebar-inset.spec.ts` |
| 2 | The artifact toolbar never clips the file name and never pushes a control past the panel edge: it sheds text labels to icons, then the `· EXT` suffix and the zoom stepper, as the panel narrows, and the name clips inside its own button instead of spilling over the panel border. | No new toolbar control, no change to what each control does, no change above a 980px panel. | `apps/web/src/board/artifact/artifact-toolbar.tsx`, `apps/web/src/board/artifact/page-artifact.tsx`, `apps/web/src/board/artifact/viewers/zoom.tsx`, `apps/web/src/board/design/design-export.tsx`, `apps/web/src/board/design/design-share.tsx`, `apps/web/src/components/segmented.tsx` | `apps/web/e2e/design-view.spec.ts` |
| 3 | Zoom magnifies the rendered page instead of re-laying it out: the frame keeps the width the viewport preset (or the panel, for desktop) gives it, `适应` fits the whole preset into the panel, a percentage magnifies it and the canvas scrolls, and the comment overlay, pins and pinch zoom follow the same scale. | The deck (`size`) path, the image / PDF / code viewers and their zoom already behave this way. | `apps/web/src/board/design/design-frame.tsx`, `apps/web/src/board/artifact/page-artifact.tsx`, `apps/web/test/design-frame.test.ts` | `apps/web/test/design-frame.test.ts` |
| 4 | `平板` / `手机` are real device frames (820x1180 and 390x844) fitted whole into the panel, so a preset shows the page at that device's CSS width with the device's shape instead of a panel-height slice; the page scrolls inside its device. | Page documents that do not adapt to a narrow viewport still overflow a phone width; the preview shows that as a real phone would and never invents a scaled-down desktop layout. | `apps/web/src/board/design/design-frame.tsx`, `apps/web/test/design-frame.test.ts` | `apps/web/test/design-frame.test.ts` |

## User scenario

A designer opens `pricing.html` from a task conversation in the Cairn desktop app with the sidebar collapsed, and drags the window narrower than 1101px to read chat and file side by side. Today the `对话 / 文件` switch of the file panel draws straight over the window's close / minimise / zoom buttons, so one of the two is unreadable and the window control can be hit by mistake. Picking `手机` today turns the preview into a 390px-wide column as tall as the panel: the page is cut at the panel's bottom edge, and pressing `+` re-flows the page (media queries fire for a 312px viewport) while nothing on screen gets bigger. After this change the switcher starts clear of the traffic lights at every width, the toolbar drops labels and the `· EXT` suffix only when the panel is too narrow to hold them, and `手机` shows a 390x844 device fitted whole into the panel; `+` magnifies that device and the canvas scrolls, so what he inspects is the same phone layout, just bigger.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Panel left of a 760–1100px window with the sidebar collapsed (desktop shell) | Head controls start at the same inset as the 1280px case; nothing interactive sits in the 80x32 traffic-light zone | `apps/web/e2e/shell-desktop-titlebar-inset.spec.ts` | this change |
| Panel 570px wide beside the chat (default 1280px window) | No horizontal overflow in the toolbar, the file name still readable, the last control inside the panel edge | `apps/web/e2e/design-view.spec.ts` | this change |
| Panel 390px wide (phone-sized window) | Toolbar fits; viewport switching stays reachable in the file menu; zoom reachable by pinch and Cmd +/- | `apps/web/e2e/design-view.spec.ts` | this change |
| Zoom out below the fit scale, then back to `适应` | The stage shrinks and grows around the device; `适应` returns to the fitted whole | `apps/web/test/design-frame.test.ts` | this change |
| Mobile preset in a panel narrower than 390px | The device is scaled below 100% so the whole frame is visible; zoom never gives it a width the device does not have | `apps/web/test/design-frame.test.ts` | this change |
| Comment pin on a magnified page | The pin keeps its place on the element because the overlay uses the same scale as the frame | `apps/web/test/design-frame.test.ts` | later: covered by the existing comment e2e (`apps/web/e2e/artifact-comments.spec.ts`) |
