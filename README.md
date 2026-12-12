# webharvester

**web-harvester** lets Claude Code act autonomously on the live web the way the
user does — in the user's real, logged-in browser instead of a sandboxed
fetch, a headless session, or a web search. With the user's own cookies and
sessions and none of the headless / bot-wall limits, it can take screenshots,
read a page and move or capture data between tabs, click and fill forms on the
user's behalf, open and close tabs, and check pages on a timer — carrying a web
task through end to end on the user's behalf rather than handing steps back.

It is a Manifest V3 Chromium extension that declares every permission a regular
extension can declare (93 names, derived from Chromium sources), full host
access (`<all_urls>`), and a content script on every URL and every frame — the
widest capability surface a browser gives an extension. A test suite measures
which permissions the browser actually grants; the ones it refuses are marked
non-working (`catalog/non-working.json`) and left out of the shipped manifest,
so the loaded extension has no warnings. The `web-discover` skill (this repo's
Claude Code plugin) is the capability reference so Claude knows which one to use.

## Two ways to use

- **On its own (manual).** Load `extension/` into any Chromium browser
  (chrome://extensions -> Developer mode -> Load unpacked) and install the
  skill/plugin separately. Launching with `--load-extension=extension` also
  works, except in Google Chrome 137+ (which ignores the flag), on Growser's
  main profile, and in a profile with Enhanced Safe Browsing on. Works anywhere, but you wire the
  pieces up yourself.
- **With Growser (default, automatic).** [Growser](https://growser.org) ships
  this extension bundled and turns it on with a single launch argument,
  `--enable-webharvester`. Growser is the default browser of the webharvester
  tool for Claude Code and is available for Windows, macOS and Linux, so this
  is the out-of-the-box path: no unpacked-extension step, and it survives
  restarts because the bundled extension is a normal installed one.

## Layout

| Path | Purpose |
| --- | --- |
| `extension/` | The unpacked extension. `probe.html` runs one probe per permission and shows a table. |
| `catalog/permissions.json` | Generated from Chromium main `_permission_features.json`; the manifest is built from it. |
| `catalog/non-working.json` | Permissions the target browser refused in a live run of the full manifest; excluded from the manifest and shown greyed on the probe page. |
| `catalog/versions/<version>.json` | Same catalog at the Chromium release tag of a browser the live tests ran against (fetched on first use). |
| `scripts/sync-catalog.ts` | Refreshes the catalog from Chromium main (or a given revision). |
| `scripts/build-manifest.ts` | Regenerates `extension/manifest.json` from the catalog. |
| `src/` | Catalog model, availability rules (a port of `SimpleFeature` checks), browser session for tests. |
| `tests/static/` | No browser: catalog rules, manifest/catalog sync, availability rules, extension id. |
| `tests/live/` | Loads the extension into a browser and checks granted permissions, API calls, content script. |
| `docs/superpowers/specs/` | Design spec. |
| `plugin/` | Claude Code plugin: one guide per working permission (interface + broad-use note), built by `npm run build-guides`, and the `growser` MCP server (`plugin/server/`, hand-written) with the `web_search` tool. |

## Install

The plugin is static reference text; it needs no browser.

New user, no clone (macOS/Linux):

```sh
claude plugin marketplace add dsfox-idea/webharvester
claude plugin install web-harvester@webharvester
```

Or run the setup script from a clone:

```sh
git clone https://github.com/dsfox-idea/webharvester
cd webharvester
./setup.sh            # install the plugin
./setup.sh --measure  # also install Growser, add a launcher, regenerate guides
```

Windows (PowerShell):

```powershell
git clone https://github.com/dsfox-idea/webharvester
cd webharvester
./setup.ps1            # install the plugin
./setup.ps1 -Measure   # also install Growser from the Store and regenerate guides
```

`--measure` / `-Measure` re-measures which permissions your own browser grants
and rebuilds the guides. It installs Growser (the default browser of the
webharvester tool, for Windows, macOS and Linux) and writes a launcher that
starts it with `--enable-webharvester`, which enables the bundled extension.
For any other Chromium browser, use manual mode: load `extension/` from
chrome://extensions (Developer mode -> Load unpacked).

## Web search and fetch through Growser

The plugin ships an MCP server, `growser`, with two tools that stand in for the
built-in `WebFetch` and `WebSearch` and take the same kind of arguments.

`web_fetch` opens a URL in a visible tab of the user's Growser session (cookies
and logins), waits until the text stops changing, and returns the title, final
URL, the HTTP status when it is not 2xx (read from the page's navigation
timing) and the main content as Markdown (headings, links, lists, code, tables;
`main`/`article` when it holds the content, navigation, banners and hidden
parts left out, open and closed shadow DOM included). JSON and plain text come back raw; PDFs
are refused (the built-in `WebFetch` cannot read them either). Text comes in
slices (`max_length`, `start_index`, optional `include_links`). A page read in
the last 15 minutes is reused, as the built-in `WebFetch` caches pages for 15
minutes: another slice or another `prompt` opens no tab, and the answer says
how old the read is; `fresh: true` reads the page again. A host that DNS reports as nonexistent (NXDOMAIN, and not in the hosts
file) fails in about half a second, before any tab opens; Growser itself would
keep such a tab loading until the 20 s timeout. With `prompt`, like the built-in `WebFetch`, the page goes to Claude
Haiku (the model `WebFetch` uses) and only the answer comes back: the server
runs `claude -p --safe-mode --model haiku --tools ""` with the user's own
Claude Code sign-in (Claude Code offers no MCP sampling), so no API key is
needed; the CLI is `CLAUDE_CLI_PATH`, else `claude` on PATH (on Windows the
binary behind npm's `claude.cmd` shim).

`web_search` takes `allowed_domains` / `blocked_domains` (sent as `site:`
operators and checked again on every result) and returns up to 10 results. It
searches DuckDuckGo in a visible tab of the user's own Growser session (the
tab is made active so the user can watch what the tool does), reads titles,
URLs and snippets from the page, closes the tab and gives focus back to the
tab that was active before. Windows does not let Growser take the foreground
from another app, so keep the Growser window in view to watch.

- Growser must run with `--enable-webharvester` and with remote debugging
  switched on once in chrome://inspect/#remote-debugging ("Allow remote
  debugging for this browser instance"). The tool connects through that
  approval mode: Growser asks the user to allow the connection, and the tool
  keeps it open for the server's lifetime, so the user is asked again only
  after it closed. Growser's main profile refuses `--remote-debugging-port`
  (brave-core#95). If Growser is not running at all, the tool starts it with
  `--enable-webharvester`; if remote debugging is off, the tool says how to
  turn it on.
- The bundled extension's MV3 service worker sleeps after ~30 s idle; the
  server wakes it through the DevTools protocol (`ServiceWorker.startWorker`)
  and then uses its `tabs` and `scripting` permissions.
- If a site shows a human check (CAPTCHA) instead of the page, the tab is made
  active and read again every second for up to 15 s: a check that clears by
  itself or that the user completes in Growser meanwhile lets the call go on.
  A check that stays closes the tab, and the call fails with a note to repeat
  it with the built-in `WebSearch` or `WebFetch` (for that site), which the
  hook then allows for 10 minutes (`FallbackPass`, a small file in the temp
  directory). The session is never stopped to ask. The tools never answer a
  check.
- Every session with the plugin is routed here: the server's MCP instructions
  name both tools, and a PreToolUse hook (`plugin/hooks/`) denies the built-in
  `WebSearch` and `WebFetch` except under such a fallback grant. Disable the
  plugin to get them back.
- Needs Node 22.18+ (it runs `plugin/server/main.ts` with built-in type
  stripping) and nothing else. `GROWSER_CDP_URL` names a DevTools endpoint
  instead, for a Growser started with `--remote-debugging-port` on its own
  `--user-data-dir` (no approval there); `GROWSER_PATH` names the browser binary.

## Commands

```sh
npm install
npm test                 # static tests
npm run test:page        # code the MCP server runs in pages, in Playwright's bundled Chromium
npm run test:mcp         # the growser MCP server end to end, in your Growser (opens tabs; one Haiku call)
npm run test:live        # live tests in Playwright's bundled Chrome for Testing (headless)
HEADED=1 npm run test:live
npm run build-manifest -- --full   # manifest with all 93 names, for measuring a browser
npm run mark-non-working # test-results/probe-report.json -> catalog/non-working.json
npm run sync-catalog     # refresh catalog/permissions.json from Chromium main
npm run sync-catalog -- --version 151.0.7445.82   # catalog for one Chromium release
npm run build-manifest   # regenerate extension/manifest.json
npm run build-guides     # regenerate the Claude Code plugin from Chromium schemas + use notes
```

The live run writes `test-results/probe-report.json` and attaches the
chrome://extensions view of the extension (`extension-info.json`) to the
warnings test. After loading, the session switches on developer mode and the
per-extension "Allow User Scripts" toggle through `chrome.developerPrivate`
on chrome://extensions, because that is what unlocks `chrome.debugger`,
`chrome.userScripts` and Chromium's manifest warnings.

## Re-measuring for another browser

```sh
npm run build-manifest -- --full
CHROME_PATH=/Applications/Growser.app/Contents/MacOS/Growser HEADED=1 npm run test:live
npm run mark-non-working
npm run build-manifest
CHROME_PATH=/Applications/Growser.app/Contents/MacOS/Growser HEADED=1 npm run test:live   # expects zero warnings now
```

## Live tests against your own browser or profile

The extension is loaded through the DevTools protocol command
`Extensions.loadUnpacked`, which needs the browser to run with
`--enable-unsafe-extension-debugging`. Branded Google Chrome 137+ no longer
honours `--load-extension`, so this is the path that works everywhere.

Launch mode (the tests start the browser):

```sh
CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
USER_DATA_DIR=/path/to/profile \
HEADED=1 npm run test:live
```

Attach mode (you start the browser, tests connect to it):

```sh
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir=/path/to/profile \
  --remote-debugging-port=9222 \
  --enable-unsafe-extension-debugging
CDP_URL=http://127.0.0.1:9222 CHANNEL=stable npm run test:live
```

If the browser was started without `--enable-unsafe-extension-debugging`,
load `extension/` by hand via chrome://extensions → Developer mode → Load
unpacked; the tests then only attach.

Environment variables:

| Variable | Meaning |
| --- | --- |
| `CHROME_PATH` | Browser binary. Default: Playwright's bundled Chrome for Testing. |
| `USER_DATA_DIR` | Profile directory. Default: a fresh one under `.playwright-profile/`. |
| `CDP_URL` | DevTools endpoint of a running browser; switches to attach mode. |
| `CHANNEL` | Overrides the measured channel (`unknown`, `canary`, `dev`, `beta`, `stable`). By default the channel is measured: the dev-channel-only API `system.storage.getAvailableCapacity` is present on dev/canary/unknown builds (Chromium, Chrome for Testing, developer builds of Brave-based browsers) and absent on beta/stable. |
| `HEADED` | `1` to show the browser window. |

## What the tests assert

- The manifest equals what `scripts/build-manifest.ts` produces from the catalog.
- The catalog contains no `*Private`, allowlist-only, internal, or unloadable names.
- Availability rules reproduce Chromium's `SimpleFeature` checks: platform,
  channel, command-line switch, feature flag, session type, allowlist,
  install location, manifest version bounds, behaviour dependencies.
- Live: the browser's Chromium version, executable path and command line are
  read from chrome://version; expectations use the catalog of that Chromium
  release, so a permission newer than the browser is expected to be reported
  as "Permission 'x' is unknown". The set of granted permissions equals the
  set the rules predict for the detected environment; every granted permission's API namespace exists;
  every granted permission survives a harmless call; all predicted-unavailable
  permissions are absent and Chromium's own manifest warnings name exactly
  those permissions; `<all_urls>` is granted; the content script runs in the
  top frame, a nested frame and an about:blank frame.

## Why some permissions are never granted here

Chromium keeps unavailable permissions as install warnings and drops them
(`permissions_parser.cc`). On macOS with Chrome for Testing that means:
ChromeOS-only APIs (`wallpaper`, `printing`, `platformKeys`, ...),
policy-only ones (`enterprise.hardwarePlatform`, `webRequestBlocking` in MV3),
flag-gated ones (`experimental*`, `omnibox.directInput`, `enterprise.webrtc`)
and MV2-only ones (`declarativeWebRequest`). Two names are excluded from the
manifest entirely because Chromium refuses to load the extension with them:
`devtools` (internal, granted via `devtools_page`) and `transientBackground`
(needs an MV2 event page).
