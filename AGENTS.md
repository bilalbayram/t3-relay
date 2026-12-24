# Agent Notes — t3-relay

- **Architecture:** Native Blood (`github.com/anomalyco/blood`) Chrome / Helium CDP browser relay (`src/`) paired with a zero-build MV3 extension (`extension/`). Zero external package dependencies; built on Blood `std` (`std.sys.Net`, `std.sys.Poll`, `std.sys.Signals`, `std.sys.Clock`, `std.crypto`, `std.json`, `std.sys.Fs`).
- **Asset sync:** Whenever files under `extension/` change, run `make sync-assets` (`python3 scripts/sync-assets.py`) to regenerate `src/assets.blood` (enforced by a Blood unit test).
- **Verification:** Run `make all && make smoke` (`blood check`, `blood lint`, `blood test`, release build, and live TCP/HTTP/WS/2 MiB screenshot E2E suite) before committing.
- **Security & hygiene:** Bind strictly to loopback (`127.0.0.1`), reject any `Origin` on `/cdp` and non-`chrome-extension://` `Origin` on `/ext`, compare `--token` in constant time (`std.crypto.ct_eq`), and never log secrets.
