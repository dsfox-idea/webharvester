# webharvester — notes for Claude

MV3 Chromium extension declaring every declarable extension permission, plus
Playwright tests. Design spec: `docs/superpowers/specs/`. Usage: `README.md`.

## Workflow

- The permission list lives only in `catalog/permissions.json`, generated from
  Chromium sources by `npm run sync-catalog`; then `npm run build-manifest`.
- `catalog/non-working.json` is measured, not predicted: full manifest
  (`build-manifest -- --full`) -> live run in the target browser ->
  `mark-non-working` -> `build-manifest`. The shipped manifest excludes it and
  the live tests then expect zero manifest warnings.
- `npm test` (static, no browser) must pass before `npm run test:live`.
- Live expectations come from `catalog/versions/<chromium version>.json`
  (fetched from the release tag on first use, then committed); the manifest
  itself comes from main, so older browsers warn "Permission 'x' is unknown"
  for newer names and the tests expect exactly that.
- Live tests load the extension through CDP `Extensions.loadUnpacked`
  (`--enable-unsafe-extension-debugging`); `--load-extension` is dead in
  branded Chrome 137+. Playwright's default `--disable-extensions` must be
  dropped via `ignoreDefaultArgs`, otherwise the loaded extension stays disabled.
- Chromium facts used here were read from source, not docs: keep that habit
  (`permissions_parser.cc`, `simple_feature.cc`, `background_info.cc`,
  `extension_info_generator.cc`, `channel_info_mac.mm`).

- The `plugin/` skill is generated: `npm run build-guides` reads Chromium API
  schemas at the catalog revision and merges them with hand-written use notes
  in `src/permission-uses.ts`. Interface text is never hand-edited; use notes
  and `src/api-schema-map.ts` are. Validate with `claude plugin validate plugin`.
- `plugin/server/` (the `growser` MCP server: `web_search`, `web_fetch`) is hand-written and
  must stay dependency-free: Claude Code copies `plugin/` into its cache
  without `node_modules`. It must not import from `src/`.
- Sessions are routed to `web_search` / `web_fetch` by the server's
  `instructions` (put into every session's system prompt) and enforced by
  `plugin/hooks/` (PreToolUse denies `WebSearch` and `WebFetch` unless a
  `FallbackPass` grant, written after a human check that did not clear in
  15 s, covers the call).
- Code run in the page (`plugin/server/page-scripts.ts`) is serialised by
  `executeScript` from its own source: keep each function self-contained.
  `npm run test:page` runs it in Playwright's bundled Chromium (no extension,
  no Growser); `npm test` stays browser-free.
- `npm run test:mcp` runs `plugin/server/main.ts` over stdio, as Claude Code
  does (no `CLAUDE_CODE_EXECPATH`), against a local test site in the running
  Growser: run it after changing the server or page scripts, since static and
  page tests inject what only the real process shows (CLI path, DNS, the
  extension's isolated world).
- The plugin version lives only in `plugin/.claude-plugin/plugin.json` (it
  overrides the marketplace entry's, so that has none). `package.json` is the
  extension's version; leave it alone. This machine's marketplace is this
  clone (a directory source): Claude Code runs the plugin straight from
  `plugin/` here (the server
  process is `node A:/dev/webharvester/plugin/server/main.ts`), so even
  uncommitted edits reach new sessions after a restart.
- Growser bundles the extension from a DEPS pin (growser#212): edits to
  `extension/` reach Growser only after the pin moves, so the MCP server must
  work with the extension code already shipped.

## Rule → enforcer

| Rule | Enforcer |
| --- | --- |
| A change under `plugin/` comes with a new `version` in `plugin/.claude-plugin/plugin.json`: installs from GitHub are cached by it | test: `tests/static/plugin-version.spec.ts` |
| Never edit `extension/manifest.json` by hand: it is `npm run build-manifest` output | test: `tests/static/manifest.spec.ts` |
| Sessions reach the web only through `web_search` / `web_fetch` (server `instructions` and `plugin/hooks/`) | test: `tests/static/plugin-routing.spec.ts` |
| `web_fetch` reads open and closed shadow DOM | test: `tests/page/page-scripts.spec.ts` |
| Page prompts go to `claude -p --safe-mode --model haiku --tools ""` | test: `tests/static/page-digest.spec.ts` |
| Probes call Chrome APIs on their owner object ("Illegal invocation" when detached) | architecture: `chromeCall(owner, method, ...args)` in `extension/probes/chrome-call.js` |

## Lessons

- Do not infer the release channel from Info.plist: Brave-based browsers map
  it their own way and any non-official build is Channel::UNKNOWN. The channel
  is measured in the browser (`src/channel-probe.ts`).
- Code inside `page.evaluate()` runs in the browser: helpers from the Node
  module scope are not available there; inline them.
- Chromium reports manifest warnings via `chrome.developerPrivate` only in
  developer mode, and as `manifestErrors` (error console) rather than
  `installWarnings` once developer mode is on.
- The extension's MV3 worker stops after ~30 s idle and leaves the target list.
  `ServiceWorker.enable` + `ServiceWorker.startWorker({scopeURL:
  'chrome-extension://<id>/'})` on any page target wakes it in milliseconds.
- Growser's main profile refuses `--remote-debugging-port` and `-pipe` and
  ignores `--load-extension` (brave-core#95; upstream applies the port check
  only under `GOOGLE_CHROME_BRANDING`). The server connects through the
  approval mode of chrome://inspect: port from `DevToolsActivePort` in the
  user data directory, socket `/devtools/browser` without the guid, HTTP
  `/json/*` answers 404 there, so targets go through `Target.*` on the one
  browser connection (`attachToTarget` with `flatten`). Every new connection
  asks the user: open it once and keep it.
- DuckDuckGo answers a `fetch` from the extension worker with a human check
  (HTTP 202, "bots use DuckDuckGo too"); the same query in a real tab gets
  results. Never solve or work around such a check: leave it to the user.
- On Windows `chrome.windows.update({focused: true})` does not bring Growser
  in front of another app (foreground lock), yet `chrome.windows` still
  reports the window as focused. Check what the user sees with Win32
  `GetForegroundWindow`, never with the Chrome API.
- `chrome.webNavigation` reports a new tab's first navigation only when it
  commits (`onBeforeNavigate` arrives together with `onCommitted`). On this
  machine Growser never fails an unresolvable host: the tab stays `loading`
  for minutes with no events, although the system DNS answers NXDOMAIN. So
  `PageFetcher` asks DNS first (`HostCheck`: a query answers NXDOMAIN in
  ~60 ms, getaddrinfo in 11 s), `ExtensionTabs.open` catches fast failures
  via `onErrorOccurred` and relies on its timeout for the rest.
- A diagnostic `evaluate` that outlives the CDP call timeout (30 s) keeps
  running in the worker and can leave tabs open: keep diagnostics short and
  check the tab strip afterwards.
- The `FallbackPass` file (`web-harvester-fallback.json` in the temp
  directory) is shared by every session on the machine: a live check may
  remove only the grant it created, never the whole file. Tests pass their
  own file to `new FallbackPass(file)`.
- Claude Code 2.1.280 declares only `roots` and `elicitation` to MCP servers:
  `sampling/createMessage` is "Method not found", and a headless `claude -p`
  answers `elicitation/create` at once with `cancel`.
- Do not ask the user through MCP elicitation: the accept/decline dialog stops
  the session and worked badly in practice (removed in 0.7.0). A human check
  gets 15 s, then the call falls back to the built-in tool.
- On Windows `claude` on PATH is an npm `.cmd` shim that `spawn` cannot run
  without a shell. Claude Code 2.1.280 sets `CLAUDE_CODE_EXECPATH` only in its
  Bash tool's shell: MCP servers, the PowerShell tool and `claude.exe` itself
  lack it (read from each process's environment block). Check a variable in
  the process that uses it, never in the Bash tool.
- A session resumed with `--continue` after a restart runs the new server
  code but still shows the old MCP tool descriptions (seen with 0.7.2); a
  fresh session (`claude -p` will do) gets the new ones.
- The built-in `WebFetch` cannot read PDFs (its model gets the raw bytes),
  so refusing PDFs in `web_fetch` is no regression.
- On Windows `fs.existsSync` is false for a Microsoft Store app alias
  (`WindowsApps\growser.exe`; `stat` fails with EACCES); use `lstatSync`.
