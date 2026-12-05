# PDF zoom detail canvas — plan, 2026-12-05

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Detail-canvas rendering for zoom ratios past the canvas-pixel cap in the shared `PdfPage` (continuous scroll and deck modes) | Text layer, zoom anchor, settle timing, one-screen draw window, `PdfCover` — kept exactly as `afa4550fb` left them | `apps/web/src/board/artifact/viewers/pdf-viewer.tsx` | `apps/web/test/pdf-raster.test.ts`, `apps/web/e2e/artifact-kinds.spec.ts` |

## User scenario

A newcomer opens a PDF attachment in the artifact panel on a retina display and pinch-zooms deep into a figure. Before: at 400% the whole page re-rasterizes in one paint against a backing store near the 33.5M-pixel canvas cap, so the frame after the gesture settles hitches and the sharp repaint arrives late. After: the visible region re-paints at full resolution inside a small bounded canvas while the rest of the page keeps a cheap base raster, so the settle repaint stays small no matter how far they zoom.

## Edge cases

| Edge case | Handling | Proving test | Slice/Status |
|---|---|---|---|
| Zoom ratio under the cap | single full-page raster exactly as before, no detail canvas | `apps/web/test/pdf-raster.test.ts` | this change |
| Zoom ratio past the cap | base raster at capped ratio plus detail canvas for the visible region, every canvas bounded under the cap | `apps/web/e2e/artifact-kinds.spec.ts` | this change |
| Detail rect near page edges | overflow margin clamped to page bounds | `apps/web/test/pdf-raster.test.ts` | this change |
| Scrolling while zoomed past the cap | detail canvas re-renders for the new visible region after the shared settle, base raster untouched | `apps/web/test/pdf-raster.test.ts` | this change |
| Zooming back under the cap | detail canvas discarded, full raster returns | `apps/web/test/pdf-raster.test.ts` | this change |
| Thumbnail and deck contexts without a scroll stage | no detail canvas, capped base only | `apps/web/e2e/artifact-kinds.spec.ts` | this change |

## Prior art

pdf.js (`pdfjs-dist` `web/pdf_viewer.mjs`, `PDFPageDetailView`): when the zoomed page would exceed the canvas pixel budget, the viewer keeps the whole page as a low-resolution canvas and paints a full-resolution detail canvas covering only the visible area plus an overflow margin of `min(1, (ratio - 1) / 2)` on each side, clamped to page bounds. This change adopts that mechanism with cairn's existing settle, draw-window, and text-layer behavior untouched.
