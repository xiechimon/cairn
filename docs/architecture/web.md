# Web and client architecture

`apps/web` is the shared user interface for browser/PWA and the desktop shell. It is a React SPA backed by the server API and realtime invalidation; it is not a separate product with its own business state.

## Loading model

The client starts from the bootstrap API where possible, then uses TanStack Query and realtime events to refresh focused data. Heavy panels and visualizations should lazy-load. Do not add full-page spinners for transitions that can preserve the current shell.

State ownership:

- server responses are the source of truth,
- query cache is a client cache,
- local component state is only for interaction in progress,
- URL state identifies the selected surface/resource when navigation should be shareable.

## Major surfaces

- Coordinator home/chat (`src/chief`, board conversation surfaces),
- projects, tasks and task detail (`src/board`, `src/detail`, `src/runs`),
- right-hand panels for tasks, artifacts, computers and memory,
- settings/resources/integrations (`src/settings`, `src/resources`),
- first-run/onboarding,
- tray and desktop-specific shells.

The active UI design reference is `apps/web/DESIGN.md`; surface-specific rules live in `apps/web/design/surfaces/`, and the vocabulary is `apps/web/design/vocabulary.json`. Run `node scripts/design-rules-for.mjs <paths>` before changing UI files.

## Desktop relation

`apps/desktop` is a shell/integration layer around the same web product. Desktop-specific behavior belongs there only when it truly requires native integration (window/menu/tray/update behavior). Do not fork product UI logic into the desktop app.

## Performance and accessibility

Performance is part of the surface contract. Keep the initial bundle small, lazy-load heavy viewers, avoid layout shift, and preserve typing responsiveness. Accessibility is not a post-pass: semantic controls, focus visibility, keyboard paths, target size and reduced-motion behavior are required when the component is built.

Visual acceptance uses real rendered pixels. Unit tests and computed-style assertions can support that, but they do not replace before/after screenshots for visual changes.
