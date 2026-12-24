# t3-relay

Standalone Chrome / Helium CDP browser relay written in **Blood** (`github.com/anomalyco/blood`) with a companion MV3 extension.

Brings back the explicit, rock-solid port+token CLI workflow (`t3-relay -p 9224 --token ...`) with zero Node/Bun runtime dependencies, compiling to an ~880 KB native binary.

## Quick Start

```sh
# 1. Build & install the native binary (~/.local/bin/t3-relay) and MV3 extension (~/.t3-relay/extension)
make install

# 2. Load the extension in Chrome or Helium:
#    Open chrome://extensions -> Developer mode -> "Load unpacked" -> ~/.t3-relay/extension

# 3. Start the relay (defaults to 127.0.0.1:9224)
t3-relay -p 9224
# Or require a shared secret (mirror the token in the extension's Options page):
t3-relay -p 9224 --token your-secret-token
```

Once the extension badge turns **`on`**, any CDP client (Puppeteer, Playwright, T3 Code, etc.) can connect to `http://127.0.0.1:9224` (`ws://127.0.0.1:9224/cdp`).

## CLI Usage

```text
t3-relay [serve] [-p PORT] [--token SECRET] [--no-group] [--group-title TITLE] [--group-color COLOR] [-v|--verbose]
t3-relay install [--dir PATH]
t3-relay status [-p PORT] [--json]
t3-relay tabs [-p PORT] [--json]
t3-relay stop [-p PORT]
```

| Command | Description |
|---|---|
| `t3-relay` / `t3-relay serve` | Listen on `127.0.0.1:<port>` (default `9224`). Adopts an already-running relay on the same port instead of failing on `EADDRINUSE`. |
| `t3-relay install [--dir PATH]` | Write the bundled MV3 extension files (`manifest.json`, `background.js`, `options.html`, `options.js`) to `~/.t3-relay/extension` or `PATH`. |
| `t3-relay status [-p PORT] [--json]` | Probe `/json/version` and `/health` and report connection status, browser version, eligible tab count, and CDP URL. |
| `t3-relay tabs [-p PORT] [--json]` | List eligible open browser tabs exposed by `/json/list`. |
| `t3-relay stop [-p PORT]` | Verify the loopback relay is running on `PORT`, signal its recorded PID (`~/.t3-relay/relay-<port>.pid`) with `SIGTERM`, and wait for clean shutdown. |

Environment fallbacks: `T3_RELAY_PORT`, `T3_RELAY_TOKEN` (explicit CLI flags take precedence).

## Architecture

Zero external dependencies — built directly on Blood's standard library (`std.sys.Net`, `std.sys.Poll`, `std.sys.Signals`, `std.sys.Clock`, `std.crypto`, `std.json`, `std.sys.Fs`):

- `src/protocol.blood` — Extension <-> relay and CDP JSON wire codecs with raw JSON passthrough (`std.json.Cursor`) so large screenshots avoid AST allocation.
- `src/ws.blood` — HTTP/1.1 head parser, percent-decoding query parser, constant-time token verification (`std.crypto.ct_eq`), and RFC 6455 server framing (up to 256 MiB payloads, fragmentation, control frames, strict client masking).
- `src/bridge.blood` — Pure synchronous multiplexing CDP bridge (`RelayBridge`): emulates the browser target and `Target.*` tab -> page hierarchy, routes OOPIF/worker child sessions verbatim, refuses `Browser.close`, enforces 20s RPC timeouts, and serializes per-window tab grouping (`T3.claimTarget` / `OMP.claimTarget` / `Target.createTarget`).
- `src/server.blood` — Single-threaded non-blocking `std.sys.Poll` (kqueue/epoll) server, 30s WebSocket keepalive pings, `SIGPIPE` immunity, `SIGINT`/`SIGTERM` teardown, PID file management, and loopback HTTP probe client.
- `src/assets.blood` — Embedded MV3 extension assets synced from `extension/` via `scripts/sync-assets.py`.
- `extension/` — Plain-JS MV3 extension for Chrome and Helium with live connection status pill and reconnect control in Options.

## Security Model

- Binds strictly to loopback (`127.0.0.1`).
- `/cdp` rejects **any** `Origin` header (`403`) so web pages cannot drive the relay.
- `/ext` rejects non-`chrome-extension://` `Origin` headers (`403`) and verifies `?token=` in constant time (`std.crypto.ct_eq`, `401` on mismatch) when `--token` is configured.
- Secret tokens are never written to stdout, stderr, or verbose logs.
- `chrome://`, `devtools://`, `edge://`, `view-source:`, `chrome-extension://`, `chrome-untrusted://`, and `chrome-search:` tabs are never exposed or attached.

## Development & Verification

```sh
make sync-assets   # Regenerate src/assets.blood after editing extension/
make check         # blood check
make lint          # blood lint
make test          # blood test (28 unit/parity/asset-sync tests)
make smoke         # Release build + live TCP/HTTP/WS/2MiB screenshot E2E suite
```
