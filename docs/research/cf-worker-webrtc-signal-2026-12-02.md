# Cloudflare Worker WebSocket Hibernation Signaling Relay — Prior Art (2026-12-02)

Primary-source comparison for running Cairn's public WebRTC signaling relay on Cloudflare Workers Free plan using SQLite-backed Durable Objects and the WebSocket Hibernation API.

| Source | How it handles long-lived WebSocket rooms | Trade-offs | Link | Status |
|---|---|---|---|---|
| Cloudflare Durable Objects WebSocket Hibernation API | `ctx.acceptWebSocket(server)` + `ws.serializeAttachment(meta)` + `ctx.getWebSockets()`; idle DOs evict from memory at 0 GB-s duration while keeping client TCP/TLS open; `setWebSocketAutoResponse` answers static ping/pong without waking the DO | Requires SQLite-backed DO class (`new_sqlite_classes`) on Free plan; `serializeAttachment` limited to 16,384 bytes per socket; outgoing WebSockets cannot hibernate | [CF DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) | Measured (docs) |
| Cloudflare Workers & DO Free Tier Limits | Worker: 100,000 req/day, 10 ms CPU/HTTP request. SQLite DO: 100,000 req/day (WS incoming frames metered 20:1, outgoing frames 0, auto-response 0), 13,000 GB-s/day (billed at 128 MB/active isolate = 104,000 active DO-s/day), 5M SQL row reads/day, 100k SQL row writes/day, 5 GB account storage (1 GB/DO) | Exceeding any daily Free limit errors until 00:00 UTC reset; per-message SQL writes quickly exhaust 100k writes/day if not avoided | [CF DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [CF DO Limits](https://developers.cloudflare.com/durable-objects/platform/limits/) | Measured (docs) |
| Cairn built-in HTTP+SSE signaling (`WebRtcSignalService`) | In-memory `peersById` map on the Cairn host server (`/api/remote/signal/{ticket,events,messages,send,peer}`) | Zero external dependencies, works offline/LAN/Tailscale, but requires host port reachability for direct internet connections | `apps/server/src/services/webrtc-signal.ts` | Measured (source) |
| Cairn `connect-do-prototype` (`docs/design/connect-do-prototype.md`) | Single SQLite-backed DO with `acceptWebSocket`, attachment metadata, 64 KiB frame cap, 120 msg/min rate window, fixed 1 h socket expiry, and eviction-safe state | Designed for general proxying with host/client bearer headers (unavailable to browser `new WebSocket`); WebRTC signaling needs room capability tokens in query/header and zero SQL writes per message | `docs/design/connect-do-prototype.md` | Measured (docs) |

## Pattern Fit & Concrete Recommendation

- **Pattern**: One SQLite-backed `SignalRoom` Durable Object per `environmentId` (`env.SIGNAL_ROOM.idFromName(roomId)`), accepting WebSockets with `this.ctx.acceptWebSocket(server)`, storing peer metadata (`peerId`, `role`, `protocolVersion`, `expiresAt`, `clientTag`, fixed-window rate counters) via `ws.serializeAttachment(...)`, and persisting only the SHA-256 hash of the room capability token (`room_meta.secret_hash`) in DO SQLite once at room creation (**1 SQL write per room**, **0 SQL writes per relayed SDP/ICE message**).
- **Keepalive**: Register `setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'))` in `SignalRoom` constructor so idle keepalives cost 0 DO requests and 0 GB-s duration.
- **Code areas touched**:
  - `workers/signal-relay/wrangler.toml`, `workers/signal-relay/src/index.ts`, `workers/signal-relay/signal-relay.test.ts`, `workers/signal-relay/benchmark.ts`
  - `packages/shared/src/protocol/webrtc-signal.ts` (optional `signalToken` field on config/ticket schemas)
  - `apps/server/src/services/webrtc-signal.ts` (HMAC-derived `signalToken` when `CAIRN_SIGNAL_URL` uses `ws://`/`wss://`)
  - `apps/web/src/lib/webrtc-session.ts`, `apps/web/src/routes/remote-access-page.tsx`, `apps/web/src/resources/remote-host.ts` (WebSocket signaling transport alongside existing HTTP+SSE path)
