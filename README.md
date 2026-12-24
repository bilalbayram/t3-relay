# t3-relay

Standalone Chrome / Helium CDP browser relay — bringing back the simple, rock-solid port+token CLI workflow (`t3-relay -p 9224 --token ...`) originally pioneered in OMP Browser Relay, re-engineered in **Blood** (`github.com/anomalyco/blood`) with a companion MV3 Chrome/Helium extension.

## Goals

1. **Simple explicit CLI:** `t3-relay serve -p 9224 --token <token>` (or `t3-relay -p 9224 --token <token>`), plus `t3-relay install [--dir ...]`, `t3-relay status`, and `t3-relay stop`.
2. **Native Blood rewrite:** Server, WebSocket/CDP RPC bridge, token auth, tab-group multiplexing, and daemon/probe lifecycle written in **Blood** (`https://github.com/anomalyco/blood`), compiling to a fast standalone native binary with zero Node/Bun runtime dependency.
3. **Clean MV3 Chrome / Helium extension:** Load-unpacked extension (`extension/`) that connects directly to `ws://127.0.0.1:<port>` with the configured token — no native-messaging host installer hacks required.
4. **Agent-ready:** Exposes a clean CLI / MCP / RPC surface so any coding agent (T3 Code, Codex, Claude, Antigravity, etc.) can inspect, drive, screenshot, and record live logged-in tabs in Helium or Chrome.

## Reference Implementation

`reference/omp-browser-relay/` contains an exact snapshot of the pre-native-host port+token OMP Browser Relay from `can1357/oh-my-pi` (`c53b85aaf4`):

- `packages/browser-relay/` — MV3 extension (`background.ts`, `manifest.json`, `options.html`, `options.js`) and smoke test
- `packages/coding-agent/src/tools/browser/relay/` — WebSocket protocol (`protocol.ts`), server (`server.ts`), daemon/probe (`daemon.ts`), CDP bridge (`bridge.ts`), and kinds (`kind.ts`)
- `packages/coding-agent/src/cli/browser-relay-cli.ts` — CLI commands (`serve`, `install`)
- `packages/coding-agent/test/tools/browser-relay-*.test.ts` — reference test suites

Use `reference/omp-browser-relay/` as the behavioral spec and delete it once the Blood implementation and its tests reach parity.
