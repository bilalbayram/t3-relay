# t3-relay

Standalone Chrome / Helium CDP browser relay, native browser CLI, and stdio MCP server written in **Blood** (`github.com/anomalyco/blood`) with a companion MV3 extension.

Zero Node/Bun/Puppeteer runtime dependencies — compiles to a single ~1 MB native binary.

## Quick Start

```sh
# 1. Build & install the native binary (~/.local/bin/t3-relay) and MV3 extension (~/.t3-relay/extension)
make install

# 2. Load the extension in Chrome or Helium:
#    Open chrome://extensions -> Developer mode -> "Load unpacked" -> ~/.t3-relay/extension

# 3. Optional: save default port/token once (`~/.t3-relay/config.json`, chmod 600)
#    so agents auto-start t3-relay with your settings automatically:
t3-relay config set -p 9224 --token your-secret-token

# 4. Agents using `t3-relay mcp` or any CLI command (`t3-relay tabs`, `eval`, `screenshot`, ...)
#    will automatically start the background daemon if it isn't running yet!
#    Or start/manage it explicitly:
t3-relay ensure
#    Optional (macOS): keep t3-relay running automatically on login via launchd
t3-relay service install -p 9224 --token your-secret-token
```

Once the extension badge turns **`on`**, any CDP client (`ws://127.0.0.1:9224/cdp`), native `t3-relay` CLI command, or MCP-enabled coding agent (`t3-relay mcp`) can inspect and drive your logged-in tabs.

## CLI Usage

### Server & Lifecycle

```text
t3-relay [serve] [-p PORT] [--token SECRET] [--group] [--allow-focus] [-v|--verbose]
t3-relay start [-p PORT] [--token SECRET] [--group] [--allow-focus] [-v|--verbose]
t3-relay ensure [-p PORT] [--token SECRET] [--wait MS]
t3-relay stop [-p PORT]
t3-relay status [-p PORT] [--json]
t3-relay doctor [-p PORT] [--json]
t3-relay tabs [-p PORT] [--json]
t3-relay config <show|set> [-p PORT] [--token SECRET] [--group] [--allow-focus]
t3-relay install [--dir PATH]
t3-relay service <install|uninstall|status> [-p PORT] [--token SECRET] [--group] [--allow-focus]
```

### Direct Browser & MCP Commands (Zero Node/Puppeteer)

```text
t3-relay open <url> [--foreground] [-p PORT] [--json]
t3-relay close <target> [-p PORT]
t3-relay activate <target> [--no-focus] [-p PORT]
t3-relay navigate <target> <url> [-p PORT]
t3-relay eval <target> <js> [-p PORT] [--await]
t3-relay screenshot <target> [-o PATH] [--jpeg] [--full-page] [-p PORT]
t3-relay snapshot <target> [-p PORT]
t3-relay click <target> <selector> [--scroll] [--focus] [-p PORT]
t3-relay type <target> <selector> <text> [--append] [--scroll] [--focus] [-p PORT]
t3-relay mcp [-p PORT]
```

`<target>` accepts `PAGE<id>`, a bare numeric tab id, `"active"`, or a case-insensitive URL/title substring (preferring non-discarded tabs).

Environment fallbacks: `T3_RELAY_PORT`, `T3_RELAY_TOKEN` (explicit CLI flags take precedence).

### MCP Configuration Example

Register `t3-relay mcp` as a stdio MCP server in any coding agent (T3 Code, Claude, Codex, Cursor, etc.):

```json
{
  "command": "t3-relay",
  "args": ["mcp", "-p", "9224"]
}
```

Exposed MCP tools: `relay_status`, `relay_doctor`, `list_tabs`, `open_tab`, `close_tab`, `activate_tab`, `navigate`, `eval_js`, `snapshot`, `screenshot`, `click`, `type_text`.

## Troubleshooting & Feedback

Hit a bug, protocol error, or browser quirk (as a human or coding agent)?

```sh
t3-relay doctor
```

`t3-relay doctor` (or the `relay_doctor` MCP tool) prints a **sanitized** diagnostic bundle — version, OS, relay/extension/service state, tab counts, and scrubbed relay logs — with **no `--token` secrets and no private tab URLs/titles**.

Please ask before auto-submitting from an agent, and file issues at:
- https://github.com/bilalbayram/t3-relay/issues/new?template=bug_report.yml
- or `gh issue create -R bilalbayram/t3-relay --title "[bug]: ..."`

## Background Mode & Zero Screen Interruption

`t3-relay` runs silently in the background by default so agents never steal window focus, switch active tabs, or churn your tab bar:

- **Background tabs by default:** `open_tab` / `Target.createTarget` opens tabs with `active: false` unless `--foreground` or `background: false` is passed.
- **No focus stealing:** Downstream `Page.bringToFront` and `Target.activateTarget` are translated into `Page.setWebLifecycleState("active")` + `Emulation.setFocusEmulationEnabled(true)` instead of raising OS windows (pass `forceFocus: true` or run `t3-relay activate <target>` when you intentionally want to bring a tab to the user, e.g. for 2FA/CAPTCHA; pass `--allow-focus` to disable this guard).
- **Debugger-free hybrid path:** `navigate` (`chrome.tabs.update`), `snapshot`, `click`, `type_text` (`chrome.scripting` ISOLATED world), and non-strict-CSP `eval_js` run **without attaching `chrome.debugger`**, so stock Chrome never shows the `"T3 Browser Relay" started debugging this browser` infobar for common agent loops. Strict-CSP `eval_js`, `screenshot`, and raw `/cdp` clients transparently fall back to `chrome.debugger` with a 30-second idle soft-detach TTL (preventing both attachment leaks and 5-second banner jitter).
- **Background screenshots & Helium tab freezing:** Before capturing an inactive tab, `t3-relay` unfreezes the page (`Page.setWebLifecycleState("active")` — essential for Helium's `kInfiniteTabsFreezing`) and enables `Emulation.setFocusEmulationEnabled(true)` so Chromium/macOS composites a fresh surface without stealing focus.
- **Sticky debug tab group (`t3` / cyan):** Tabs opened or driven by `t3-relay` are automatically grouped under a colored `t3` tab group (customizable via `--group-title` / `--group-color`, or disabled with `--no-group`) and stay grouped across one-shot CLI/MCP commands without flickering. Pinned tabs and your own tab groups are never touched, dragging a tab out opts it out permanently, and `click`/`type` never scroll or move DOM focus unless `--scroll`/`--focus` is requested.
- **Optional 100% banner-free full CDP on stock Chrome:** Launch Chrome/Helium with `--silent-debugger-extension-api` (`open -a "Google Chrome" --args --silent-debugger-extension-api`) to suppress Chromium's debugger banner even during `screenshot` or Playwright `/cdp` sessions. (Helium already shrinks the warning into a compact location-bar icon by default.)

## Discarded / Sleeping Tabs

Chromium Memory Saver discards inactive tabs (`tab.discarded === true`). To avoid reloading dozens of sleeping tabs at once:

- Passive discovery (`hello`, `/json/list`, `Target.getTargets`, `t3-relay tabs`) and bulk `Target.setAutoAttach` **never** wake discarded tabs.
- Discarded tabs are reported with `discarded: true` (and `[discarded]` in `t3-relay tabs`).
- Only an explicit single-tab attach (`Target.attachToTarget` or a single-tab CLI/MCP command) sends `wake: true`, waking solely that target tab before attaching `chrome.debugger`.
- A skipped discarded tab is never permanently banned.

## Architecture

Zero external dependencies — built purely on Blood `std`:

- `src/protocol.blood` — Extension <-> relay and CDP JSON wire codecs with raw JSON passthrough (`std.json.Cursor`).
- `src/ws.blood` — HTTP/1.1 head parser, percent-decoding query parser, constant-time token verification (`std.crypto.ct_eq`), and RFC 6455 server framing (up to 256 MiB payloads).
- `src/bridge.blood` — Pure synchronous multiplexing CDP bridge (`RelayBridge`), tab -> page auto-attach hierarchy, OOPIF child session routing, discarded-tab discipline, 20s RPC timeouts, and serialized per-window tab grouping.
- `src/server.blood` — Non-blocking `std.sys.Poll` loopback server, 30s keepalive pings, `SIGPIPE` immunity, `SIGINT`/`SIGTERM` teardown, PID file tracking, and loopback probe client.
- `src/cdp_client.blood` — Native RFC 6455 WebSocket CDP client and high-level browser actions (`eval`, `screenshot`, `snapshot`, `navigate`, `click`, `type`, `open`, `close`, `activate`).
- `src/mcp.blood` — Native newline-delimited JSON-RPC 2.0 stdio MCP server exposing 11 browser tools.
- `src/daemon.blood` — Detached background daemon launcher (`t3-relay start`) and macOS `launchd` user agent installer (`t3-relay service`).
- `src/assets.blood` — Embedded MV3 extension assets synced from `extension/` via `scripts/sync-assets.py`.
- `extension/` — Plain-JS MV3 extension for Chrome and Helium with live connection status pill, reconnect button, and on-demand single-tab wake.

## Security Model

- Binds strictly to loopback (`127.0.0.1`).
- `/cdp` rejects **any** `Origin` header (`403`); `/ext` rejects non-`chrome-extension://` `Origin` headers (`403`) and verifies `?token=` via `std.crypto.ct_eq` (`401`).
- `t3-relay start` passes tokens strictly via child environment (`T3_RELAY_TOKEN`), never argv or shell strings; `launchd` plists are `chmod 600`.
- Secret tokens are never written to stdout, stderr, or log files.

## Development & Verification

```sh
make sync-assets   # Regenerate src/assets.blood after editing extension/
make check         # blood check
make lint          # blood lint
make test          # blood test (73 unit/parity/asset-sync tests)
make smoke         # Release build + 16-stage live E2E suite (daemon, 2 MiB shot, discarded tabs, CLI, MCP, worker helpers)
```
