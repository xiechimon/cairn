# Data and storage

## Authoritative state

`apps/server` uses SQLite through Drizzle. The schema is the source of truth for low-frequency product state: teams, projects, tasks, schedules, messages, machines, credentials metadata, memory metadata and operational records. Runtime secrets or tokens are stored only in the designated secret storage paths, never in ordinary text fields.

Schema changes must be real migrations:

1. edit the Drizzle schema,
2. run the package's `db:generate`,
3. inspect the generated migration,
4. run `db:check` or the repository-level migration validation before landing.

Do not edit applied migrations to hide drift. If production needs a repair, use the explicit operational migration-repair path and document the reason in the change.

## Data home

A self-hosted control plane keeps its mutable product data under its Cairn data directory (normally `~/.cairn` on the server host). Treat that directory as private machine state:

- database files and migration metadata,
- uploaded files and deliverables,
- runtime/session artifacts needed for resume,
- OAuth tokens and other secrets,
- service logs and diagnostic state.

Backups are operational requirements, not optional artifacts. Use `docs/ops-db-backup.md` and `scripts/ops/backup-server-db.sh`; restore behavior is exercised by the restore-drill scripts.

## Streams and transcripts

Agent output is high-volume and often incremental. The server and runner use structured records rather than scraping terminal text whenever the runtime exposes structured events. Persist enough session metadata to support reconnect, resume, auditing and user-facing paging, but do not copy entire transcripts into relational rows unless the product query needs them there.

When adding a stream event, define its ownership clearly:

- server-owned status transitions belong in server state,
- runtime-owned output belongs in runtime/session records,
- UI projection belongs in web selectors and must not become a third source of truth.

## Attachments and deliverables

User files, generated artifacts and task outputs are binary/data artifacts. Store them through the existing upload/deliverable paths, with size/type validation at the API boundary. A link in a transcript is a reference to stored content, not the content itself.

## Memory

Coordinator memory is product data with retention and privacy implications. Keep memory entries inspectable in the UI, scoped to the correct project/team context, and out of worker prompts unless deliberately injected by the context-building path. Memory writes are not a bypass around user intent: a worker should not silently mutate long-term memory as a side effect of code execution.

## External effects

Git pushes, PR edits, messages, emails, webhook calls and deployment actions are external effects. Record enough local state to make retries idempotent and user-visible. Prefer explicit user/system action records over hidden fire-and-forget calls.
