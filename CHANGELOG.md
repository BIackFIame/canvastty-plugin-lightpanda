# Changelog

## 0.1.1

- Target CanvasTTY 2.0.0, declare the CanvasTTY platform and document installation and integration checks.
- The browser engine API shipped in [#119](https://github.com/howdeploy/CanvasTTY/pull/119). No core rebuild is needed.

## Earlier development notes

### 0.1.0

- Contributes Lightpanda as a browser engine for agents' background tabs (`engine: "auto"` or `"lightpanda"` in `browser_new_tab`). CanvasTTY keeps the policy: only agents' new tabs, never shown, no cookies or profile, and the tab moves to Chromium for screenshots, bot walls, thin text, missing CDP methods, a crash, or when it is shown.
- Settings page: install Lightpanda 0.4.1 from the official GitHub release (size and SHA-256 pinned for macOS arm64/x64 and Linux x64/arm64; Windows not supported yet), or use an existing binary (its SHA-256 is checked before every start); remove; turn the engine off; block local and private network addresses (on by default); idle stop after 1, 5, 15 or 60 minutes; restart after failures.
- One `lightpanda serve` process on 127.0.0.1 and a random free port, telemetry always off (`LIGHTPANDA_DISABLE_TELEMETRY=true`), a private home in the plugin's data folder; started with the first tab, restarted with backoff after a crash (1–16 s, failed after more than 5 crashes in 10 minutes), stopped when idle and whenever the service stops.
- Bounded JSON-RPC transport shared with the other CanvasTTY plugins. Tests use a fake `lightpanda` binary and a local download server; they never download Lightpanda.
