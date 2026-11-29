# T3 Code inline HTML rendering, compared with Cairn

Date: 2026-11-29. Status: read-only research plus one Cairn bug fix found while comparing behavior.

Question: T3 Code can render agent-made HTML and prototypes directly inside a conversation. How exactly does it do that, what does the user actually get, what does a Cairn user see today for HTML, prototypes, and images, and should Cairn copy the feature?

Evidence labels:

- **measured** — read in the pinned upstream source or this Cairn worktree, or stated as verified behavior in the upstream feature PR.
- **derived** — direct reasoning from measured code or behavior.
- **guessed** — unverified judgment or estimate.

Upstream evidence base: `pingdotgg/t3code` at commit `521056e3a55fd1299e4e74ffe350b5f045191dc9`; feature PR [#15968](https://github.com/pingdotgg/t3code/pull/15968), merged 2026-10-05; user docs `docs/user/html-renders.md`. I did not run a paid model or a live T3 agent session. The PR supplies desktop and iOS screenshots and a detailed verification narrative; the source at the pinned commit was read first-hand. Treat visual-effect statements marked **measured** as upstream-verified evidence, not as an independent Cairn reproduction.

---

## 1. Newcomer view

A newcomer installs T3 Code, opens a coding thread, and asks the agent: “make an interactive map of what this thread can do.” In the thread, above the agent's final prose reply, a live HTML page appears directly in the conversation. It uses the app's dark or light theme, fits its own height, can contain charts, tables, image grids, links, and controls, and can be expanded full-screen with zoom. On iOS it appears in the same feed; overflow scrolls inside the page while a swipe at the page's top still scrolls the feed. This is not Markdown, a static screenshot, or a separate file manager view: it is a sandboxed HTML document embedded as a first-class timeline row. (**measured** from the PR screenshots and user docs)

A newcomer installing Cairn today instead receives an artifact card in the Coordinator conversation. Clicking it opens the artifact panel beside the conversation, where the same HTML page runs at full size with versions, viewports, comments, marks, export, and sharing. The conversation itself does not execute the HTML. (**measured**, this worktree)

The product question is therefore not “can Cairn render HTML safely?” — Cairn already does that in the artifact panel. The question is whether the transcript itself should become another live document surface.

## 2. What T3 Code built

### 2.1 Agent-facing contract

T3 exposes two internal MCP tools to agents running inside a T3 thread (`apps/server/src/mcp/toolkits/html/tools.ts`):

| Tool | Inputs | Output | Purpose |
|---|---|---|---|
| `html_preview` | `path` or inline `html`; optional width 240–1600 and light/dark appearance | PNG screenshot, measured `contentHeight`, captured height, console messages, missing local images | Lets the agent inspect and iterate before publishing. |
| `html_render` | `path` or inline `html`; `title`; agent-declared `height` | `{ htmlRender: { attachmentId, title, height, heights? } }` | Publishes the finished page into the current thread, above the final reply. |

Key contract details (**measured**):

- Inline HTML passed through the tool schema is capped at 512,000 characters; files and inlined-image expansions have separate byte caps.
- Pages must be self-contained: inline CSS and scripts; absolute-path local images are embedded; remote URLs are allowed.
- The tool description actively teaches layout and theme rules: use theme CSS variables, avoid fixed colors, do not use viewport-height units or `height: 100%` on `html`/`body`, let content determine height.
- The tools are hidden from outside MCP clients and are enabled only in the thread-agent invocation context.
- `html_preview` is read-only/idempotent. `html_render` is marked non-idempotent because each call publishes a page, but non-destructive.

This split is central to the design: the agent is expected to look at its own rendered page before showing it. The feature is not just a viewer; it is a visual feedback loop.

### 2.2 Publish pipeline

`apps/server/src/htmlRender/HtmlRender.ts` implements the pipeline (**measured**):

1. **Read and validate source.** A file must be a regular `.html`/`.htm` document whose bytes start like HTML (`<!doctype html` or `<html`). Byte inspection is deliberate: a renamed secret does not pass merely because of its extension.
2. **Reject viewport-height loops.** A scanner inspects stylesheets, style attributes, and scripts for `vh`, `svh`, `lvh`, `vb`, and `vmax`-family units that would make page height depend on frame height and therefore grow recursively.
3. **Inject the bootstrap before local images are inlined.** Ordering avoids scanning large base64 image data as HTML head content.
4. **Inline local images as data URIs.** Image bytes are sniffed, not trusted by filename. A secret renamed `.png` is refused. Each image is capped at 10 MiB; the final page at 25 MiB. Missing local images are reported back to the agent.
5. **Store as an attachment.** The attachment id is derived from the thread id plus a UUID and an `-html` suffix. The suffix makes the asset route serve the file as sandboxed `text/html` rather than a plain download.
6. **Measure heights server-side.** Headless Chromium measures the page at widths 320, 375, 430, 520, 640, 728, 860, 1000, and 1144 px (`HTML_RENDER_MEASURE_WIDTHS`). The sorted `[width,height]` table travels in the `HtmlRenderReference`.
7. **Record a recoverable reference.** The provider-session layer records the render so the timeline can reconstruct it from the provider's dynamic-tool output. If publication is interrupted or fails, both the file and recoverable reference are cleaned up.
8. **Return the compact reference to the agent.** `compactDynamicToolOutput` keeps only `attachmentId`, title, height, and heights rather than megabytes of HTML in orchestration history.

### 2.3 Serving and bootstrap

T3 serves HTML attachments inline as `text/html; charset=utf-8` with CSP `sandbox allow-scripts allow-forms allow-popups allow-downloads` (`apps/server/src/http.ts`). XML/SVG get a stricter no-script sandbox. (**measured**)

The injected bootstrap (`packages/shared/src/htmlRender.ts`) is the largest piece of product craft. It (**measured**):

- injects T3 theme variables before first paint and strips the theme fragment from the URL;
- accepts later theme-change messages so an existing frame follows light/dark changes live;
- intercepts external link clicks and posts a JSON-RPC open-link request to the host instead of letting the frame navigate itself;
- reports `contentHeight` through `postMessage` using `ResizeObserver`, DOMContentLoaded, and load hooks;
- contains `scrollIntoView` inside the frame so a page cannot scroll the surrounding chat;
- forwards approved keyboard shortcuts to the host and blocks keys the host reserves;
- turns image clicks into a host-mediated gallery/lightbox message;
- fixes label-focus behavior inside the frame;
- supplies base CSS using T3's fonts, background, foreground, radius, and scrollbar behavior.

The host side opens external links only when the frame is focused and transient user activation is active. T3's PR calls out the remaining limitation: a page can still steal keyboard focus programmatically, and during user activation the host cannot prove exactly which link the user intended. (**measured** from the PR's open-decisions section)

### 2.4 Timeline and clients

The server does not store a separate “HTML message.” Instead, the web session logic derives timeline entries of kind `html-render` from completed dynamic-tool items whose output contains an `HtmlRenderReference` (`apps/web/src/session-logic.ts`). The timeline places the render above the final reply; tests cover ordering around message rows, turn folds, and attempts. Thread deletion uses the same references to delete this thread's attachment files, while forked threads preserve pages whose ids belong to the source thread segment. (**measured**)

Web rendering (`apps/web/src/components/chat/HtmlRenderFrame.tsx`) (**measured**):

- observes the available column width;
- picks the taller of the nearest measured width heights to avoid breakpoint clipping;
- lets the live page's `contentHeight` override the agent-declared height up to a 20,000 px fit cap, while ordinary inline display is capped at 2,000 px;
- memoizes the last reported height per attachment so remounts open at the right size;
- keeps the first signed asset URL loaded in the iframe so later URL refreshes do not reload the page;
- shows a hover/touch full-screen button; the dialog supports 50%–200% zoom;
- displays a small error state if the signed asset cannot be loaded.

Mobile (`apps/mobile/src/features/threads/HtmlRenderWebView.tsx`) implements the same reference in a React Native WebView, including theme, resize, link mediation, rotation, overflow scrolling, and crash reload protection. The upstream PR's iOS evidence states that pages render above replies, live theme changes apply, overflow scrolls inside the frame, links open in Safari, and a tall page does not trap the feed. (**measured** as upstream-verified behavior)

### 2.5 Preview network and local-file security

The PR review found that previewing HTML in headless Chrome initially exposed local files and private network services. The merged implementation therefore (**measured** from PR + source):

- loads preview pages from a made-up web origin served from memory, so `file://` access is refused by Chrome;
- routes preview traffic through an in-process SOCKS5 proxy;
- resolves target IPs and refuses loopback, LAN, private, and the machine's own public addresses;
- locks navigation, popups, speculation-rule prefetches, and WebRTC;
- still permits public CDN scripts, fonts, and images;
- uses a pinned Chrome for Testing download with size/SHA-256 verification, shared with T3's browser-host functionality (about 120 MB once).

This is the hidden cost of the feature. Rendering a page inside an artifact panel after an explicit click is one threat model; automatically executing it inside every conversation feed is a stronger one.

### 2.6 Size and complexity

The core implementation is roughly 1,800 lines across shared bootstrap/contracts, server rendering/preview, web frame/dialog, mobile WebView, and tests, before counting provider integration fixes. The upstream PR also records a memory bug in Effect base64 encoding: a 24 MiB page briefly cost 1.5 GiB extra memory before optimization. (**measured/derived**)

## 3. What Cairn users see today

### 3.1 Chat attachment rendering

Cairn represents attachments as Markdown-like tokens `![name](attachment:<teamId>/<id>.<ext>)` (`packages/shared/src/attachment-token.ts`). Parsing has two distinct cases (**measured**):

1. **Standalone paragraph:** if a paragraph consists solely of one attachment image token, `attachmentOf` in `apps/web/src/lib/markdown.ts` turns it into a `ChatBlock` of kind `attachment`; `ChatMarkdown` renders `ArtifactAttachment`.
2. **Inline in prose:** `Segments` renders an `AttachmentChip`; images are thumbnails capped at `max-h-40`, non-images are textual chips.

`ArtifactAttachment` then chooses by extension:

| Kind | What the user sees in the transcript | Click behavior |
|---|---|---|
| png/jpg/jpeg/gif/webp/avif image | The actual image inline, up to `min(28rem,60dvh)` high, rounded and elevated | Opens the artifact panel. |
| mp4/webm/mov video | A real inline `<video controls>` player with a small expand button | Plays inline or opens the artifact panel. |
| PDF | A compact card with a rendered first-page cover and page count | Opens the artifact panel. |
| HTML/prototype | A compact file card: glyph, title without extension, `文件 · HTML`, and version metadata when known | Opens the artifact panel; it does **not** execute inline. |
| Other file | A compact file card | Opens artifact panel when available, otherwise downloads/opens externally. |

### 3.2 HTML and prototypes in the artifact panel

HTML and `.htm` map to artifact kind `page` (`packages/shared/src/records/artifact.ts`). The artifact panel fetches the current design version and renders it through `designSrcdoc`, which appends three injected scripts before `</body>`: the sandbox shim, comment bridge, and snapshot bridge (`apps/web/src/board/design/srcdoc.ts`). The iframe itself uses sandbox `allow-scripts allow-forms allow-downloads` (`apps/web/src/board/design/design-frame.tsx`). (**measured**)

The panel already supplies the prototype workflow T3 does not have in the transcript (**measured**):

- full-size page preview beside the Coordinator conversation;
- desktop/tablet/phone viewport switching;
- element comments using `data-od-id` and selector/text fallbacks;
- drawing/markup baked into PNG comments;
- versions and restore;
- HTML/ZIP/PNG/PDF export;
- public share links when a relay exists;
- slide-deck presentation for `<html data-slides>` pages.

The worker prompt already instructs agents to attach one self-contained `.html`, use `data-od-id` on meaningful elements, use `<html data-slides>` for decks, and never hand out a dev-server URL (`apps/daemon/src/step-prompt.ts`). This means Cairn's intended prototype loop is “publish a versioned artifact, then iterate by comments,” not “paste a live app into the feed.”

### 3.3 Serving model

Cairn has two serving paths (**measured**):

- `/api/attachments/:id` serves ordinary attachments with `content-security-policy: sandbox; default-src 'none'`; inline disposition is allowed only for whitelisted media types. HTML is not inline there.
- `/api/design/versions/:id/page` serves a design version as `text/html` with CSP `sandbox allow-scripts allow-forms allow-downloads; frame-ancestors 'none'` (plus `allow-modals` only for print). The artifact panel normally loads the HTML into a sandboxed `srcdoc` iframe rather than relying on that URL as the frame source; the URL is used for browser opening, print, export, and sharing.

Thus Cairn already separates “attachment bytes” from “executable design page.” That separation is a useful foundation if inline rendering is ever added.

### 3.4 A real bug found during comparison

T3's implementation explicitly mediates links so a page cannot hijack its host frame. Comparing that with Cairn exposed a Cairn defect: in the artifact panel, an ordinary external link without `target="_blank"` could navigate the sandboxed iframe away from the prototype, replacing the artifact inside the panel; a `_blank` link tried `window.open` inside the sandbox, but the iframe sandbox lacks `allow-popups`, so it did not reliably open either. (**measured**)

This is existing behavior, not a new feature, so it is fixed in this branch:

- the sandbox shim now prevents default navigation for non-hash links and posts `od:preview-open-link` to the host;
- the host design bridge validates the URL scheme (`http:`, `https:`, or `mailto:`), requires focus plus transient user activation, and opens the link outside the artifact frame with `noopener,noreferrer`;
- an e2e regression test clicks both an ordinary external link and a `target="_blank"` link and proves the artifact remains loaded while each URL opens in a separate browser page.

This mirrors the direction of T3's host-mediated link handling, but is much smaller because Cairn only needed to fix the existing artifact iframe.

## 4. Side-by-side comparison

| Dimension | T3 Code | Cairn today | Product consequence |
|---|---|---|---|
| Primary surface | Live HTML embedded in the conversation feed | Live HTML in an artifact panel beside the conversation | T3 optimizes immediate glance/playback; Cairn optimizes review and iteration. |
| Transcript representation | Derived `html-render` timeline row from tool output | Attachment block/chip in Markdown | Cairn's transcript model is file-centered; T3's is result-centered. |
| Agent feedback loop | Built-in `html_preview` returns screenshot, height, console output | Worker instructions require verification, but there is no standardized product-level HTML preview tool returning a screenshot to the agent | This is T3's most transferable idea. |
| Height fitting | Server measures 9 widths; client live-refits with `ResizeObserver` | Panel fills available space; no need to fit transcript height | Inline Cairn rendering would need a new height contract. |
| Theme | Bootstrap injects app theme variables before paint and updates live | Page author controls styling; artifact panel chrome follows Cairn theme, page itself is independent | Inline Cairn pages would look foreign unless a theme contract is added. |
| Versions | No design-version model; each render is an attachment tied to a thread | First-class design versions, restore, comments, marks, export, share | Inline embedding should not bypass Cairn's stronger artifact lifecycle. |
| Images inside HTML | Local images embedded after byte sniffing | Worker is told to make self-contained HTML; no server inlining/secret sniffing | Cairn relies on agent discipline rather than a publication pipeline. |
| Network security | Preview proxy blocks private/loopback; public CDN allowed | Artifact iframe can load public network resources; no equivalent private-network preview proxy because there is no server-side preview browser | Agent-side preview is the expensive/security-sensitive part to copy. |
| Link behavior | Host-mediated; focus + user activation; frame cannot hijack host | Fixed in this branch for artifact panel | Same threat exists in any future inline frame. |
| Mobile | Dedicated React Native WebView behavior | Cairn's surface is desktop/web-first; no equivalent mobile artifact viewer evidence in this worktree | A full copy would widen scope beyond web. |
| Failure fallback | Small inline error if asset unavailable | Card remains in transcript; panel has empty/missing-version states | Cairn degrades more conservatively. |
| Non-web surfaces | Timeline reference can degrade to tool metadata; mobile native implementation exists | Attachment token is portable text; IM/history can degrade to a file link/name | Heavy structured inline UI must preserve a text/file fallback. |

## 5. Should Cairn build it?

### Verdict

**Do not copy T3's always-live inline HTML renderer wholesale. Cairn already has the better prototype surface. The part worth building is the visual feedback and glance layer, not another scrolling application inside the transcript.** (**derived**)

Reasons:

1. **Cairn's design rule deliberately separates glance from reading/iteration.** `docs/design/design-surface.md` says inline chat is for a glance — “a card, chip or collapsed row, never a scrolling viewer” — while the artifact panel is for reading and iterating. T3 made the opposite product choice because the thread is its primary workspace. Copying T3 would blur Cairn's surface boundary.
2. **The security and interaction long tail is real.** T3 needed height measurement, scroll containment, keyboard mediation, focus rules, link mediation, theme injection, mobile scroll negotiation, signed URL renewal, local-file protection, and a private-network-blocking proxy. Even reusing Cairn's `designSrcdoc` would not remove feed-specific risks: automatic script execution, focus theft, layout shift, scroll trapping, and noisy network loads.
3. **Cairn's artifact panel is already ahead for prototypes.** Versioning, comments, marks, restore, export, and sharing are exactly what a prototype loop needs. Embedding the same live page in chat would create a second, weaker iteration surface rather than improving the canonical one.
4. **The highest-value missing piece is agent self-verification.** T3's `html_preview` lets the agent see the page, console errors, and measured height before publishing. Cairn workers are told to verify visually, but the product does not give every worker a standard HTML-preview tool with a screenshot and console output. Improving artifact quality benefits both the existing card/panel flow and any future inline display.

### Recommended path if the owner approves new work

1. **First: agent-side HTML preview evidence.** Build a Cairn equivalent of `html_preview`, not inline rendering: given a self-contained HTML artifact, return a PNG screenshot at desktop/mobile widths plus console errors and content height to the worker. Prefer reusing existing browser/automation infrastructure rather than bundling Chromium until packaging cost is proven. The agent can then attach the PNG beside the HTML, and users get a glanceable image inline today with zero new transcript execution risk.
2. **Second: richer page cards.** Use the preview PNG as the card thumbnail and show version/state metadata. This closes most of the “I can't tell what this HTML is without opening it” gap while preserving the current one-click path into the artifact panel.
3. **Only then consider a limited live inline embed.** If real usage still shows the extra click is the bottleneck, prototype a constrained embed for page artifacts that:
   - is collapsed or poster-first by default and becomes live only after an explicit click;
   - reuses `designSrcdoc` rather than creating a second sandbox;
   - has a fixed/maximum height with no inner page scrolling in the feed;
   - uses `ResizeObserver` height reporting plus stored per-version measurements to avoid layout shift;
   - blocks script focus theft as far as the platform allows, mediates links as the fixed artifact bridge now does, and never opens windows automatically;
   - carries a plain attachment-card fallback for IM, search, export, and non-web clients;
   - is compared against the artifact panel in an owner-picked options prototype before implementation.
4. **Do not build T3's server-measured nine-width table initially.** It solves precise feed fitting but requires the headless-browser pipeline. Start with fixed/poster preview or client-measured height; add server measurement only if live inline embeds become a shipped surface.

This sequence gives Cairn most of the user-visible value — better-looking, self-checked visual artifacts — without immediately importing the riskiest part of T3's design. (**guessed** as a product judgment, grounded in the measured implementation costs above)

## 6. Edge cases any future inline design must answer

- Several HTML attachments in one reply, including repeated attaches of the same filename.
- A render produced mid-turn versus final reply ordering, retries, rolled-back attempts, and interrupted uploads.
- Empty or invalid HTML, oversized pages, missing local images, and secrets renamed as images.
- Pages whose height changes after fonts/images load, while the feed must not jump.
- Dark/light theme changes after the frame is already visible.
- Public CDN use versus loopback/LAN/private-address access in any server-side preview browser.
- External links, `javascript:`/data URLs, popups, downloads, forms, focus theft, keyboard shortcuts, and scroll capture.
- Very tall pages on narrow viewports and mobile feed scrolling.
- Offline/remote clients, expiring signed asset URLs, deleted threads, forked threads, and missing attachment bytes.
- A readable fallback in IM, search, copied transcript text, and accessibility tooling.
