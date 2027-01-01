<p align="center"><img src="docs/assets/tokenflow.svg" alt="TokenFlow" width="112" height="112"></p>

[![TokenFlow teaser](docs/assets/teaser_en.png)](https://tokenflow.renaissancemind.ai/)

```bash
npm install -g @renaissancemind/tokenflow && tokenflow init
```

Existing `tokenusage` installs keep working: the package still exposes a `tokenusage` command, reads existing
`~/.tokenusage/config.json` files, and accepts the old `TOKENUSAGE_*` environment variables as fallbacks.

[TokenFlow Desktop](desktop/README.md) provides a Dashboard, Settings, and menu bar/system tray for the same CLI used in the terminal. It reuses an existing installation and login, or installs a standalone CLI when needed. Local statistics work without sign-in; Settings supports GitHub/Google authorization and API tokens. See its build and distribution instructions for installation packages.

**Language:** English | [简体中文](docs/i18n/README.zh-CN.md) | [繁體中文](docs/i18n/README.zh-TW.md) | [日本語](docs/i18n/README.ja.md) | [한국어](docs/i18n/README.ko.md) | [Español](docs/i18n/README.es.md) | [Türkçe](docs/i18n/README.tr.md) | [Русский](docs/i18n/README.ru.md)

> Private, local-first token accounting for the AI agents you actually use.

![npm](https://img.shields.io/npm/v/%40renaissancemind%2Ftokenflow?label=npm)
![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6)
![Privacy](https://img.shields.io/badge/privacy-metadata%20only-6A5ACD)

[Features](#features) - [Install](#install) - [Quick Start](#quick-start) - [Commands](#commands) - [Configuration](#configuration) - [Development](#development)

TokenFlow is an installable local collector for multi-device AI-agent usage accounting. It scans local Codex, Claude Code, Gemini CLI, OpenCode, Kimi CLI, Qwen Code, Amp, Codebuff, Droid, Goose, Hermes, Kilo, OpenClaw, Pi, Grok Build, ZCode, Antigravity, GitHub Copilot, Cline, and DeepSeek Harness (dsh) usage data, aggregates token counts into UTC half-hour buckets by agent and model, calculates known costs, and uploads only changed usage metadata to a TokenFlow server.

Prompts and responses stay on your machine. Uploaded payloads contain counts, model names, bucket timestamps, pricing status, and optional device metadata.

## Preview

```bash
$ tokenflow status
TokenFlow status
Config: /Users/alice/.tokenflow/config.json
Server: https://tokenflow.renaissancemind.ai
Device: dev_...
Token: set (device)
Remote: linked
Local events: 1842
Local buckets: 37
Source codex: found (219 files) /Users/alice/.codex/sessions
Source claude: found (64 files) /Users/alice/.claude/projects
Source gemini: missing (0 files) /Users/alice/.gemini/tmp
Source opencode: found (1 files) /Users/alice/.local/share/opencode/opencode.db
Home: /Users/alice/.tokenflow
```

## Features

- 🔐 **Local-first collection** - reads agent logs locally and uploads metadata only.
- 🤖 **Multi-agent support** - Codex, Claude Code, Gemini CLI, OpenCode, Kimi CLI, Qwen Code, Amp, Codebuff, Droid, Goose, Hermes, Kilo, OpenClaw, Pi, Grok Build, ZCode, Antigravity, GitHub Copilot, Cline, and DeepSeek Harness (dsh).
- 📊 **Half-hour UTC buckets** - keeps local usage detail while dashboards can still summarize by day.
- 💸 **Cost-aware accounting** - separates fresh input, cached input, cache creation, output, and reasoning output tokens.
- 🧾 **Unpriced model visibility** - unknown models are counted and marked as `unpriced` instead of silently disappearing.
- 🔁 **Incremental automatic sync** - runs a background collector through macOS `launchd` or a Linux systemd user service and uploads new or changed buckets every 10 minutes after the initial backfill.
- 🔑 **Device login or API key upload** - supports browser device linking and `read_write` API tokens.
- 🛠️ **Self-host friendly** - point the CLI at any compatible TokenFlow server URL.

## Supported Sources

| Source | Local data read | Notes |
| --- | --- | --- |
| Codex | `~/.codex/sessions/**/*.jsonl`, `.jsonl.zst`, and nested `archived_sessions` | Streams plain and Zstandard rollouts, distinguishes referenced history from copied fork usage, and preserves compaction accounting. Recorded Standard/Fast/Flex/Ultrafast tiers take precedence over the selected TOML profile fallback and use server-owned model rates. |
| Claude Code | `~/.config/claude/projects/**/*.jsonl`, `~/.claude/projects/**/*.jsonl` | Reads project usage, nested AgentProgress and advisor calls. Uses the reported cache-write total and the TTL breakdown from message iterations. Skips zeroed auto-compaction copies and records inherited through Agent SDK `forkSession`. Supports XDG and explicit config roots. |
| Gemini CLI | `~/.gemini/tmp/**/*.{json,jsonl}` | Reads per-request usage, JSONL settlement records and stats; preserves legacy cumulative session parsing. |
| OpenCode | `~/.local/share/opencode/opencode*.db` and legacy message JSON | Reads legacy and v2 assistant/completed-compaction rows, excludes copied fork rows, and uses uncovered session counters as fallback without overlapping compaction usage. Linked v2 Claude Agent turns already counted in Claude main-thread logs are counted under Claude, including turns that cross midnight. Requires `sqlite3`. |
| Kimi CLI / Kimi Code | `~/.kimi/sessions/**/wire.jsonl` and `~/.kimi-code/sessions/**/wire.jsonl` | Reads legacy `StatusUpdate.token_usage` and turn-level `usage.record` entries, including nested agents. Session snapshots are excluded. |
| Qwen Code | `~/.qwen/projects/*/chats/*.jsonl` and `chats/archive/*.jsonl` | Reads live and archived assistant usage, counting copied sessions once. |
| Amp | `~/.local/share/amp/threads/*.json` | Reads `usageLedger.events[]` or assistant `messages[].usage`. |
| Codebuff | `~/.config/manicode*/projects/**/chat-messages.json` | Reads assistant metadata usage and run-state provider usage. |
| Droid | `~/.factory/sessions/**/*.settings.json` | Reads session token snapshots and keeps the latest snapshot per session. |
| Goose | `~/.local/share/goose/sessions/sessions.db`, macOS Application Support, or Block Goose data | Requires `sqlite3` on `PATH`. |
| Hermes | `~/.hermes/state.db` | Requires `sqlite3` on `PATH`. |
| Kilo | `~/.local/share/kilo/kilo.db` | Requires `sqlite3` on `PATH`. |
| OpenClaw | JSONL sessions under `~/.openclaw`, `~/.clawdbot`, `~/.moltbot`, and `~/.moldbot`; per-agent `openclaw-agent.sqlite` | Tracks model changes per session; SQLite records take precedence over migrated JSONL copies. |
| Pi | `~/.pi/agent/sessions/**/*.jsonl` | Reads assistant, cache-warming, extension, tool, summary and Oh My Pi `model_usage` records. Skips inherited fork entries and derived subagent artifacts. Existing ccusage `pi.stores` configuration adds named stores. |
| Grok Build | `~/.grok/sessions/**/updates.jsonl` | Reads completed turns, splits cache-inclusive input, deduplicates event IDs, and preserves recorded billing ticks. |
| ZCode | `~/.zcode/cli/db/db.sqlite` | Reads completed model-usage ledger rows, supports legacy optional columns and current Z.ai account/builtin plan IDs, and bounds cache slices within inclusive input. |
| Cline | `~/.cline`, editor global storage, or `CLINE_DATA_DIR` | Reads extension task JSON and CLI session JSON. Splits cache-inclusive CLI input and preserves recorded costs. |
| GitHub Copilot | `~/.copilot/session-state/*/events.jsonl`, existing `~/.copilot/otel/**/*.jsonl` | Reads per-call usage receipts and legacy shutdown/checkpoint records. Deduplicates accounting copies and matching OTel calls, preserving recorded AI credits at $0.01 per credit. Complete accounting watermarks recover otherwise unexplained credits from partial exports. |
| Antigravity | Conversation SQLite files under `~/.gemini/antigravity*`, Antigravity config directories, and Orca, T3 Code and ShowAI profiles | Reads generation/step protobuf usage and billed retries, merging response identities and unkeyed turn positions across stores and backups while preserving distinct retry attempts. Unreadable databases are skipped with warnings and cannot authorize historical usage reductions. |
| DeepSeek Harness (dsh) | `~/.dsh/sessions/**/session*.jsonl` or `session*.jsonl.zstd` | Reads Session formats 0–4, routed request and compaction usage, and plain or Zstandard logs. Selects the latest generation, excludes inherited usage and preserves settlement/retry accounting. |

Unreadable files and rejected usage records produce local warnings while healthy usage continues to be collected. Inputs that were only partly read are excluded from coverage checks. Symlinked inputs are followed with cycle and duplicate-file detection.

Temporary read failures are retried on the next collection, including databases whose contents have stayed unchanged after a lock is released.

TokenFlow intentionally does not upload source file paths, session IDs, prompts, or responses.

## Install

TokenFlow requires Node.js 20 or newer.

```bash
npm install -g @renaissancemind/tokenflow
```

If you want OpenCode, Goose, Hermes, or Kilo support, make sure `sqlite3` is available:

```bash
sqlite3 --version
```

From a local checkout before npm publication:

```bash
npm install
npm install -g .
```

`npm install -g .` runs the package `prepare` script, so the TypeScript CLI is compiled before npm links `dist/cli.js`.

## Quick Start

### 1. Link this machine

```bash
tokenflow login
```

By default, `login` uses `https://tokenflow.renaissancemind.ai`. It prints a verification URL and user code, opens the browser when possible, stores the approved device token in `~/.tokenflow/config.json`, then runs one initial `sync`.
Use `--device-name` to avoid uploading your real hostname:

```bash
tokenflow login --device-name "Private Mac"
```

To use a self-hosted server:

```bash
tokenflow login --server-url http://127.0.0.1:8787
```

To link the machine without the initial upload:

```bash
tokenflow login --no-sync
```

### 2. Check what will be scanned

```bash
tokenflow status
```

`status` shows local source paths, parsed event counts, bucket counts, unpriced bucket counts, config location, and remote auth status when a token is configured.

### 3. Sync usage

```bash
tokenflow sync
```

`collect --watch` runs the background collector. It checks source metadata every 15 seconds, reuses persistent per-file checkpoints, resumes append-only plain JSONL logs from their committed byte offsets with bounded head/tail validation, including when a log continues growing during collection, and publishes local statistics without opening Dashboard. Initial collection reads existing history once. Truncation, replacement, parsing-code changes, relevant source settings, and SQLite WAL changes invalidate the affected checkpoints. Changed JSON documents and databases are parsed again; unchanged historical files are reused.

`sync` uses the same checkpoints and uploads changed agent/day scopes as absolute half-hour totals. The server merges them idempotently and retains omitted history, including usage from logs that have been cleaned locally. New collectors also send per-source accounting contributions and SHA-256 coverage proofs, so new usage in a partially cleaned day can be added without recounting retained sources. No transcript text or source paths are uploaded. The background collector uploads every 10 minutes when signed in. Checkpoints live in `~/.tokenflow/collection-cache/`, the atomic Dashboard snapshot in `local-cache.json`, and the upload ledger in `sync-state.json`. Checkpoints contain usage metadata and parser state; transcript text is not cached or uploaded. `collect` performs one local collection without uploading.

Accounting corrections use a monotonically increasing `ACCOUNTING_REVISION` in `src/sync-coverage.ts`. Releases that fix counting must bump this revision. After upgrading, the first successful sync automatically reprocesses available logs and uploads affected history, even when the old upload ledger would otherwise skip it. A source contribution can decrease or change models only when its new digest proves the old bytes are still present; removed sources retain their cloud contribution. Compressed Codex rollouts are hashed after decompression so archival compression preserves identity. Pricing-only changes continue to be applied on the server.

Cloud history predating source attribution is retained conservatively. Once source contributions exactly cover a scope, they become its accounting ledger. History whose raw logs were already deleted cannot be corrected exactly by upgrading a parser; recovery or a targeted, audited repair needs independent evidence. Correction audits preserve affected before/after rows in `snapshot_merge_audits`.

### 4. Install automatic sync

```bash
tokenflow init
```

`init` writes `~/.tokenflow/config.json`, installs the persistent background collector on macOS or Linux, then starts the browser device-link flow unless a token already exists.
It also accepts `--device-name`:

```bash
tokenflow init --device-name "Private Mac"
```

## API Token Mode

Browser device linking is convenient for personal machines. For servers, CI-style machines, or scripted installs, use a `read_write` API key from the TokenFlow server dashboard:

```bash
tokenflow init --server-url https://tokenflow.renaissancemind.ai --api-token tu_api_...
```

Only `read_write` keys can upload usage. `read_only` keys are for dashboards, API reads, and public heatmap embeds; the CLI rejects read-only keys during `init` and `login`.

## Commands

```bash
tokenflow init --server-url https://tokenflow.renaissancemind.ai
tokenflow login --server-url https://tokenflow.renaissancemind.ai
tokenflow login --server-url https://tokenflow.renaissancemind.ai --api-token tu_api_...
tokenflow device-name "Private Mac"
tokenflow device-name "Private Mac" --remote
tokenflow device-name "Private Mac" --local-only
tokenflow sync
tokenflow status
tokenflow sessions --days 7
tokenflow update [--source @renaissancemind/tokenflow@latest|/path/to/TokenFlow]
tokenflow logout
```

| Command | What it does |
| --- | --- |
| `init` | Writes config, installs auto-sync, and optionally starts login. |
| `login` | Links a browser-approved device token or stores a validated upload API token, then runs an initial sync unless `--no-sync` is set. |
| `device-name` | Updates the local device name used by future uploads. In an interactive terminal it asks once whether to update the current server device too; use `--remote` or `--local-only` for scripts. |
| `sync` | Parses local usage, builds UTC half-hour buckets, uploads new or changed buckets, and updates `lastSyncAt`. |
| `status` | Prints local config, source availability, bucket counts, auth status, and unpriced models. |
| `sessions` | Reports local Codex tokens and estimated API cost by session and recorded working directory. |
| `update` | Reinstalls the global package and refreshes the auto-sync scheduler. |
| `logout` | Removes local upload tokens while keeping non-secret config. |

`tokenflow sessions` defaults to the last seven calendar days, including today. Each row identifies the session, project path, and usage within the dates selected. Older sessions appear when they have usage during the range. Use `--from YYYY-MM-DD --to YYYY-MM-DD` for custom dates, `--time-zone Asia/Singapore` to override the local time zone, and `--json` for machine-readable output. The report uses the latest completed local collection, or reads the local Codex logs on demand when no snapshot is available. Session titles, IDs, and paths stay on this device.

### Export token counts by model

Use `sessions --model-tokens` to get JSON grouped by agent and model, including when a session switched models. The export omits titles, paths, IDs and dollar amounts. It uses the same local data and date filters as `sessions`. Check `skippedLogs` for incomplete coverage. Model names and usage volumes can still be sensitive.

```bash
tokenflow sessions --agent codex --from 2026-10-12 --to 2026-10-18 --time-zone UTC --model-tokens > counts.json
```

Counts retain each agent's conventions. For Codex, input includes cache reads and writes, and output already includes reasoning. This example prepares separate buckets for standard text pricing with [jq](https://jqlang.org/).

```bash
jq -e '
  if .skippedLogs != 0 or (.models | length) == 0 then error("Check log coverage") else
    [.models[] |
      if .agent != "codex" or .cacheCreation1hTokens != 0 or .extraTotalTokens != 0
      then error("Check token accounting") else
      {model, input: (.inputTokens - .cachedInputTokens - .cacheCreationTokens),
       cache_read: .cachedInputTokens, cache_write: .cacheCreationTokens, output: .outputTokens}
      end]
  end' counts.json > usage.json
```

For example, [Reduce AI Costs](https://github.com/cheaper-inference/reduce-ai-costs) can compare this volume at provider list prices and Cheaper Inference rates. In a directory containing just the export and a local price snapshot, run `reduce-ai-costs --usage usage.json --catalog prices.json --days 7`. This projects seven complete days over 30 days. Aggregation loses per-request tiers and context lengths, and the estimate excludes subscription terms.

## Pricing Model

TokenFlow calculates costs locally before upload.
The hosted dashboard recalculates costs from uploaded token counts using the server's current pricing table. The local table supports offline estimates and `status`; hosted price-only updates do not require a collector upgrade. Historical server estimates cannot recover pricing signals that an older collector never uploaded.

New collectors fetch the configured server's public pricing catalog during sync and cache it in `pricing-catalog.json`. The current rates and context thresholds determine token splits before aggregation; server catalog updates are picked up through a version ETag. Offline status uses the cached catalog, while older servers without the catalog endpoint retain bundled estimates. The catalog request sends no usage data or authentication token. Existing ccusage Pi store-path settings are supported; ccusage's per-user price overrides do not change the hosted server's price policy.

- Built-in pricing covers known Codex, Claude, Gemini, OpenCode, and cc-switch-inspired
  third-party coding/provider model IDs including DeepSeek, Kimi K2, MiniMax, GLM,
  Qwen, Doubao, StepFun, MiMo, Grok, Mistral, and Cohere.
- Unknown models are still counted and uploaded with `pricing_status: "unpriced"`.
- Unpriced buckets record cost as `$0.000000` so token totals remain accurate and cost gaps stay visible.
- Cost calculation follows ccusage-style token accounting: fresh input, output, cache read, cache creation, optional 200k+ pricing tiers, and 1-hour cache creation at 2x input price when a source reports cache creation duration.
- For Codex and Gemini, cached input can be included in reported input and is separated before cost calculation to avoid double-counting.
- Kimi CLI keeps `kimi-for-coding` as the displayed model, while pricing resolves to K2.5 before `2026-04-20T15:28:10.072Z` and K2.6 after that cutoff, matching ccusage's documented mapping.

## Configuration

Environment overrides:

| Variable | Purpose |
| --- | --- |
| `TOKENFLOW_HOME` | Local state directory. Defaults to `~/.tokenflow`. |
| `TOKENFLOW_SERVER_URL` | Default server URL. |
| `TOKENFLOW_AUTO_SYNC_COMMAND` | Command written into launchd/systemd. Defaults to `tokenflow sync --auto`. |
| `TOKENFLOW_SYNC_MAX_BUCKETS` | Maximum changed buckets uploaded per sync. Defaults to `60` to keep first-time backfills Cloudflare-friendly. |
| `TOKENFLOW_REQUEST_TIMEOUT_MS` | HTTP request timeout for TokenFlow server calls. Defaults to `30000`. |
| `TOKENFLOW_UPDATE_SOURCE` | Package/source used by `tokenflow update` when `--source` is omitted. |
| `CODEX_HOME` | Codex config home. Defaults to `~/.codex`. |
| `CLAUDE_HOME` | Explicit Claude config home; takes precedence over other Claude roots. |
| `CLAUDE_CONFIG_DIR` | Claude config roots, comma-separated. Expands `~` and accepts the `projects/` directory itself. Replaces default discovery. |
| `XDG_CONFIG_HOME` | Claude discovery defaults to its `claude/projects/` directory plus `~/.claude/projects/`; defaults to `~/.config`. |
| `GEMINI_HOME` | Gemini config home. Defaults to `~/.gemini`. |
| `OPENCODE_DB` | Explicit OpenCode SQLite database path. |
| `OPENCODE_HOME` | OpenCode data home. Defaults to `~/.local/share/opencode`. |
| `KIMI_DATA_DIR` | Kimi data root, or comma-separated roots. Defaults to `~/.kimi` and `~/.kimi-code`. |
| `GEMINI_DATA_DIR` | Gemini JSON/JSONL discovery directories, or comma-separated directories. Defaults to `~/.gemini/tmp`; `GEMINI_HOME` remains supported. |
| `GROK_HOME` | Grok Build home. Defaults to `~/.grok`. |
| `ZCODE_HOME` | ZCode home, or comma-separated roots. Defaults to `~/.zcode`. |
| `CLINE_DATA_DIR` | Comma-separated Cline data roots; an explicitly empty value disables discovery. |
| `COPILOT_HOME` | Copilot data root. Defaults to `~/.copilot`. |
| `COPILOT_OTEL_FILE_EXPORTER_PATH` | Optional existing OTel JSONL file to read; TokenFlow does not enable export. |
| `ANTIGRAVITY_DATA_DIR` | Comma-separated Antigravity roots or conversation directories. Overrides discovery in the default Gemini, XDG, Orca, T3 Code and ShowAI directories. Discovery also checks agent profiles under an app's configured `ORCA_USER_DATA_PATH` or `T3CODE_HOME`. |
| `QWEN_DATA_DIR` | Qwen data root, or comma-separated roots. Defaults to `~/.qwen`. |
| `AMP_DATA_DIR` | Amp data root, or comma-separated roots. Defaults to `~/.local/share/amp`. |
| `CODEBUFF_DATA_DIR` | Codebuff/Manicode data root or `projects` root, comma-separated. Defaults to `~/.config/manicode`, `~/.config/manicode-dev`, and `~/.config/manicode-staging`. |
| `DROID_SESSIONS_DIR` | Droid sessions root, or comma-separated roots. Defaults to `~/.factory/sessions`. |
| `GOOSE_PATH_ROOT` | Goose root used to resolve `data/sessions/sessions.db`. |
| `HERMES_HOME` | Hermes home, or comma-separated homes. Defaults to `~/.hermes`. |
| `KILO_DATA_DIR` | Kilo data root, or comma-separated roots. Defaults to `~/.local/share/kilo`. |
| `OPENCLAW_DIR` | OpenClaw-compatible roots, comma-separated. Defaults to `~/.openclaw`, `~/.clawdbot`, `~/.moltbot`, and `~/.moldbot`. |
| `PI_AGENT_DIR` | Pi agent sessions root, or comma-separated roots. Defaults to `~/.pi/agent/sessions`. |
| `DSH_HOME` | dsh homes, comma-separated. Defaults to `~/.dsh`; sessions are read under `sessions/`. |
| `DSH_SESSIONS_DIR` | Custom dsh session roots, comma-separated; overrides `DSH_HOME`. |
| `XDG_DATA_HOME` | Used to resolve OpenCode data when `OPENCODE_DB` and `OPENCODE_HOME` are unset. |

Existing `TOKENUSAGE_*` variables are still accepted as compatibility fallbacks.

### Local checkout in auto-sync

Before publishing to npm, pin the scheduler to this checkout:

```bash
TOKENFLOW_AUTO_SYNC_COMMAND="node /Users/chunqiu/Documents/workspace/TokenFlow/dist/cli.js sync --auto" \
  tokenflow init --server-url https://tokenflow.renaissancemind.ai
```

After publishing, the default scheduler command can use npm:

```bash
npx --yes @renaissancemind/tokenflow init --server-url https://tokenflow.renaissancemind.ai
```

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
node dist/cli.js status
```

The source is a small TypeScript CLI:

- `src/cli.ts` - command routing and user-facing behavior.
- `src/file-scan.ts` - local agent discovery and parsing entrypoint.
- `src/sources/*` - source-specific parsers.
- `src/usage-buckets.ts` - UTC bucket aggregation.
- `src/pricing.ts` - pricing resolution and cost calculation.
- `src/api.ts` - device flow, token validation, and ingest calls.
- `src/scheduler.ts` - macOS launchd and Linux systemd timer installation.

## Limitations

- OpenCode, Goose, Hermes, and Kilo database reads require the `sqlite3` CLI.
- Qoder is not currently treated as a token source because ccusage has no Qoder adapter and public Qoder APIs expose credits/usage events rather than local input/output/cache token logs.
- Automatic sync is installed only on macOS and Linux; other platforms can run `tokenflow sync` manually or wire their own scheduler.
- Costs for unknown model IDs are intentionally marked `unpriced` until a pricing rule exists.

## Documentation

This README is the primary user documentation for the CLI. For implementation details, start with the focused tests in `test/` and the TypeScript modules in `src/`.

## Contributing

Issues and pull requests are welcome. Please include a focused test for parser, pricing, scheduler, or command behavior changes.

## License

Licensed under the [Apache License 2.0](LICENSE). Third-party license notices are retained in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Acknowledgements

Parts of TokenFlow's implementation and product flow were informed by the excellent work in
[cc-switch](https://github.com/farion1231/cc-switch) and
[vibe-usage](https://github.com/vibe-cafe/vibe-usage). Local-source discovery, token-field mapping,
and pricing behavior also reference [ccusage](https://github.com/ryoppippi/ccusage). These projects
are MIT-licensed; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
