# Default Public Signal Relay (`wss://signal.xmon.me`) — plan, 2026-12-03

## Boundaries

| # | In scope | Out of scope | Files | Red test |
|---|---|---|---|---|
| 1 | Bind `workers/signal-relay/wrangler.toml` to the `signal.xmon.me` custom domain and default `loadConfig()` to `wss://signal.xmon.me` with `stun:stun.cloudflare.com:3478` when `CAIRN_SIGNAL_URL` is unset, while treating `""`, `"off"`, or `"none"` as explicit private-only opt-out; update living configuration/privacy docs and product surface registry | Adding UI switches or TURN relays, altering `bootServer()` unit-test defaults, modifying the WebSocket relay wire protocol or room token derivation | `workers/signal-relay/wrangler.toml`, `apps/server/src/config.ts`, `docs/configuration.md`, `docs/privacy.md`, `scripts/product-surface-registry.json`, `apps/server/test/webrtc-signal.test.ts` | `apps/server/test/webrtc-signal.test.ts` |

## User scenario

Someone who installs Cairn today launches the desktop app, CLI, or Docker server without configuring Tailscale, port forwarding, or any environment variables. By default, `loadConfig()` configures `signalUrl: 'wss://signal.xmon.me'` and `webrtcIceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }]`, matching the out-of-the-box feedback relay pattern (`feedback.xmon.me`). On boot, Cairn opens an outbound hibernating WebSocket room on `wss://signal.xmon.me/ws` authenticated with a server-derived HMAC token so the owner can immediately scan or copy a zero-LAN pairing link from Settings -> Remote Access. Operators who want strictly local/offline operation set `CAIRN_SIGNAL_URL=""` (or `off`/`none`), which sets `signalUrl: null` and keeps `webrtcIceServers: []` (`private` route mode) unless `CAIRN_WEBRTC_ICE_SERVERS` is explicitly configured; typos or unsupported URL schemes still fail schema validation on boot.

## Edge cases

| Edge case | What the user sees | Proving test | Slice/Status |
|---|---|---|---|
| Neither `CAIRN_SIGNAL_URL` nor `CAIRN_WEBRTC_ICE_SERVERS` is set in the environment | `loadConfig()` defaults to `signalUrl: 'wss://signal.xmon.me'` and `webrtcIceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }]`, enabling zero-config remote access on boot | `apps/server/test/webrtc-signal.test.ts` | this change |
| `CAIRN_SIGNAL_URL` is explicitly cleared (`""`, `"off"`, or `"none"`) with `CAIRN_WEBRTC_ICE_SERVERS` unset | `loadConfig()` sets `signalUrl: null` and `webrtcIceServers: []` so Cairn stays in `private` mode without contacting Cloudflare signaling or STUN | `apps/server/test/webrtc-signal.test.ts` | this change |
| Operator sets a custom `CAIRN_SIGNAL_URL` (with trailing slash) and optionally clears `CAIRN_WEBRTC_ICE_SERVERS=off` | `loadConfig()` trims trailing slashes on the custom signal URL and respects explicit ICE opt-out (`[]`) or custom ICE URLs without overwriting them with Cloudflare STUN | `apps/server/test/webrtc-signal.test.ts` | this change |
| Operator sets an invalid `CAIRN_SIGNAL_URL` scheme (e.g. `ftp://invalid`) | `loadConfig()` throws a validation error on startup instead of silently falling back | `apps/server/test/webrtc-signal.test.ts` | this change |
