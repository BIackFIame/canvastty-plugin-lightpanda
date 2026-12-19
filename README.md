# CanvasTTY Lightpanda

**Install in [CanvasTTY 2.0.0](https://github.com/howdeploy/CanvasTTY/releases/tag/v2.0.0)** · Plugin 0.1.1 · API v2

In **Settings → Plugins**, paste `https://github.com/BIackFIame/canvastty-plugin-lightpanda` and choose **Inspect**. Review the permissions before installing. To start the service, review its native code separately under **Settings → Agents → Extension native code**.

The browser engine API shipped in [#119](https://github.com/howdeploy/CanvasTTY/pull/119). No core rebuild is needed.

[English](README.md) · [Русский](README.ru.md)

A CanvasTTY plugin that opens agents' background browser tabs in [Lightpanda](https://github.com/lightpanda-io/browser), a headless browser that reads pages with much less CPU and memory than Chromium. Tabs you open, and tabs you look at, always use Chromium.

## What it does

- When an agent calls `browser_new_tab` (default `engine: "auto"`), CanvasTTY asks this plugin for a tab. The plugin starts one `lightpanda serve` process and gives CanvasTTY a local CDP address for the tab. The tab runs in the background; your active tab stays where it was.
- The agent reads, observes, types, presses keys and clicks by element as usual. Lightpanda has no real layout, so CanvasTTY clicks through the DOM (`element.click()`) instead of screen coordinates.
- The tab moves to Chromium by itself, with the same tab ID, when:
  - the agent asks for a screenshot, a drag or a download;
  - the page looks like a bot wall (Cloudflare "Just a moment…", a captcha, a 403/429/503 page);
  - the text is far too thin for the page's size;
  - Lightpanda lacks a command CanvasTTY needs;
  - Lightpanda crashes or stops;
  - you or an agent show the tab.

  The agent's result says the tab moved and that old element refs are stale. For the rest of the session, a site that needed Chromium opens in Chromium straight away.
- `engine: "chromium"` always opens a normal visible tab; `engine: "lightpanda"` asks for this engine by name.

## Install Lightpanda

The plugin never ships the binary. Open the plugin's **Settings** in CanvasTTY and either:

- click **Install Lightpanda 0.4.1**. The plugin downloads the official release asset from `github.com/lightpanda-io/browser`. It keeps the file only when its size and SHA-256 match the values pinned in the plugin. The file goes to the plugin's data folder (`<CanvasTTY data>/plugin-data/canvastty-lightpanda/bin`). The pins are the digests GitHub publishes for the release assets:

  | Platform | Asset | Bytes | SHA-256 |
  |:--|:--|--:|:--|
  | macOS Apple Silicon | `lightpanda-aarch64-macos` | 82,963,624 | `99e67739ed8cf5b985af7cbfa7c76b2bab257b171b2dad21109bd74b4f3bb510` |
  | macOS Intel | `lightpanda-x86_64-macos` | 86,437,126 | `9f8ed2787476e39e9c8ba4890a4971391fb7098bbe6384350b21a3649b485eec` |
  | Linux x64 | `lightpanda-x86_64-linux` | 172,810,272 | `1d40801e72c0bc61b2cbd3f3562bcfc46de7b79e0568f33f686b64f2e587610a` |
  | Linux arm64 | `lightpanda-aarch64-linux` | 177,491,280 | `664775c7f5ab69cc3189954c7f9345e25c167cb4dace016173e629f9a5e82c42` |

  Windows is not supported yet.
- or enter the full path to a Lightpanda binary you already have and click **Use this binary**. The plugin checks that it answers `lightpanda version` and records its SHA-256. If the file later changes, it is not started until you choose it again.

Nothing is installed globally and no administrator rights are used. A file the plugin downloads gets no macOS quarantine flag, because the plugin writes it itself.

## How it runs

- One process: `lightpanda serve --host 127.0.0.1 --port <random free port> --log-level warn --http-timeout 15000 --cdp-max-connections 16`, plus `--block-private-networks` by default. Each tab uses its own CDP connection.
- Telemetry is always off: `LIGHTPANDA_DISABLE_TELEMETRY=true`. The process has a private home, temporary and cache folder inside the plugin's data folder, and a bare `PATH`. It gets no cookies, no cookie jar, no storage engine and no browser profile.
- It starts with the first tab and stops after 5 minutes without tabs (1, 5, 15 or 60 in Settings). If it crashes, its tabs move to Chromium. The next tab starts it again after 1, 2, 4, 8, then 16 s. After more than 5 crashes in 10 minutes it stays stopped until you click **Restart engine**. The process never outlives the plugin service: CanvasTTY stops the service when you disable, update or uninstall the plugin, or quit.
- **Block local and private network addresses** (on by default): Lightpanda has no Chromium sandbox, so it does not reach `localhost` or your LAN. Such a page then moves to Chromium, which can reach it as before.

## Limits

- **Bot walls.** Lightpanda's User-Agent is `Lightpanda/1.0` and cannot pretend to be Chrome. Cloudflare-protected sites (npm, Stack Overflow) and DuckDuckGo's HTML search show a challenge. CanvasTTY detects it and continues in Chromium.
- **No real screenshots or layout.** Lightpanda does not load CSS by default and its element boxes are synthetic. Screenshots always go to Chromium.
- **Heavy JavaScript apps.** Some apps do not render, for example an editor that needs workers or iframes. Their text comes out thin, and the tab moves to Chromium.
- **No blocking JavaScript dialogs, no iframes by default.**
- **Security.** Lightpanda runs V8 on untrusted pages in one process, without Chromium's sandbox or site isolation. That is why it only gets pages an agent asked for, and never cookies or credentials.
- **License.** Lightpanda is AGPL-3.0 software by Lightpanda. This plugin (MIT) does not contain or change it. You install the unmodified official binary yourself.

## Measured

Lightpanda 0.4.1 was compared with CanvasTTY's Chromium (Electron 43, hidden window) on 21 public pages on one Apple Silicon Mac. It was one run per page on the live network (2026-09-30):

| | Lightpanda | Chromium |
|:--|--:|--:|
| Pages read correctly | 17 / 21 (3 bot walls, 1 heavy JS app) | 21 / 21 |
| Text recall on those 17 pages | median 1.00, min 0.94 | reference |
| Median time to first text | 571 ms | 781 ms |
| CPU for all 21 pages | 5.1 s | 21.8 s |
| Cold start to first page ready | 85–130 ms | 580–780 ms |
| 5 pages open and idle | 91 MB | 1,064 MB |
| Extra memory per open page | ≈13 MB | ≈150–160 MB |

The gain matters when several agents read in the background at once. With one or two agents, Chromium's cost is already paid, and the difference is small.

## Development

```sh
npm install        # esbuild, TypeScript, @types/node
npm run build      # services/lightpanda.mjs, app/lightpanda.js, coreFiles hashes
npm run typecheck
npm test           # uses a fake lightpanda binary; never downloads Lightpanda
CANVASTTY_REPO=/path/to/CanvasTTY npm test   # also checks the manifest and the service against CanvasTTY's own code
```

## License

MIT, see [LICENSE](LICENSE). Lightpanda itself is AGPL-3.0 and is not part of this repository.

## Verify a checkout

From the repository root with Node.js 24, run the focused check or the full suite.

```sh
# Test with the bundled fake engine
node --experimental-strip-types --test tests/service.test.mjs

npm test
```

After editing source files or either README, run `npm install`, then `npm run build` and repeat `npm test`. The build refreshes file sizes and SHA-256 digests in the [manifest](canvastty.plugin.json).

To run integration checks, point to a local CanvasTTY checkout at tag `v2.0.0`.

```sh
CANVASTTY_REPO=/path/to/CanvasTTY npm test
```
