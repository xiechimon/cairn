# HTML/React Preview Sandbox Architecture — W25-A Research (2026-12-08)

Scope: diagnose the *existing* Cairn preview path and decide the architecture **before** touching UI layout. Evidence labels follow repo convention: **实测** (read/run hands-on this round), **推断** (derived from 实测, re-checkable), **猜测** (unverified). This is a research note, not a landing decision; the gates that consume it are `oar-preview-sandbox-gate4.test.ts`, `oar-diff-50files-gate5.test.ts`, and `scripts/check-web-perf-gate7.mjs`.

## 1. What Cairn actually ships today (实测)

Four code paths matter, and they are **not** the same path:

| Path | srcdoc builder | iframe sandbox | Shims / bridges | Error forwarding |
|---|---|---|---|---|
| Board HTML artifact (`apps/web/src/board/artifact/file-artifact.tsx:286-287`) | `withPreviewCsp()` then `designSrcdoc()` | `FRAME_SANDBOX = 'allow-scripts allow-forms allow-downloads'` (`design-frame.tsx:29`, used at `:209`) | `buildPreviewSandboxShim` + comment bridge + snapshot bridge (`srcdoc.ts:25-30`) | `postMessage` bridges for snapshot/comment; no `window.onerror` hook |
| Board page artifact (`page-artifact.tsx:119`) | `designSrcdoc(html)` only | same `DesignFrame` | same shims | same |
| OAR deliverable preview (`apps/web/src/oar/inspector-preview-panel.tsx:106-123, 267-273`) | **`withPreviewCsp()` only** | `PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-downloads'` (`:54`, used at `:270`) | **none** | **none** |
| Desktop page capture (`apps/desktop/src/page-capture-window.ts:47`) | HTTP header `PAGE_PREVIEW_CSP` | separate capture window | n/a | n/a |

CSP itself (`packages/shared/src/brand.ts:80`):

```
default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:;
font-src data:; media-src data:; base-uri 'none'; form-action 'none';
frame-src 'none'
```

`srcdoc.ts:8` derives `UNVERSIONED_HTML_CSP = PAGE_PREVIEW_CSP + "; script-src 'unsafe-inline'"`, and `withPreviewCsp()` **prepends a `<meta http-equiv=Content-Security-Policy>`** right after an optional BOM/doctype (`srcdoc.ts:10-17`). `srcdoc-csp.test.ts:18-60` already proves the meta cannot be defeated by a fake `<head>` in the payload and that the policy text is unchanged.

`inspector-preview-panel.tsx:73-98` adds a second, static gate: `findExternalResources()` rejects any version whose HTML references `https?:` / protocol-relative `src|href|poster`, `url(...)`, or `@import`, and renders an honest "external resource blocked" state (`:252-260`) instead of an iframe.

**Consequence (实测):** the security boundary is a *two-layer* one — opaque origin via sandbox + `default-src 'none'` via meta CSP, with a regex prefilter for CDN references. The two layers are independent: the prefilter is bypassable by obfuscation, and the CSP is the real gate. Neither layer forwards runtime errors today.

## 2. Prior art (read-only source/docs, 实测 for source text; product behavior 猜测 where not operated)

| Prior art | Origin isolation | Network policy | TSX/ESM | Errors / console | State |
|---|---|---|---|---|---|
| **Sandpack** (`codesandbox/sandpack@0a5a9ef`, `sandpack-client/src/client.ts`) | Sets `allow-forms allow-modals allow-popups allow-presentation allow-same-origin allow-scripts` — **deliberately same-origin *to its own subdomain***; security comes from `{version}-sandpack.codesandbox.io` (official "hosting the bundler": different subdomain, no host cookies) | bundler domain owns its policy | in-browser bundler: packager + Babel/esbuild in Web Workers + import graph | `IFrameProtocol` postMessage → `useSandpackConsole()`; `errors[]` + error overlay | `updateSandbox()` file-diff hot update, state preserved |
| **CodeSandbox cloud** | Firecracker microVM per sandbox, preview via token-protected URL | network boundary is VPC/egress, **not** CSP by default | real Node/npm + Vite/Next | terminal/SDK stream | real dev-server HMR |
| **Claude Artifacts** (Anthropic interview via Simon Willison 2024-08-28; third-party CSP capture) | `allow-scripts`, `allow-modals`, **no `allow-same-origin`**; full-site process isolation | strict CSP, `connect-src` reduced to pyodide CDN only; `frame-ancestors` allowlist | `react-runner` runtime JSX; CDN allowlist | not publicly specified | regenerate = fresh render |
| **t3code** (`pingdotgg/t3code`, audited at `6d450a4` per [DeepSeekBot's 2026-11-07 report](https://github.com/gleke/DeepSeekBot/blob/main/docs/research/2026-11-07-t3-code-genui.md); local repo audit also at `6577c6b`/`8e6a73230`) | HTML asset header `sandbox allow-scripts allow-forms allow-popups allow-downloads`; web iframe `allow-scripts allow-forms` — **no `allow-same-origin`** → opaque origin | **no `default-src`/`connect-src`** in that header: origin-isolated but *network-open*; actual egress control lives in a separate headless-Chromium preview path (SOCKS, loopback deny, DNS-rebinding recheck) | none — model supplies self-contained HTML | structured `consoleMessages` returned by `html_preview` | no HMR, `html_render` non-idempotent, no update-by-ID |

The repo-local t3code notes corroborate the source-attribution and commit pinning discipline (`docs/research/t3code-devices-and-scope-2026-11-06.md`, `docs/research/serif-typography-2026-11-08.md`), and `docs/research/file-preview-reference-2026-11-11.md` covers the artifact-preview line. No general React/TSX sandbox exists in t3code public source — only the HTML visual-reply path. **猜测** (low confidence, not relied on): Anthropic console-forwarding internals.

## 3. Edge-case diagnosis against Cairn's code

### 3.1 Origin isolation — currently strong (实测 + 推断)
`allow-scripts allow-forms allow-downloads` with **no** `allow-same-origin` gives an opaque origin. Therefore `window.parent.document`, `window.top.localStorage`, `document.cookie`, `indexedDB` and `frameElement` access from inside the preview must throw or see null/empty. Adding `allow-same-origin` **on the app's own origin** would make `allow-scripts + allow-same-origin` an escapable combination (the iframe can remove its own sandbox and reload); Sandpack only gets away with it because the iframe lives on a different subdomain. **Recommendation: never add `allow-same-origin` to `FRAME_SANDBOX` / `PREVIEW_SANDBOX` while the doc is `srcdoc` on the app origin.** If a future bundler needs it, it must move to a dedicated preview subdomain that sets no cookies.

### 3.2 Strict CSP — currently adequate for egress, but meta-only (实测)
`default-src 'none'` implicitly covers `connect-src` and `worker-src`, so `fetch`, `XMLHttpRequest`, `WebSocket` and `new Worker()` are blocked; `img-src data: blob:` blocks remote-image CSS exfil, `base-uri 'none'` blocks `<base>` hijack, `frame-src 'none'` blocks nested frames, `form-action 'none'` blocks form posts. `script-src 'unsafe-inline'` is intentional (model HTML uses inline scripts) and means **script-src is not a defense**; the defense is opaque origin + `connect-src 'none'` (inherited).
Gaps worth fixing later, in priority order:
1. **Meta vs header (实测 + 推断):** a `<meta>` CSP cannot express `frame-ancestors` or `sandbox`, and applies only from parse time onward. Serving the artifact from a route with a real `Content-Security-Policy` response header would close that gap and match desktop's header path. Keep the meta as defense-in-depth for `srcdoc` (headers cannot be set on `srcdoc`).
2. **Regex prefilter is not a boundary (实测):** `findExternalResources()` misses obfuscated URLs and `javascript:`/`data:` script tricks; keep it as a *user-facing honesty message only*, never as the security claim. The CSP test in Gate 4 asserts runtime behavior instead.
3. **`allow-downloads` (实测):** permits programmatic downloads. Remove it unless a deliverable actually needs it; t3code keeps `allow-popups allow-downloads` on its *asset header* but its element-level iframe uses only `allow-scripts allow-forms`.

### 3.3 TSX/ESM module resolution — the real missing feature (实测)
`OarTsxArtifactVersion.compiledHtml` (`inspector-preview-panel.tsx:17-25`) is described as "compiled bundle output produced by the in-browser TSX worker", but the panel simply treats it as HTML (`:107`). There is no import-map, no Babel react-runner, no blob-URL module loader in the repo. Bare imports (`import React from 'react'`) and relative `.tsx` imports will fail at runtime with `TypeError: Failed to resolve module specifier`, and the panel has **no listener** to show that error — it renders a blank iframe (a literal blank screen). Two viable routes, both *research conclusions*, not code changes:
- **Route A (推荐, minimal):** keep compilation server/worker-side into a *single self-contained HTML* (inline scripts/styles, data-URI images), mirroring t3code's contract. Cheapest, smallest attack surface, deterministic for historical versions.
- **Route B (only if npm deps are required):** Sandpack-style in-browser bundler on a separate preview subdomain. Higher cost and needs `allow-same-origin` on *that other origin* plus egress control; not justified by the current artifact model. **推断** from Sandpack's own security note.

### 3.4 Console / runtime error forwarding — currently absent (实测)
Neither `designSrcdoc`'s shims (`preview-guards.ts:1-129`) nor the OAR panel install `window.onerror` / `unhandledrejection` / console wrappers. The only outbound messages are link-open (`preview-guards.ts:124`) and snapshot/comment bridges in the board path. Gate 4 must therefore prove isolation *by probing from inside* and reporting results via `postMessage`, rather than relying on any existing channel. **推荐** follow t3code's split: a diagnostics channel returning `{consoleMessages, contentHeight, status}`校验-and-forward with `event.source === iframe.contentWindow` (opaque origin makes `event.origin` useless) and a schema check on the parent side.

### 3.5 Viewport sizing (实测)
`design-frame.tsx:21-25, 54-93` computes presets (desktop=null, tablet 820×1180, mobile 390×844) and `fitScale`, with `ResizeObserver` (`:41-52`) and pinch zoom. That is a *frame transform*, not content-height feedback. t3code's lesson: for cross-origin content, measure `documentElement` with `ResizeObserver` and postMessage the height; never use `MutationObserver`, cap the height, and **reject `100vh`/`height:100%` layouts** to avoid a resize feedback loop. Cairn's OAR panel currently gives the iframe `size-full` (`inspector-preview-panel.tsx:272`), so content-height feedback is simply absent — acceptable for now, but any "fit to content" feature must add the loop guard.

### 3.6 HMR / state reset (实测)
There is no HMR in either preview path. Each version switch sets a new `srcDoc` on the *same* iframe (`inspector-preview-panel.tsx:267-273`), so a JS `setTimeout`, mutation observer or global from the previous version can survive a version switch. **推荐:** key the iframe by `version.id` (React `key`) so each switch is a fresh document; this also matches t3code's non-idempotent, no-update-by-ID model and the "regenerate = fresh preview" expectation. Adding HMR later must be an explicit opt-in with a real use case, not a default.

### 3.7 Secret / cookie / localStorage exfiltration (实测 + 推断)
Four layers, in order of what fails first:
1. Opaque origin (no `allow-same-origin`) → no host cookies/storage/IndexedDB. The board shim (`preview-guards.ts:16-25`) *replaces* blocked `localStorage`/`sessionStorage` with an in-memory fake; Gate 4 must assert the fake never returns the host's planted secret.
2. `default-src 'none'` → `connect-src 'none'` → fetch/XHR/WebSocket cannot leave the frame. **This is the anti-exfil layer**, and it is why `script-src 'unsafe-inline'` is tolerable.
3. `findExternalResources()` prefilter blocks obvious CDN references and produces an honest error (not a security boundary).
4. Network egress controls (t3code's SOCKS/private-range check, microVM VPC) — **not present in Cairn's browser-only path**. If a future preview runs a server, this becomes mandatory; a CSP alone is not a network firewall.

Also close the quieter channels: CSS attribute-selector exfil is already blocked by `img-src data: blob:` (no remote `url()`), and form posts by `form-action 'none'`.

## 4. Prioritized architecture recommendation (decision input, not an implementation)

| P | Action | Why | Where |
|---|---|---|---|
| P0 | Keep `allow-scripts allow-forms [allow-downloads?]`, **never `allow-same-origin`**; keep `default-src 'none'` meta on every `srcdoc` | The two working defense layers; Gate 4 becomes a regression test instead of a hope | `design-frame.tsx:29`, `inspector-preview-panel.tsx:54`, `srcdoc.ts:8` |
| P0 | Add the Gate 4 adversarial Chromium test and Gate 5/7 harnesses in this lane | Red-before-green evidence; visual sweeps cannot prove isolation or performance | this worktree's three tests/scripts |
| P1 | Give the OAR iframe a `key={version.id}` and add `onerror`/`unhandledrejection` → `postMessage` diagnostics with `event.source` validation | Kills state bleed and blank screens; enables honest error UI | `inspector-preview-panel.tsx:262-275` |
| P1 | Serve real CSP **headers** on any future artifact route; keep meta for `srcdoc` | `frame-ancestors`/`sandbox` cannot be expressed in meta | server route + desktop path |
| P2 | Pick Route A (self-contained compiled HTML) for TSX unless npm deps are a demonstrated requirement | Avoids a bundler, avoids the same-origin escape, keeps historical versions reproducible | TSX worker output contract |
| P2 | Drop `allow-downloads` unless a deliverable needs it; add content-height feedback with loop guard only when asked | Smallest viable sandbox surface | `FRAME_SANDBOX` / `PREVIEW_SANDBOX` |
| P3 | Only for npm/back-end previews: dedicated preview subdomain + egress allowlist + cookie-free domain + tokenized URL | Sandpack/CodeSandbox class of solution; real cost and new attack surface | future architecture ADR |

## 5. Evidence gaps / honest limits
- Prior-art product behavior for Claude Artifacts console internals and Sandpack's current default tokens beyond the pinned `client.ts` is third-party/older text; **猜测** and not used as a design basis.
- t3code was **not** operated hands-on in this lane (its UI was audited in earlier sessions per local docs); only source/docs read this round are cited as 实测.
- No production model/LLM was asked to produce an adversarial preview; Gate 4 payloads are hand-authored and exercise the *mechanism*, not a specific attacker's creativity.
- Historical-session determinism (Gate 4's other half) is out of scope here; it remains unproven in `docs/design/oar-vnext-architecture-and-plan.md:425`.
