# Fallback model chain in Settings — prior art, 2026-11-30

Tag convention: `实测` (run or read first-hand this round), `推断` (derived, recheckable), `猜测` (unverified).

## The question

Cairn's routing rule already stores an ordered `fallbackModels` list, and the server walks it when a model is rate-limited, out of quota, gone, or failing auth (`apps/server/src/services/model-fallback.ts`, `planModelFallback`). The list can only be written through `PATCH /api/teams/:id/routing-rules/:use`. The owner asked for a Settings control that shows and edits that order. The screen is an existing one; the job is to find the smallest control that makes the order visible and editable without adding a second store.

## What the reference does (`实测`)

`docs/design/references/settings/amp-model-routing.jpg` (Amp → Model Routing) is a wiring diagram: each mode (Low, Medium, High, Ultra) is a compact card naming its model, and curves join each card to the provider that serves it; an unavailable mode is dashed and carries the reason. The useful parts for this change are the per-use model row and the compact picker, not the curves.

Cairn already has the same wiring diagram on the same page (`RoutingGraph`, `components/settings/routing-graph.tsx`), so the diagram is not duplicated. The missing piece is the order behind a row.

## Options considered

| Option | What it looks like | Why not |
|---|---|---|
| A new "Fallback models" settings section | A card of ordered model rows below the routing graph | It separates the list from the model it backs, and adds a section for one control (C30, V35). |
| Reuse the graph nodes as editors | A picker inside every job node in the wiring diagram | The diagram is read-only today; making it editable changes a surface the owner did not ask to change, and project nodes have no rule of their own. |
| A compact chip strip under the model picker | `if unavailable: Model A → Model B +` | Horizontal drag reorder has no existing Cairn pattern; the ordered vertical list already exists (`SortableList` in `frequency-models-card.tsx`), and 390 px would crowd the strip. |
| A subordinate row under the rule's model row, using `SettingsRow` + `SortableList` | Label "If unavailable, use", numbered model pickers, one add control | Chosen: reuses the settings row, the existing picker, and the tested pointer + keyboard reorder; hides entirely with one provider (C25). |

## Decision

- Render the editor only when the team has at least two usable providers or a chain is already saved. One provider keeps today's screen.
- Store the same `fallbackModels` field the server already reads. No new setting key, no second config store, no server change.
- Save the whole ordered list through the existing PATCH. The page already invalidates `routing-settings`; the next read is the source of truth.
- Use `SortableList` (pointer drag and Space + arrows) and `ModelPicker` (provider-named picker) rather than new primitives.
- Removing the last entry saves an empty list, which the server reads as "no backup"; a missing list keeps the server's existing derived chain.

## What this does not borrow

Amp's wiring curves, its mode cards, and its unavailable-mode dial belong to the read-only graph. This change keeps the graph unchanged and adds only the order editor below the model row.
