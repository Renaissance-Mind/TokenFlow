<p align="center"><img src="../docs/assets/tokenflow.svg" alt="TokenFlow" width="112" height="112"></p>

# TokenFlow Desktop

TokenFlow Desktop is a Dashboard, Settings page, and menu bar/system tray popup backed by the same CLI used in the terminal.

## Installation and shared CLI

Install the macOS DMG or the Windows EXE. On startup, App finds an existing TokenFlow CLI and reuses its configuration and login. CLI versions with desktop protocol 2 and the background-collector capability are supported (starting with 0.2.78). An older installation, including the legacy `tokenusage` package, is shown in Settings with an upgrade action. Upgrading keeps its terminal entrypoint and existing configuration.

If no CLI is installed, App installs and configures a standalone CLI under the collector's data directory. Release installers include a checksummed official Node.js runtime, SQLite, and the CLI's dependencies; users do not need Node.js or npm. The terminal launchers use the active CLI recorded in `cli-installation.json`. A compatible global CLI installed later can become the active installation without leaving App on another collector.

The macOS installer adds `~/.local/bin` to the user's shell login profile. Windows installs launchers under the user's Local AppData directory and adds them to the user's PATH. Open a new terminal to use `tokenflow` or the compatibility command `tokenusage`. Removing or quitting App retains the standalone CLI and its data.

Existing `~/.tokenflow/config.json` and legacy `~/.tokenusage/config.json` are reused. App reads the CLI’s atomic statistics cache directly. It uses private stdio for manual collection, sync, token validation, and configuration changes. It does not run a separate collector or require a local HTTP port. Sync and credential changes share the CLI's lock. Browser sign-in reuses an existing device, and account changes clear the upload ledger so the new account receives a full snapshot.

## Dashboard, Settings, and tray

App always opens the canonical web Dashboard, bundled with its chart, UI, and persona assets for offline use. The same layout, charts, date ranges, and device/agent/model filters work before and after sign-in. Without account authorization, the data adapter reads this device's CLI usage cache. At startup the App can show those saved local statistics while it confirms account access. Once signed in, it saves successful account Dashboard responses by server, account, and request; reopening the same range shows the saved response while a fresh request updates it. Opening or focusing a window does not start collection. The CLI runs independently, checks source metadata every 15 seconds, and publishes changed statistics atomically. Its first pass reads existing history once; later passes reuse unchanged files and resume append-only plain logs from saved byte offsets with bounded head/tail checks, including concurrent appends. A manual Refresh retains measured collection progress. Local results are published before network pricing and uploads finish.

Account, token, server, device name, and automatic-sync preferences are read from and written to the active CLI configuration. App sign-in, sign-out, and account switching immediately apply to terminal commands; CLI changes update Settings while App is open. Switch account opens the existing browser/token controls and retains the current login until the replacement is approved. Language, popup layout/range/appearance, menu bar display, and App startup preferences are stored separately in App settings.

The first statistics load shows a spinning indicator until data is ready. The signed-out Dashboard has a sign-in icon in its top-left corner; the toolbar uses accessible icon buttons. The sign-in dialog offers GitHub and Google, and connects automatically after browser sign-in. Local All-time summaries support history longer than one year.

Settings opens inside the existing main window as a light page; returning to Dashboard retains its DOM, filters, charts, and window bounds. The sidebar switches between a Settings overview, Account, Preferences, Menu bar popup, and CLI & updates within the same window. The overview links to each page and shows current account, device, popup and version values. Page changes preserve unsaved preference and popup drafts. Account shows shared CLI identity, device and last sync; its signed-out view offers GitHub, Google and API-token connection. Menu bar popup opens its visual editor. Dashboard and Settings share one 56px draggable toolbar with native window controls and compact progress. Progress appears in that row without moving page content; smaller windows prioritize counts and actions, and macOS full screen releases the traffic-light safe area. Local reading reports discovered and processed file counts and measured percentage, with byte details on hover. HTTP fetching reports completed/total requests, with received bytes in its full accessible label and tooltip; a trustworthy Content-Length gives byte-based percentage, otherwise percentage follows completed requests. Downloads use the updater's actual percentage. Authorization and CLI installation keep an activity indicator while their total work is unknown. The tray retains its separate progress display.

Settings contains browser sign-in with GitHub or Google, a read-write API token field, server and device settings, language, startup, automatic sync, and App/CLI update controls. An existing CLI device login or API token automatically opens the synced account Dashboard. App validates and reuses the same credential, including after a CLI login/account change or App restart; no second browser authorization is required. Active device credentials can read their owning account's usage, but account and administrator mutations still require the existing session authorization. Tokens are never sent to the local renderer. Desktop browser credentials use the OS credential store; collector credentials retain CLI-compatible private file storage.

There is one Dashboard with no local/cloud page or selector. Signing in, signing out, and network recovery switch its data adapter without navigation or replacing the page. Only bundled scripts run in the sandboxed renderer. A narrow native API broker handles credentials and returns usage data; remote HTML is never loaded. If the server is unavailable, the same Dashboard uses this device's data. Login, tokens, and update controls live in Settings.

Settings → Preferences → Codex session usage on this device is off by default. Enable it and save to open Codex sessions from the Dashboard toolbar. The report opens on the last seven calendar days and supports custom dates, search, and drilling from a project path into its sessions. It reads the device's completed collection and shows when it was collected. Use Dashboard Refresh to collect newer entries in local mode. Costs are estimated from the same model rates used for local usage. Each project is the working directory recorded by Codex for that session. Token counts use millions (M) or billions (B). Each session shows its model below the estimated cost. Sessions that used several models list each model’s share of the priced cost for the selected dates.

The tray popup is a miniature Dashboard using the canonical overview, trend, model-share, activity, token-mix, device-share, cache-hit, and output modules and API adapter. It follows App's existing CLI authorization: signed-out usage is local, signed-in usage is synced. Settings → Menu bar popup opens a light visual editor: the real popup appears in the center, with a searchable, compact widget list on the right. On macOS, segmented cost/token/icon-only controls and a live menu bar sample sit above the canvas; range and appearance controls have their own toolbar. Click to add or drag widgets into the preview, drag handles to reorder, use arrow keys on a focused handle, or remove widgets. A blue insertion line marks the drop position; at least one widget remains. Today/7D/30D and system/light/dark update the preview, and Done saves the ordered layout for the actual popup. On macOS, this editor also controls whether the menu bar shows the TokenFlow icon alongside today’s cost or token count; Icon only remains available. These preferences are saved with Done and survive restart. Hiding the icon keeps the usage text clickable. The menu bar always uses today’s usage, independently of the popup’s Today/7D/30D range. Restore defaults resets the draft layout. Editing does not change CLI configuration, and drafts survive language changes and collection progress. The preview frame has no Electron preload: its parent brokers only read-only usage requests, while editing controls remain in Settings. Feather icons are bundled under their MIT license.

The popup gear opens this editor in the existing Settings window. Layout height follows the selected modules, scrolls when needed, and stays inside the clicked display. Refresh, Open Dashboard, and Settings remain icons in its header. Presentation preferences can be changed during collection without changing CLI connection settings.

Closing a window keeps App resident in the tray. Quit stops the App, while macOS launchd keeps the standalone CLI collector running. The CLI checks for source changes every 15 seconds and uploads every ten minutes. The same scheduled task is used by CLI and App installations. A CLI process lock elects one background collector. Manual collection and account changes ask it to yield and share the CLI sync lock. Pausing is stored in shared CLI configuration and also applies after App quits; manual sync remains available. Windows runs the same background CLI while App is resident.

Dashboard checks its page when opened, focused, or resumed from sleep, and every 30 seconds while visible. A blank page, renderer exit, failed page load, or unresponsive renderer reloads the bundled Dashboard in the existing window. Settings drafts remain available. Recovery stops after three attempts in five minutes and offers Retry, Open Settings, or Close Window. Diagnostics are saved to `dashboard-recovery.log` in App's data directory.

Interactive CLI requests use App's Chromium networking, including its system proxy configuration. The independent background collector uses CLI networking. Collection is cancellable when signing in, disconnecting, or quitting, and has a five-minute limit. Only aggregated usage metadata is uploaded; prompts, responses, session IDs, and source paths remain local.

Settings → CLI & updates installs the latest CLI directly from the official npm registry, independently of the version bundled with App. App includes npm and Node.js, so no terminal command or separate Node installation is needed. Downloads are staged with integrity verification and lifecycle scripts disabled. The new CLI must support the desktop protocol and pass a real execution check before replacing the existing installation. Its terminal entrypoint, account, configuration and history are retained. App switches to the new CLI and resumes background collection without restarting.

App updates download inside Settings. Once ready, choose Install and restart to replace App and reopen it automatically. macOS releases use the same Developer ID signature across versions. Legacy unsigned/ad-hoc macOS builds require one manual migration to a signed App before macOS permits automatic updates.

The current desktop entrypoint is the Electron App on `main` (0.1.20), backed by the shared CLI (0.2.82). The earlier Tauri migration remains available on `caopu/tokenflow-tauri` and in Git history; it is not the default desktop runtime on `main`.

## Development and verification

Use Node.js 24 or newer for App development. The standalone CLI continues to support Node.js 20 or newer, using external sqlite3 on versions without built-in SQLite.

```sh
npm ci
npm ci --prefix desktop
node desktop/node_modules/electron/install.js
npm start --prefix desktop
```

Some npm configurations skip installation scripts. The explicit Electron step downloads its runtime in that case. Development uses an installed system Node runtime; packaged apps install their independent bundled runtime.

Native UI checks can activate windows, change full-screen Spaces and use input. Their entrypoints refuse to launch on the local desktop by default. Run them on GitHub Actions or an isolated test display/VM with `TOKENFLOW_TEST_DISPLAY_ISOLATED=1`. Set `TOKENFLOW_ALLOW_FOREGROUND_TESTS=1` only after explicit approval for the current foreground test. Unit tests, type checks and builds run without this opt-in.

```sh
npm test
npm run typecheck
npm run build --prefix desktop
npm test --prefix desktop
npm run smoke --prefix desktop
node desktop/scripts/cache-smoke.mjs
node desktop/scripts/dashboard-recovery-smoke.mjs
node desktop/scripts/tray-date-smoke.mjs
TOKENFLOW_AUTH_TEST_SERVER=/absolute/path/TokenFlow_Server/scripts/desktop-test-server.mjs node desktop/scripts/statistics-smoke.mjs
TOKENFLOW_AUTH_TEST_SERVER=/absolute/path/TokenFlow_Server/scripts/desktop-test-server.mjs node desktop/scripts/background-sync-smoke.mjs
TOKENFLOW_AUTH_TEST_SERVER=/absolute/path/TokenFlow_Server/scripts/desktop-test-server.mjs node desktop/scripts/auth-smoke.mjs
```

The checks exercise real CLI processes, shared configuration, legacy upgrades, cancellation and lock release, SQLite/WAL reads, the same Dashboard across authorization and local/cloud data changes, Settings, loading animation, tray residency, and a real Worker/D1 authorization backend. Provider identity is an isolated signed-in fixture; external GitHub/Google verification requires real browser sign-in.

`TOKENFLOW_CLI_PATH` selects an explicit `dist/cli.js`. `TOKENFLOW_NODE_PATH` selects a system runtime for development. `TOKENFLOW_HOME`, `TOKENFLOW_DESKTOP_DATA`, and `TOKENFLOW_SCAN_HOME` isolate acceptance tests; an isolated App data directory disables system scheduler/PATH changes and automatic attachment to global CLIs. `TOKENFLOW_EXECUTABLE` selects a packaged App for smoke tests.

The canonical page snapshot is refreshed explicitly from the server checkout:

```sh
node desktop/scripts/sync-dashboard.mjs /absolute/path/TokenFlow_Server
```

The approved logo lives in `docs/assets/tokenflow.svg`. Desktop builds derive the application icon, transparent color tray icon and monochrome macOS template icons from that SVG. To refresh the web logo, SVG/ICO favicons and Apple touch icon in a server checkout, run `node desktop/scripts/prepare-brand.mjs /absolute/path/TokenFlow_Server/public` from the repository root. Keep the server's committed assets and the offline Dashboard snapshot in sync after changing the logo.

The snapshot includes the web Dashboard's ECharts version, Inter fonts, animal personas, and identity poster exporter. Refreshing it checks the CLI adapter integration points and fails if the web page has changed them. Normal builds use these checked-in offline assets; the server checkout is not required to run or package App.

## Build and distribution

```sh
npm run dist:mac --prefix desktop -- --publish never
npm run dist:win --prefix desktop -- --publish never
node desktop/scripts/packaged-smoke.mjs
```

Builds download the official Node 24 runtime for each target architecture and verify its SHA-256 digest before packaging. macOS produces Apple Silicon and Intel DMGs and ZIPs. Windows produces an x64 NSIS installer. Packaged checks copy App outside the repository and verify it can install and use its standalone CLI without development dependencies. Windows installer checks must run on Windows.

macOS packages require the Developer ID Application certificate for team `25SQGCZHYG`. Set `CSC_NAME` locally or configure `CSC_LINK` and `CSC_KEY_PASSWORD` in GitHub Actions secrets. Distribution builds fail when signing is unavailable, and the post-sign hook verifies the full bundle and stable publisher requirement before update archives are created. CI without signing secrets explicitly builds an unpacked macOS app for smoke tests only; it does not create or upload macOS installers or update metadata. Public Mac distribution also needs notarization configured with the distributor's Apple credentials.

Legacy unsigned/ad-hoc macOS installations (including the original 0.1.18) must migrate once: quit TokenFlow and replace the App in Applications using the latest desktop release installer. Accounts, preferences, and CLI usage remain in their existing data directories. Squirrel.Mac checks updates against the installed App's signature requirement; a legacy hash-bound requirement cannot accept the Developer ID release. Re-signing only the downloaded update cannot repair that installed requirement. New builds detect legacy signatures and offer the installer page before attempting an automatic update.

App updates read the static `desktop-latest` release feed, without calling the rate-limited GitHub REST API. Publish installers, update YAML files, and blockmaps in a `desktop-vX.Y.Z` release, separately from npm CLI releases. The `Publish desktop update feed` workflow then validates both platform manifests and updates the static feed with URLs pointing to those versioned installers. Older release events cannot roll the feed back. To refresh it manually, run `node desktop/scripts/publish-update-feed.mjs desktop-vX.Y.Z` after publishing all assets. CLI upgrades in Settings install the latest npm version independently of App. Local builds do not publish anything.

CLI sign-in reuse requires the server Dashboard read endpoints to accept active device credentials. This permission update requires no database migration. The server migration `0009_desktop_auth.sql` and desktop authorization endpoints must be deployed for browser sign-in. API-token data access uses existing account usage APIs and does not load the server `/dashboard` page. Deploy migrations before the Worker. Existing OAuth settings and callback URLs still apply.

## Reporting consistency

The menu bar always shows today for the same data source and account as the popup and Dashboard. Signed-in views use synced account totals; local mode uses the bundled Dashboard adapter. All views send the system IANA `time_zone` and share summary responses and network requests. The menu never reads the collector's independent local summary. Choosing 7 or 30 days in the popup changes that view's range while the menu remains today.

The app shares each in-flight read across the menu, Dashboard and popup. A successful local upload, manual refresh, wake, account change, or change of reporting date or timezone refreshes the relevant totals. Local mode follows the collector’s usage revision. Hidden views catch up when reopened.

The main process checks the signed-in account’s device list once per minute while the Dashboard, popup or widget preview is visible, and every five minutes when idle. A device change or server pricing revision refreshes the statistics. Servers that return `usage_revision` can distinguish a snapshot update from a heartbeat. For older servers and devices with legacy buckets the app checks `last_sync_at`. Offline views label saved cloud results as cached. A rejected credential switches to local data, and a changed credential is checked immediately.

The server resolves local calendar bounds and aggregates half-hour snapshot slots across UTC dates. Omitted `time_zone` retains the API's UTC contract. The packaged local adapter implements the same contract; daylight-saving boundaries use each date's offset. The checked-in Dashboard snapshot and its server source must retain `refreshReportingCalendar` and timezone query propagation when regenerated.
