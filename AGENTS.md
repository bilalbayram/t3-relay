# Agent Notes — t3-relay

- **Goal:** Complete Blood (`https://github.com/anomalyco/blood`) rewrite of the classic port+token Chrome/Helium CDP browser relay (`t3-relay -p 9224 --token ...`), paired with a clean MV3 Chrome/Helium extension.
- **Reference spec:** `reference/omp-browser-relay/` is an archived snapshot from `can1357/oh-my-pi@c53b85aaf4` for protocol, CDP RPC multiplexing, tab-group handling, and edge-case reference. Do not edit files under `reference/`; build the new Blood codebase cleanly at repo root (and remove `reference/` once parity is verified).
- **Blood toolchain:** Before writing Blood code, install or verify `blood` (`https://github.com/anomalyco/blood`) and read Blood's official docs/skill/stdlib packages (`http`, `net`, `json`, `cli`, `verify`, etc.) to check current pre-alpha APIs (WebSocket / HTTP / async / effects) rather than guessing syntax.
- **Security & hygiene:** Keep tokens strictly on loopback (`127.0.0.1`) by default, require constant-time token comparison when `--token` is set, and never log secrets.
