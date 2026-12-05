# Cairn homepage redesign research (benchmark: ampcode.com/home)

- Date: 2026-12-05
- Reference: `https://ampcode.com/home` (observed redirect to `https://ampcode.com/`)
- Scope: `site/` (`/` English homepage, `/zh-cn/` Chinese homepage, nav `SiteHeader.astro`, footer `SiteFooter.astro`)
- Method: Playwright headless Chromium 1440×900 / 390×844 full-page and sectioned screenshots + DOM/computed-style extraction + agent-reach Jina Reader text extraction (all measured first-hand this round).

## 1. Reference product teardown (`ampcode.com/home`, measured)

| Dimension | `ampcode.com/home` approach (measured) | Cairn homepage today (measured) | Borrow / skip call |
|---|---|---|---|
| **Overall page rhythm** | 7134px; dark theatre and light editorial zones alternate strictly (dark Hero → light Bento → dark testimonials → light evolution chart → dark principles → light case → dark closing CTA → light footer); a vertical dashed architectural guide grid runs the whole page | 6110px; single warm `--sheet` tone across the whole page except one pure-black "what are you selling" band; no architectural grid | **Borrow**: establish the dark/light rhythm and the page-wide architectural grid (while keeping Cairn's light/dark theme toggle working) |
| **Top nav** | 48px compact bar with hairline bottom rule; left logo + 6 tight links, right search box + Sign In + one high-contrast `Start →` button | 64px bar, no divider, no primary download button, only text links and icons on the right | **Borrow**: compact bar + hairline divider + one high-contrast "Download" CTA on the right |
| **Hero** | Dark immersive background + large animated halo canvas; left big headline (51px light weight, tight tracking) + sub-copy + primary/secondary buttons; **right side shows the real desktop app window inside the first viewport + `Mac / Linux / Windows / iOS / Android` platform switcher pills**; bottom slightly overlapped by the Bento white cards | Left text + isolated black spiral SVG on the right; the real product shot pushed below the fold and clipped in half; single button only | **Borrow**: put the real product surface inside the hero with platform switching (macOS / Linux / Windows / iOS); replace the coarse spiral with an atmospheric glow |
| **Capability matrix** | `Everything Your Agent Should Give You`: sticky left title + **pure-white floating Bento grid** on the right (3×3 for the first rows, last row 2 cells filled, **zero holes**), each cell holding a high-fidelity miniature product UI scene (Orbs, Portals, Spaces, Boxes, Automations, Plugins & Models, Always on the Frontier) | `.points` declares `repeat(3, 1fr)` but only has 4 items, **leaving 2 large dead grey holes in the second row**; `.viz` is 4 crude grey bars | **Borrow**: eliminate the holes (3-col 6-cell or full 2×2), upgrade each cell's miniature into a real interactive product fragment |
| **Product evolution / proof** | "You Aren't Buying a Snapshot" daily bar-chart evolution + "How We Work" dark principle manifesto (21 people / ~90 deploys a day / 4 counter-intuitive principles) | Only static text and 3 phone screenshots on scroll | **Adapt**: never copy Amp's enterprise case studies or invented numbers; use Cairn's real compounding loop (correct → remember → repeat-mistake check → approval gate) and open-source/local principles instead |
| **Testimonial wall & enterprise logos** | Intel / Westpac / Indeed logo strip + big-Twitter-name card carousel + Westpac million-dollar migration case | None (Cairn is still an individual/small-team open-source tool, no public enterprise endorsements) | **Skip**: no fake logos, no fabricated quotes; keep Cairn's honest "who it's for / who it isn't" and the "what are you selling?" band to build real trust |
| **Install & footer** | Dark two-column closing CTA (personal vs enterprise) + 4-column grouped footer (Product / Resources / Guides / Community) + status indicator | Step-3 install code block: `curl -fsSL ...` text **measurably overlaps** the copy button in the corner; footer is a single flat row of 6 links | **Borrow + fix**: fix the code-block `padding-right`/copy-button overlap; upgrade to a grouped multi-column footer (product / docs / guides / community & security) |

## 2. Measured defect list of the current homepage

1. **Hero feels empty**: the right-side 340×340 coarse black spiral SVG carries weak visual weight and is unrelated to the product; the real product window falls below the fold.
2. **Capability grid has holes**: `site/src/components/Home.astro` line ~746 `.points` is a 3-column grid but `copy.ts` only supplies 4 items, leaving 2 bottom-right holes showing bare `--line` background.
3. **Copy button covers text**: the step-3 install `curl -fsSL ...` long command overlaps the `.block .copy` button on the right.
4. **Low-fidelity miniatures**: `.viz` `.chip` elements are too crude and lack real product texture.
5. **Weak contrast and structure**: no theatre-style dark/light alternation, no architectural guides, no closing conversion rhythm; the footer's information architecture is flat.

## 3. Constraints and existing mechanisms that must survive (measured)

- **Full zh/en parity**: `/` (en) and `/zh-cn/` (zh-CN); keep automatic language redirect and UTM/hash passthrough (`integration/test/site-search.test.ts`).
- **Light/dark themes**: keep `starlight-theme` local storage and the corner toggle.
- **Claim gate**: `scripts/claim-proof-gate.mjs` verifies every item in the `points` block of `site/src/components/copy.ts` carries a valid `claim: '...'` matching `docs/claims.json` anchors.
- **GEO honesty gate**: `scripts/geo/quality-gate.mjs` forbids claiming Cairn Cloud is live or claiming npx-only positioning.
- **Cloudflare Web Analytics**: keep the single deferred `CloudflareBeacon.astro` script.

## 4. Candidate directions (grayscale prototype for ian to pick)

1. **Direction 1 (recommended ★): dark theatre + floating cards** — replicate and surpass Amp's dark/light theatre rhythm, real-machine platform switching inside the hero, overlapping 6-cell floating Bento and dark principle manifesto, while keeping Cairn's honest open-source/local positioning and dual themes.
2. **Direction 2: warm-paper workbench** — keep Cairn's warm-paper light base, merge "describe → worktree → decide" into a switchable 3-step interactive workbench inside the hero, mid-page 2×2 large-format capability cards + horizontal evolution flow, overall tighter.
3. **Direction 3: engineering deep-scroll** — a persistent asymmetric 30% index / 70% content manual grid across the whole page, with a "compounding task loop chart" and horizontal divided capability table for engineer-order aesthetics.

## 5. Code surface touched

- `site/src/components/Home.astro`
- `site/src/components/copy.ts`
- `site/src/components/SiteHeader.astro`
- `site/src/components/SiteFooter.astro`
- `site/src/styles/tokens.css`
- `site/src/styles/base.css`
- Update `docs/claims.json` only if anchor copy changes; add homepage regression tests as needed.

## 6. Chosen direction (ian's call)

ian picked Direction 2 (warm-paper workbench). His words, translated from Chinese: "I pick 2 — and why would we use real product screenshots? Going past what we actually have would just be ugly. The goal is to be 100x more refined than Amp."

Implementation strategy: warm-paper editorial aesthetics + architectural dashed guide grid across the whole page + 100% bespoke high-precision miniature interactive UI scenes (no raw `.webp` product screenshots), covering zh/en, light/dark themes, and desktop/mobile.
