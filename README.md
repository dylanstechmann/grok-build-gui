# Grok Build GUI (VS Code extension + Web / iPhone PWA)

> **Personal hobby & learning project.** Built with AI-assisted development to provide a zero-dependency local chat GUI and VS Code extension (`v0.8.4`) for the [Grok Build CLI](https://x.ai/cli). It drives the already-signed-in `grok` binary on your local/container grok.com subscription — no separate API keys or extra stored credentials.

## What it does

- Activity Bar icon (the sparkle mark, like Cline/Kilo) that opens the chat in
  the sidebar; the same UI is also available as a wide editor panel via
  `Grok: Open Chat in Editor`.
- `Grok: Open Chat` (`Ctrl+Alt+G` / `Cmd+Alt+G`) or the status-bar button
  focuses the sidebar chat. Each turn runs
  `grok -p --output-format streaming-messages-json` (with
  `--include-partial-messages` when `grokBuild.streamPartial` is enabled).
- Streams assistant text, a collapsible reasoning trace, and tool cards
  (shell/read/edit/…) with results.
- Model picker (`grok-4.7`, `grok-4.7-build-fast`, `grok-4.6`) and permission
  mode selector (`tools: auto`, `edits: auto`, `auto-review`, `plan`, `strict`, `ask`).
- Multi-turn continuity through `--resume <session-id>`; per-workspace session
  and transcript persistence.
- **Conversation history**: durable per-workspace history list (🕒 button) with
  search, Today/Yesterday/This-week grouping, Pin, Fork, Export, inline delete
  confirmation, and keyboard focus restoration. Metadata is stored in
  `workspaceState` (`grokBuild.conversations.v2`) and full transcripts are
  persisted atomically as compact JSON files under
  `<workspace>/.grok-build-history/`, surviving VS Code window reloads *and*
  Docker container restarts.
- **Slash commands & Workbench**: quick-action steering and utility chips
  (`Plan`, `Deep`, `Review`, `Team`, `Boost`, `Compact`, `Usage`, `Context`)
  that preserve composer drafts, plus collapsible drawers (collapsed by default
  for an uncluttered chat viewport) for:
  - **Commands**: an in-flow, resizable command & skill browser (`Shorter` /
    `Taller` presets plus top vertical drag/keyboard resize handle) covering
    `/plan`, `/deep-planning` (`/deepplan`), `/review`, `/review-team`,
    `/boost`, `/search`, `/mcp`, `/context-window`, `/usage`, `/settings`,
    `/history`, `/login`, `/logout`, `/privacy`, `/timestamps`,
    `/always-approve`, `/auto-review`, `/multiline`, `/compact`, `/model`,
    `/new`, `/export`, `/effort`, `/skills`, aliases (`/cost`, `/config`,
    `/preferences`, `/prefs`, `/ml`, `/yolo`, `/auto`, `/m`, `/md`), and
    user-invocable `SKILL.md` skills discovered from `~/.grok/skills/` and (in
    trusted workspaces) `<workspace>/.grok/skills/`. Navigate with ↑↓, Tab
    completes (preserving zero-arg commands without trailing spaces), Enter
    sends. Multiline arguments/code fences after steering and skill commands are
    preserved verbatim. Unknown slash commands are passed through to the CLI as
    literal text.
  - **Code Search & Embeddings Controls** (`lib/semantic.js`, `lib/code-index.js`):
    optional local semantic code search and shared Kilo LanceDB integration via
    the local embedding proxy (`http://127.0.0.1:8311/healthz`), featuring source
    selection (`auto` / `kilo` / `local` / `off`), Kilo DB picker with subfolder
    `--prefix` filtering, live `/healthz` telemetry + trusted `Start Proxy` /
    `Stop Proxy` / `Check` / `Copy Cmd`, two-step confirmed `Build Index` /
    `Re-index` / `Clear Local Index` with live batch progress & `Cancel`,
    configurable `[Code search]` prompt hint injection (`off` / `first-turn` /
    `always`), `Max results` / `Min score` controls, and a dedicated inline
    search box returning structured clickable `file:line` results.
  - **MCP Servers** (`lib/mcp-selection.js`): lists configured Grok MCP servers
    via `grok mcp list` (stripping command paths, URLs, and tokens) and toggles
    individual servers cleanly via official `grok mcp enable <name>` /
    `grok mcp disable <name>` CLI subcommands (never mutating `~/.grok/config.toml`
    or other tools' configs directly).
- **Unfocused-window completion alerts (VS Code)**: shows an information toast
  with a **Show** button when a turn completes or errors while the VS Code
  window is unfocused.
- **Context window / stats**: composer footer shows model & permission-mode
  pickers (keeping the topbar compact and single-row in narrow 300–360px
  sidebars), cumulative turns, cache-aware token counts, cost, and
  context-window usage percentage (populated via stream metadata,
  `~/.grok/models_cache.json`, and `grok usage <session-id>`).
- **Settings panel & Web Preferences** (⚙ button or `/settings` / `/preferences`):
  multi-tab VS Code editor panel (General + Embeddings, Auth, History, About)
  with dirty-form protection, unsaved-change Back confirmation, persistent
  validation alerts, and quote-aware `extraArgs`; plus an interactive **Web
  Preferences** modal dialog in standalone Web / PWA mode.
- `Grok: Ask About Selection` (`Ctrl+Alt+A` / `Cmd+Alt+A`) from the editor
  context menu or keyboard shortcut.
- `Grok: Use Terminal Output as Context` copies terminal selection, falling back
  to `copyLastCommandOutput`, then `selectAll` → `copySelection` → `clearSelection`.
- **Standalone Web GUI & iPhone Home Screen PWA** (`web/server.js`): runs
  outside VS Code with feature parity (`/history`, `/compact`, `/export`,
  `/skills`), immutable delta SSE catch-up (`<bootId>:<epoch>:<seq>`),
  opt-in VS Code Simple Browser framing (`--allow-simple-browser`), Tailscale
  Serve HTTPS support, and iOS 16.4+ Web Push / `--notify-webhook` alerts.
- **Authenticated loopback Live Session IPC** (`lib/live-ipc.js`, `v0.8.1`/`v0.8.2`):
  auto-starts on `127.0.0.1:0` in trusted VS Code workspaces (`onStartupFinished`)
  and in `web/server.js --trust-workspace` so local control planes can observe
  and drive active sessions via `~/.grok/gui-live/*.json`.
- **`Grok Build` Output channel & container/remote hygiene**: structured
  diagnostics in VS Code's `Grok Build` Output channel with automatic secret
  redaction, Remote/Container `MACHINE_SETTINGS` isolation (`executablePath` and
  `extraArgs` never inherit local host `globalValue`), and automatic UTF-8
  locale + non-`cwd` `PATH` sanitization.

## Requirements

- The `grok` CLI on PATH (or set `grokBuild.executablePath`).
- Signed in once: `grok login --device-auth`.

## Commands & Shortcuts

| Command | Shortcut | Purpose |
|---|---|---|
| `Grok: Open Chat` | `Ctrl+Alt+G` (`Cmd+Alt+G`) | Focus the Grok icon view in the Activity Bar |
| `Grok: Open Chat in Editor` | — | Open the chat as a wide editor panel |
| `Grok: New Chat` | — | Clear the session and transcript |
| `Grok: Stop Current Turn` | `Esc` (in chat) | Kill the running turn or cancel summarization |
| `Grok: Ask About Selection` | `Ctrl+Alt+A` (`Cmd+Alt+A`) | Prefill a prompt with the selected code |
| `Grok: Pick Model` | — | Choose the model for future turns |
| `Grok: Sign In (device code)` | — | Launch `grok login --device-auth` directly in a terminal |
| `Grok: Open Settings Panel` | — | Multi-tab settings (General/Auth/History/About) |
| `Grok: Sign Out` | — | Run `grok logout` (clears CLI credentials) |
| `Grok: Use Terminal Output as Context` | — | Paste terminal selection / last command output into the composer |
| `Grok: Export Current Conversation as Markdown` | — | Write the current chat to `~/.grok-build-exports/` (mode `0600`) |
| `Grok: Clear Conversation History` | — | Delete all saved conversations (modal confirmation) |

## Slash commands

Type `/` in the composer for an accessible combobox dropdown. All built-in
commands below work in both the VS Code extension and the standalone Web GUI.

| Command | Behaviour |
|---|---|
| `/plan [task]` | Plan the work, then carry it out in this turn (raises low/medium/empty effort to `high` for that turn) |
| `/deep-planning [task]` (`/deepplan`) | Inspect carefully, write a concrete plan, then finish the work in this turn |
| `/review [target]` | Review the current changes and fix problems found in this turn |
| `/review-team [target]` | Review correctness, security, and tests, then fix clear problems in this turn |
| `/boost [task]` | Work autonomously until the task is done or truly blocked |
| `/search <question>` | Search the workspace via the local code index or shared Kilo index (trusted workspaces only; executes immediately even while a turn is busy) |
| `/mcp` | List MCP servers configured for Grok (updates the MCP drawer and emits a redacted summary notice for chat & Live IPC) |
| `/context-window` | Show context window size + % used (executes immediately even while busy) |
| `/usage` (`/cost`) | Session token/cost totals via `grok usage <sid>` (executes immediately even while busy) |
| `/settings` (`/config`, `/preferences`, `/prefs`) | Open the Settings panel (VS Code) or the interactive Web Preferences dialog (Web) |
| `/history` | Open the conversation history overlay (search, pin, fork, export, delete) |
| `/login` | Launch `grok login --device-auth` in a terminal (or show instructions in Web) |
| `/logout` | Run the real `grok logout` and mark signed out |
| `/privacy` | Shows credential and history storage info |
| `/timestamps <off\|minimal\|on>` | Display timestamps on turns (`off`, `minimal` HH:MM, or `on` HH:MM:SS), updating existing turns live |
| `/always-approve` (`/yolo`) | Set permission mode to `bypassPermissions` |
| `/auto-review` (`/auto`) | Set permission mode to `auto` |
| `/multiline` (`/ml`) | Hint: Shift+Enter newline, Enter sends |
| `/compact` | Summarize so far via a one-shot grok call (cancellable via Stop/Esc), continue in a fresh seeded session |
| `/model <id>` (`/m`) | Switch model; no argument lists available models |
| `/new` | Start a new chat (clears session + transcript) |
| `/export` (`/md`) | Export the current conversation as Markdown (file in VS Code, download in Web) |
| `/effort <low\|medium\|high\|xhigh>` | Set `--reasoning-effort` for subsequent turns; no argument clears it |
| `/skills` | List discovered user-invocable skills |

Anything else starting with `/` is sent to the model as literal text.

## Authoring User-Invocable Skills (`SKILL.md`)

Grok Build discovers custom slash commands from:
1. **Personal skills (always loaded, highest precedence):** `~/.grok/skills/<skill-folder>/SKILL.md`
2. **Workspace skills (trusted workspaces / `--trust-workspace` only):** `<workspace>/.grok/skills/<skill-folder>/SKILL.md`

Personal skills always take precedence over workspace skills. Security and
control built-ins and their aliases (such as `/settings`, `/config`, `/login`,
`/logout`, `/model`, `/m`, `/always-approve`, `/yolo`, `/mcp`, `/search`,
`/cost`, `/md`) can never be shadowed by skills, while user or trusted-workspace
`SKILL.md` skills (such as a custom `review-team` skill) take precedence over
the non-security steering shortcuts (`/plan`, `/deep-planning`, `/review`,
`/review-team`, `/boost`). Symlinked skill directories or `SKILL.md` files (or
files > 64 KB) are skipped.

Example `~/.grok/skills/review-diff/SKILL.md`:

```markdown
---
name: review-diff
description: Review staged git changes for bugs and edge cases
user-invocable: true
argument-hint: [focus-area]
---
Inspect `git diff --staged` and list concrete bugs, regressions, or missing tests.
Keep feedback terse and actionable.
```

Invoke with `/review-diff security` in either VS Code or the Web GUI (with
`--trust-workspace` for repo skills).

## Workbench: Commands, Code Search & MCP Servers

The workbench below the transcript starts with `Commands`, `Code`, and `MCP`
collapsed by default to preserve vertical chat space (with narrow-sidebar
accordion behavior):

- **Quick-action chips**: clicking steering chips (`Plan`, `Deep`, `Review`,
  `Team`, `Boost`) prepends the command to any existing composer draft instead
  of wiping it; utility chips (`Compact`, `Usage`, `Context`) dispatch directly
  without touching your draft.
- **Commands drawer**: click **Commands** (or type `/`) to open the in-flow
  command/skill list. Resize it with **Shorter** / **Taller** or by dragging
  the resize bar at the **top** of the Commands drawer (or focusing the handle
  and pressing `ArrowUp` / `ArrowDown` / `Home` / `End`). Pressing Enter while
  browsing normal text or `/search <query>` submits your message cleanly
  instead of overwriting it.
- **Code Search & local embedding proxy**: optional local semantic search uses
  a local embedding proxy at `http://127.0.0.1:8311/healthz` and passes
  `--proxy-only` so the extension never reads an API key. Choose `Auto`,
  `Shared Kilo`, `Local`, or `Off`, select a specific Kilo LanceDB database
  (discovered via `kilo-query.js --list`), configure `[Code search]` prompt
  hint injection (`off` / `first-turn` / `always`), set `Max results` (`1–50`)
  and `Min score` (`0.0–1.0`), or search directly from the inline Code Search
  box with clickable `file:line` results.
  - Start the local proxy manually (or via trusted **Start Proxy** / **Stop Proxy**
    buttons in the Code drawer):
    `(set -m; python3 /workspace/.agent-tools/semantic-search/embedding-proxy/proxy.py > /tmp/embedding-proxy.log 2>&1 &)`
  - Supported environment overrides for shared semantic helpers:
    - `SEMANTIC_NODE=/path/to/node` — system Node binary for external LanceDB
      helpers (bypassing VS Code's Electron `process.execPath`).
    - `KILO_LANCE_ROOT=/path/to/lancedb` — override the Kilo LanceDB root
      directory (`~/.local/state/kilo/indexing/lancedb`).
    - `KILO_LANCE_ENTRY=/path/to/@lancedb/lancedb/dist/index.js` — override the
      `@lancedb/lancedb` JS entry point used by `kilo-query.js`.
  - Opening the view never triggers indexing. **Check** re-probes `/healthz`
    and index stats fresh; **Build Index** / **Re-index** requires two-step
    confirmation, streams live batch progress, switches to **Cancel** while
    indexing, and allows building a dedicated local folder index even when a
    workspace-wide, incompatible, or empty Kilo DB exists; **Clear Local Index**
    also requires two-step confirmation.
- **MCP Servers drawer**: lists servers from `grok mcp list` (names, transport,
  and enabled state only) and saves checkbox toggles via `grok mcp enable <name>`
  and `grok mcp disable <name>` for changed servers only, then refreshes from
  `grok mcp list` so the UI always reflects the real saved CLI state.

## Settings

| Setting | Scope | Default | Notes |
|---|---|---|---|
| `grokBuild.executablePath` | machine | auto | Path to `grok` binary (`~` expanded); empty resolves `~/.local/bin/grok`, `~/.grok/bin/grok`, then non-`cwd` PATH (`grok.exe`/`grok.cmd` on Windows) |
| `grokBuild.defaultModel` | user/workspace | CLI default | Passed as `-m` |
| `grokBuild.permissionMode` | application | `bypassPermissions` | `plan` is read-only |
| `grokBuild.showThinking` | user/workspace | `true` | Render the reasoning trace |
| `grokBuild.extraArgs` | machine | `[]` | Extra CLI flags per turn (quote-aware via shared `media/extra-args.js`) |
| `grokBuild.autoIncludeActiveFile` | application | `false` | Prepend active workspace editor file (up to 8000 chars); files outside workspace and sensitive files (`.env`, `*.env`, keys, `.git-credentials`, `.ssh`/`.aws`/`.kube`/`.grok`, `gh/hosts.yml`, etc.) are excluded |
| `grokBuild.contextWindowTokens` | user/workspace | `0` | `0` = auto-detect from CLI / `~/.grok/models_cache.json`, `-1` = hide bar, positive = override |
| `grokBuild.compactModel` | user/workspace | CLI default | Model for `/compact` and fork summaries (runs on your subscription) |
| `grokBuild.streamPartial` | user/workspace | `true` | Pass `--include-partial-messages` for token-by-token streaming |
| `grokBuild.reasoningEffort` | user/workspace | CLI default | `low`, `medium`, `high`, or `xhigh` |
| `grokBuild.maxHistory` | user/workspace | `200` | Maximum saved conversations per workspace (`10`–`1000`) |
| `grokBuild.timestamps` | user/workspace | `off` | Turn timestamps (`off`, `minimal`, `on`) |
| `grokBuild.embeddings.source` | user/workspace | `auto` | Code search index source (`auto`, `kilo`, `local`, `off`) |
| `grokBuild.embeddings.kiloDb` | user/workspace | `""` | Optional specific Kilo LanceDB database directory name (empty = auto-select) |
| `grokBuild.embeddings.autoHint` | application | `first-turn` | When to prepend `[Code search]` CLI hints in trusted workspaces (`off`, `first-turn`, `always`) |
| `grokBuild.embeddings.searchLimit` | user/workspace | `8` | Max code search matches per query (`1`–`50`) |
| `grokBuild.embeddings.searchMinScore` | user/workspace | `0.35` | Minimum cosine similarity score (`0.0`–`1.0`) |

## Web GUI & iPhone Home Screen PWA (no VS Code reload)

The same chat UI runs standalone outside VS Code, surviving VS Code reloads and
working over Tailscale Serve on an iPhone Home Screen PWA.

### Local browser or VS Code Simple Browser

```bash
# Default strict mode (X-Frame-Options: DENY, loopback 127.0.0.1 only)
node web/server.js --cwd /workspace/<repo> --port 8765
npm run web -- --cwd /workspace/<repo>

# Opt in to VS Code Simple Browser iframe framing:
node web/server.js --cwd /workspace/<repo> --port 8765 --allow-simple-browser
```

It prints a tokenized URL with a `#t=` fragment (and writes it atomically with
mode `0600` to `~/.grok/gui-web-url`, unlinked on shutdown). When an explicit
`--token` or `--token-file` is supplied, the secret is never printed to stdout
and `#t=` is omitted from `~/.grok/gui-web-url` (which records only the base
`http://<host>:<port>/` URL). The browser strips `#t=` (and legacy `?t=`) from
the URL immediately, exchanges the token at `POST /api/auth` for a 24-hour
`HttpOnly; SameSite=Strict` session cookie (`grok_sid`) plus `X-Grok-CSRF`
header (revocable via CSRF-protected `POST /api/auth/logout`), and
automatically falls back to a per-tab `sessionStorage` token inside cross-site
VS Code Simple Browser iframes (requesting a short-lived single-use
`POST /api/events/ticket` for SSE connections so the long-lived token stays out
of query strings). Legacy `?t=` query-string token authentication is restricted
strictly to `GET /api/events`; all other `/api/*` endpoints require session
cookies (plus `X-Grok-CSRF` on mutations) or `X-Grok-Token` /
`Authorization: Bearer`.

Click ⚙ (or run `/settings` / `/preferences`) in Web mode to open the
interactive **Web Preferences** modal (model, unlocked permission mode,
reasoning effort, timestamps, thinking trace, streaming, summary model, max
history, and embeddings controls). Without `--trust-workspace`, the web server
defaults to read-only `plan` mode and refuses elevated modes
(`bypassPermissions`, `acceptEdits`, `auto`); passing `--mode <mode>` locks the
permission mode server-side (rejecting `setMode`, `/always-approve`, and
`/auto-review` escalations with HTTP `403`).

### Tailscale Serve + iPhone Home Screen PWA

1. Start the server bound to loopback `127.0.0.1` with your Tailscale MagicDNS
   host/origin and proxy trust enabled:

```bash
node web/server.js \
  --cwd /workspace/<repo> \
  --port 8765 \
  --allowed-hosts mylaptop.tailnet-name.ts.net \
  --public-origin https://mylaptop.tailnet-name.ts.net \
  --trust-proxy \
  --trust-workspace
```

2. Expose privately to your tailnet with automatic Let's Encrypt HTTPS *(never
   use `tailscale funnel`, which exposes publicly)*:

```bash
tailscale serve --bg http://127.0.0.1:8765
```

3. On iPhone Safari, open `https://mylaptop.tailnet-name.ts.net`, tap **Share →
   Add to Home Screen**, then launch **Grok** from your Home Screen.
4. Because iOS isolates cookies between Safari and installed Home Screen PWAs,
   enter the access token once in the inline pairing modal. Your PWA stores its
   `HttpOnly; Secure; SameSite=Strict` session cookie, reconnects over delta SSE
   (`?after=<bootId>:<epoch>:<seq>`) within milliseconds when switching back from
   Messages/Maps, and supports touch-sized (`44px`) controls and safe-area insets.
5. **Turn-completion alerts (optional):**
   - **iOS 16.4+ Web Push:** install the optional isolated dependency inside
     `web/` (`cd web && npm install`) and tap the 🔔 **Enable Alerts** button in
     the installed PWA.
   - **Webhook fallback (`ntfy` / Pushover):** pass `--notify-webhook https://ntfy.sh/<your-private-topic>`
     (zero extra dependencies).

### Web Server CLI Flags

| Flag | Default | Purpose |
|---|---|---|
| `-h`, `--help` | — | Print usage and exit `0` without touching files |
| `--cwd <path>` | `process.cwd()` | Working directory for `grok` turns |
| `--port <n>` | `8765` | Listen port (auto-retries +10 on `EADDRINUSE`) |
| `--bind <ip>` | `127.0.0.1` | Bind IP (non-loopback rejected without `--allowed-hosts`/`--public-origin`) |
| `--token <str>` / `--token-file <path>` | random 32-hex | Access token (`>= 16` chars enforced; omitted from stdout and `~/.grok/gui-web-url`) |
| `--mode <mode>` | `plan` (or `bypassPermissions` with `--trust-workspace`) | Lock permission mode server-side (fail-closed on invalid values or elevated modes without `--trust-workspace`; rejects runtime escalations with HTTP 403) |
| `--allowed-hosts <csv>` | loopback only | Additional allowed `Host` headers |
| `--public-origin <csv>` | same host only | Additional allowed `Origin` URLs (e.g. Tailscale Serve HTTPS origin; rejects non-loopback `http://` downgrade) |
| `--allow-simple-browser` | `false` | Omit `X-Frame-Options` and set CSP `frame-ancestors` for VS Code Simple Browser |
| `--trust-workspace` | `false` | Enable workspace `<cwd>/.grok/skills/`, `<cwd>/.grok-build-history/` sync, local code search/indexing, MCP listing/toggling, and loopback Live IPC (`~/.grok/gui-live/*.json`) |
| `--trust-proxy` | `false` | Trust rightmost `X-Forwarded-Proto` / `X-Forwarded-For` from loopback reverse proxy |
| `--compact-model <id>` | CLI default | Model used for `/compact` and fork summaries |
| `--max-history <n>` | `200` | Max saved conversations (`10`–`1000`) |
| `--no-stream-partial` | streaming on | Disable `--include-partial-messages` |
| `--extra-arg <arg>` / `--extra-args <str>` | `[]` | CLI-only extra args forwarded verbatim (up to 64, never web-mutable) |
| `--notify-webhook <url>` | none | POST turn-completion/error alerts to a webhook URL |

Per-cwd web state persists atomically in `~/.grok/web-state/<sha256(cwd).slice(0,16)>.json`
(mode `0600`), importing read-only from legacy `~/.grok/gui-web-state.json` on
first run.

## Live Session IPC (`v0.8.1` / `v0.8.2`)

To let local tools and companion control planes attach to a running Grok Build
session without duplicating CLI turns, `lib/live-ipc.js` starts an
authenticated, loopback-only (`127.0.0.1:0`) HTTP/SSE control server in:

- **Trusted VS Code workspaces** (automatically on `onStartupFinished`, or when
  workspace trust is later granted; automatically refreshes discovery on
  `onDidChangeWorkspaceFolders`).
- **Standalone Web mode** only when launched with `--trust-workspace`.

### Discovery file

Each active instance writes an atomic, symlink-checked, POSIX-UID-verified
discovery JSON (`0700` dir, `0600` file) to:

```text
~/.grok/gui-live/<sha256(resolvedCwd).slice(0,16)>-<pid>.json
```

Schema (`version: 1`): `{ version, pid, port, token, cwd, mode, startedAt }`.
Stale files from dead PIDs are pruned on startup, and shutdown unlinks only
files still owned by the current PID and token.

### Endpoints & authorization

Every request enforces loopback `Host` and `Origin` headers plus
`Authorization: Bearer <token>` or `X-Grok-Token: <token>`:

| Endpoint | Behaviour |
|---|---|
| `GET /api/live/state` | Returns `{ ok, mode, cwd, busy, state, transcriptTail }` |
| `GET /api/live/events` | SSE stream with `Last-Event-ID` / `?after=` ring-buffer replay (4 MiB buffer cap, 32-client cap, backpressure protection) |
| `POST /api/live/send` | Sends a prompt or safe slash command (`403` if untrusted, `409` if busy, `415` non-JSON, `413` > 1 MB, `400` for UI-only or privilege-mutating slash commands `/settings`, `/config`, `/preferences`, `/prefs`, `/login`, `/logout`, `/always-approve`, `/yolo`, `/auto-review`, `/auto`, `/history`, `/export`, `/md`) |
| `POST /api/live/stop` | Stops the active turn or summary (`403` if untrusted) |
| `POST /api/live/new` | Clears and starts a new conversation (`403` if untrusted; `409` while busy unless `?force=true` or JSON `{ "force": true }`) |

## Security notes

- **Workspace trust, Remote `MACHINE_SETTINGS` & setting scopes**:
  `executablePath` and `extraArgs` are machine-scoped (`MACHINE_SETTINGS` — in
  Remote/Container VS Code hosts they never fall back to local host
  `globalValue` when `globalRemoteValue` is unset), `permissionMode` and
  `autoIncludeActiveFile` are application-scoped, and workspace overrides for
  these keys are ignored. In untrusted workspaces, Grok Build refuses to spawn
  the CLI, skips Live IPC, shows an untrusted banner (preserving composer
  drafts), and skips loading repo `.grok/skills/` and `.grok-build-history/`.
- **UTF-8 locale, `PATH` sanitization & secret-redacted logging**: child
  processes and sign-in terminals prepend `~/.local/bin` and `~/.grok/bin`,
  strip relative and current-working-directory `PATH` entries, and normalize
  empty/`C`/`POSIX` locales to `C.UTF-8` (Linux) or `en_US.UTF-8` (macOS). Both
  `web/server.js`, `lib/semantic.js`, `lib/mcp-selection.js`, and the VS Code
  `Grok Build` Output channel scrub `Bearer`, `sk-or-v1-*`, `pplx-*`, `xai-*`,
  `ghp_*`, `github_pat_*`, `api_key`, `X-Grok-Token`, `X-Grok-CSRF`,
  `grok_sid`/`grok_csrf` cookies, and `?t=` / `#t=` / `token=` / `code=` /
  `otp=` / `api_key=` parameters.
- **No untrusted workspace code at load & official CLI MCP toggles**:
  `lib/semantic.js` never executes external workspace scripts at module load
  time, lazily checks helper paths behind workspace trust and `fs.existsSync`,
  enforces canonical `realpath` workspace containment, POSIX single-quotes hint
  arguments (rejecting control chars/newlines), passes `--` option delimiters,
  and terminates detached child groups cleanly on timeout or `dispose()`.
  `lib/mcp-selection.js` validates server names strictly against `NAME_RE` and
  invokes `grok mcp enable`/`disable` exclusively — never patching
  `~/.grok/config.toml` or cross-tool configs (`kilo.jsonc`, etc.).
- **History, symlink & file safety**: `.grok-build-history/*.json` files are
  path-confined, opened with `O_NOFOLLOW` where available, strictly sanitized
  (allowlisted event kinds, recursive prototype-key stripping, truncated tool
  args, compact JSON within the 5 MB read cap), and written atomically.
  `openFile` resolves dangling symlinks (fail-closed on loops) and displays the
  resolved canonical path in out-of-workspace confirmation modals;
  `.gitignore` updates refuse symlinks; `~/.grok-build-exports` uses `0700`/`0600`.
- **Webview & Web GUI hardening**: VS Code webviews use strict CSP, only the
  Settings webview can modify settings or clear history, and `chat.js` rejects
  cross-origin `postMessage` in web mode. `web/server.js` enforces `Host`/`Origin`
  allowlists (blocking non-loopback `http://` scheme downgrades for `https://`
  `--public-origin` hosts), verifies loopback `remoteAddress` and rightmost
  `X-Forwarded-Proto`/`X-Forwarded-For` under `--trust-proxy`, enforces strict
  `Content-Type` essence checks, `>= 16`-char tokens, failed-attempt rate
  limiting (`10/60s` → `429 Retry-After`) across all `/api/*` endpoints, `?t=`
  restricted strictly to `GET /api/events`, 24-hour `HttpOnly; SameSite=Strict`
  cookie sessions + `X-Grok-CSRF` + `POST /api/auth/logout` with immediate SSE
  stream teardown on logout/expiration/eviction, Web Push endpoint host
  allowlisting (`*.push.apple.com`, `fcm.googleapis.com`,
  `*.push.services.mozilla.com`, `*.notify.windows.com` on port `443` with no
  IP literals or userinfo), and `/media/` confinement.
- Nothing about your account is stored by the extension; auth lives in
  `~/.grok/auth.json`, owned by the CLI.

## Version history

### 0.8.4
- **Rich Embeddings & Code Search Controls**: added `lib/code-index.js` shared orchestration, 5 VS Code settings (`grokBuild.embeddings.source`, `kiloDb`, `autoHint` application-scoped, `searchLimit`, `searchMinScore`), Settings panel Embeddings section, interactive **Web Preferences `<dialog>`** (replacing the static Web `⚙` / `/settings` notice), full `/healthz` proxy telemetry + trusted `Start Proxy`/`Stop Proxy`/`Check`/`Copy Cmd`, Kilo DB discovery & picker (`kilo-query.js --list`) with subfolder `--prefix` filtering, `--proxy-only` fail-closed queries/indexing, two-step confirmed `Build Index`/`Re-index`/`Clear Local Index` with live batch progress & `Cancel`, dedicated inline Semantic Search box decoupled from composer draft, and structured clickable `file:line` search results (with line-jump in VS Code).
- **Correctness, Reliability & Security Hardening**: fixed `semantic.dispose()` to return a bounded `Promise` awaiting child termination and `.refresh.lock` cleanup (awaited along with pre-captured summary/turn child exits in `extension.js:deactivate()` and `web/server.js:shutdown()`), fixed `lib/semantic.js` `indexRoot`/`kiloRoot` guard, slash-collision & dot-folder index naming, negative caching + 64-entry LRU on Kilo stats, stale Web SSE `lastCodeStatus` re-probing, server-side `--mode` locking + `!trustWorkspace` `plan` default (HTTP 403 on escalation), bounded LRU/byte-capped `transcriptCache` & 4 MiB `eventBuffer` in `web/server.js`, short-lived single-use `POST /api/events/ticket` for token-mode SSE, strict `isSafeExternalUrl()` (`https:`/loopback, no userinfo/control chars), `workspaceCwd` exclusion in `resolveBinary()`, multiline slash preservation via `splitSlashInput()`, immediate execution of read-only `/search`/`/usage`/`/context-window` while busy, `sendPending` for turn-launching slash/steering commands, and silent-boot MCP list + cold-start `listRes.ok` checks in `saveMcpSelection()`.
- **Startup Performance, Narrow-Sidebar Layout & Accessibility**: deferred `registerSkills()` and `refreshCliInfo()` off `onStartupFinished` until first webview/command/Live-IPC use, raised streaming `persistTranscriptSoon()` cadence to 3s (still flushing on turn boundaries & deactivate), moved `#modelSelect`/`#modeSelect` to a compact composer picker row (single-row topbar at 360px), replaced `.mcp-toggle::after` with explicit `aria-hidden` `.mcp-cue` spans, raised `settings.css` `--target-size` to `28px` + unsaved-edit Back confirmation dialog, added keyboard-scrollable `tabindex="0" role="region"` on code/diff/tool `<pre>` blocks, inline diff expand toggles, `.edit-prompt` padding clearance, truncated history `title` tooltips, `argsHint` rendering, and zero-arg slash completion without trailing spaces.

### 0.8.3
- **Workbench UX, accessibility & light/dark theming**: collapsed `Commands`, `Code`, and `MCP` drawers by default with narrow-sidebar accordion toggling, added `<meta name="color-scheme" content="light dark" />` and adaptive `light-dark(...)` host-first fallbacks across all controls (fixing light-mode contrast even without `theme.css`), added a vertical drag handle + working `Shorter`/`Taller` sizing with focus preservation on `#slash-menu`, fixed pinned `Commands` Enter/Tab/Arrow interception so normal messages and `/search <query>` submit cleanly, removed redundant `Skills` chip and preserved composer drafts across all quick-action chips, hid empty `#ctxbar`, raised desktop hit targets to `28px` and enforced `44×44px` coarse-pointer touch targets (excluding checkboxes via hit-area labels), synced `#mcpBtn` `aria-expanded`/`.active`, added live `#mcpSummary`/`Save *` dirty state and in-flight disabling, and cleared `#nowBar` `currentToolName` on `tool_end`/`turn_error`/`clear`.
- **Semantic code search & MCP hardening**: removed top-level `require()` of external workspace scripts in `lib/semantic.js`, added injectable `createSemanticClient()` factory, canonical `realpath` containment, numeric semver `resolveNodeBin()`, workspace-root shared Kilo index fallback, POSIX `shellQuote()` + `--` delimiters, detached `SIGTERM→SIGKILL` process tracking + `dispose()`, async `fs.promises` I/O, atomic temp-file+`link` `.refresh.lock` with child PID, `{ fresh: true }` proxy checks, `{ hintOnly: true }` fast-path, and structured redacted diagnostics. Replaced cross-tool JSONC/TOML patching in `lib/mcp-selection.js` with official `grok mcp enable`/`disable` CLI subcommands for changed servers only, gated Web `listMcp` on `--trust-workspace`, added monotonic sequence guards, and emitted `/mcp` text notices for Live IPC.
- **Auth cold-boot, pre-spawn cancel & skill precedence**: queued outbound `bridge.js` messages until authenticated + SSE `onopen` (eliminating unpaired cold-boot `403`s), fixed pre-spawn cancellation races across `await semantic.describeTarget()` in both `extension.js` and `web/server.js`, deferred initial Web `refreshCodeHint()` out of the constructor, allowed user/repo `SKILL.md` skills to take precedence over non-security steering shortcuts while keeping control built-ins reserved, and synced version `0.8.3` across `package.json`, `web/package.json`, `web/public/sw.js`, and VS Code webview cache-busters.

### 0.8.2
- **Web auth, SSRF & Live IPC security hardening**: enforced failed-attempt sliding-window rate limiting across all `/api/*` endpoints, restricted `?t=` query-string token auth strictly to `GET /api/events`, added 24-hour session TTL + CSRF-protected `POST /api/auth/logout` + automatic SSE teardown on logout/expiration/eviction, fixed `isAllowedOrigin` HTTPS scheme-downgrade checks and loopback rightmost `X-Forwarded-Proto` verification, restricted Web Push endpoints to known push providers on port 443, omitted `#t=` from `~/.grok/gui-web-url` when `--token`/`--token-file` is explicit, expanded shared `redactSecrets()` across `web/server.js`, `extension.js`, and `lib/live-ipc.js`, blocked `/always-approve`/`/yolo`/`/auto-review`/`/auto`/`/logout` on `/api/live/send`, enforced workspace trust on `/api/live/stop` and `/api/live/new`, required `force=true` on `/api/live/new` while busy (`409`), and added `version: 1` + secret-free operational logging to Live IPC.
- **Performance, reliability & consistency**: eliminated per-delta `currentSnapshot()` overhead in `liveIpc.publish()` via lightweight `getEpoch`, deduplicated `extraArgs` lookup in `extension.js:currentState()`, routed Live IPC SSE replay through `writeSseFrame()` with a 4 MiB buffer byte cap and 32-client cap, nulled `liveIpc` on startup failure, refreshed Live IPC discovery on `onDidChangeWorkspaceFolders`, shared `tokensMatch` and `closeHttpServerGracefully` from `lib/live-ipc.js`, synchronized `web/server.js:loadHistoryEntry` with `historyQueue` + `loadHistorySeq` + tombstone checks, added synchronous `forking` duplicate-fork guards, parallelized bulk history deletes (bounded concurrency 8), and rescanned `.grok-build-history/` in `extension.js:clearAllHistory()`.
- **UX, PWA & Playwright verification**: synced version `0.8.2` across `package.json`, `web/package.json`, and `web/public/sw.js`; improved signed-out Web welcome CTA (Copy command + Refresh status without clearing welcome on pre-turn notices, `🔑` icon on `#signIn`); guarded `#pairDialog` with `closedby="none"` + `cancel` prevention while unpaired; fixed iOS Web Push gesture ordering (`Notification.requestPermission()` synchronously before `pushManager` awaits) with busy guard; debounced iOS foreground reconnect bursts; added coarse-pointer `44px` `.slash-item` touch targets + pointer blur guard and light/dark `theme-color` meta tags; added real-Chromium Playwright audit (`test/playwright-audit.js`).

### 0.8.1
- **Live IPC & summary cancellation races**: `lib/live-ipc.js` now awaits `onNew()`/`onStop()`/`onSend()` before replying `200 OK` so `POST /api/live/new` followed immediately by `POST /api/live/send` cannot race with `clear` events; `cancelActiveSummary()` in `extension.js` and `web/server.js` synchronously clears `summarizing = false` and guards summary `finally` blocks with an active-summary generation token so asynchronously exiting cancelled summaries never cause spurious `409 Conflict` rejections or clobber subsequent turns.
- **Web history queue & tombstones**: `web/server.js` now serializes `syncTrustedDiskHistory()`, `saveCurrentConversationToHistory()`, `deleteHistoryEntry()`, `clearAllHistory()`, `togglePinHistory()`, and `forkHistory()` disk updates through `historyQueue` and tracks `deletedHistoryIds` tombstones so `refreshCliInfo()` cannot resurrect deleted entries.
- **Fast keep-alive shutdown & POSIX/logging/touch hardening**: `lib/live-ipc.js` and `web/server.js` call `closeIdleConnections()` / `closeAllConnections()` on shutdown so HTTP/1.1 keep-alive clients never stall exit; `lib/live-ipc.js` verifies POSIX UID ownership on `~/.grok/gui-live` and discovery files; `web/server.js` omits `open: http://.../#t=<token>` from stdout when `--token`/`--token-file` is provided; `media/chat.css` enlarges `details.thinking summary` and `.toolresult summary` to `44px` on coarse pointers.

### 0.8.0
- **Shared core modules & turn reliability**: extracted `media/extra-args.js`, `lib/session.js`, and `lib/history.js`; added 8 MB NDJSON line cap with safe recovery, per-turn malformed-line/unknown-event diagnostic summary, unified `failed` + `turnResultFailed` signed-out detection, `destroyStdio()` on detach, post-kill fallback settlement timer, `runCliCommand` `SIGTERM` timeout reporting + truncation flags, `lib/events.js` fixes (`streamJsonSawTimestamp` dedupe guard, `failure`/`spawnError`, `[image: <media_type>]`, `streaming-json` `text`/`thought`), and `computeSessionStats()` session scoping so pre-compaction turns never resurrect `lastContextTokens`.
- **History, upgrade & state correctness**: migrated metadata index to `grokBuild.conversations.v2` (preserving v0.5.0 rollback safety and clearing legacy `grokBuild.conversations` once migrated), deferred eager startup disk scans, serialized history disk ops, fixed true LRU caching, fixed `trimHistoryToLimit()` pass 2 protecting `activeConversationId`, added load-sequence tokens + `STATS_KEY` & `activeConversationId` persistence, coalesced `refreshCliInfo()` with `authEpoch` guard, added cancellable `summarizing` state & duplicate-fork guard, fixed `useTerminalContext()` (`copyLastCommandOutput` + `selectAll` fallback), and flushed pending transcripts on `deactivate()`.
- **Security & accessibility hardening**: `O_NOFOLLOW` history/skill reads, dangling-symlink resolution & loop fail-closed in `canonicalizePathSync()`, `.gitignore` symlink refusal, broadened `SECRET_FILE_RE` + workspace check on `autoIncludeActiveFile`, direct `shellPath`/`shellArgs` in `startSignIn()`, `LogOutputChannel` redaction, settings-only `clearAllHistory`/`closeSettingsPanel`, `0700`/`0600` exports, cross-origin `postMessage` guard, linear Markdown link regex, deferred replay `md()`, visually-hidden speaker labels, single rAF-delayed `srStatus` live region, live-only `role="alert"`, combobox ARIA on `/`, inline History delete confirmation + focus restoration, live `/timestamps` reconciliation, and Settings heading/alert fixes.
- **Standalone Web GUI parity & iPhone Home Screen PWA**: added per-cwd `~/.grok/web-state/<hash>.json` isolation with read-only legacy import, `--allowed-hosts`/`--public-origin`/`--allow-simple-browser`/`--trust-workspace`/`--trust-proxy`/`--bind`/`--token-file`/`--notify-webhook`, `POST /api/auth` rate-limited cookie auth + `X-Grok-CSRF` + Simple Browser cookie-persistence probe + inline cold-PWA pairing, immutable `<bootId>:<epoch>:<seq>` delta SSE catch-up with read-time coalescing and iOS foreground reconnect, Web `/history`/`/compact`/`/export`/`/skills` parity, W3C Web App Manifest + Service Worker + raster PNG icons + optional VAPID Web Push (`410` pruning) & webhook alerts, and mobile safe-area / `100dvh` / `44px` touch ergonomics.

### 0.7.0
- Security hardening, subprocess reliability, context/history/queue race fixes, ARIA dialogs/tabs, and hardened Web GUI.

### 0.6.0
- Switched to `streaming-messages-json` with `createStreamMapper()`, coalesced `thinking_delta`, Settings panel fixes, and context occupancy tracking.

### 0.5.0
- Live streaming text, JSON `grok usage` stats, auto-populated context bar, `SKILL.md` skills, follow-up queue, `/effort`.

## Development

```bash
npm test                           # unit + integration tests (node:test) + smoke test
for f in extension.js lib/*.js media/*.js web/server.js web/public/*.js test/*.js; do node --check "$f"; done
npm run test:e2e                   # real-Chromium desktop/300px-sidebar/iPhone + fallback contrast audit
npm run package                    # build zero-dependency .vsix
code --install-extension grok-build-gui-0.8.4.vsix --force
```

> **Upgrading in VS Code / Dev Containers:** After running
> `code --install-extension ... --force`, run **Command Palette →
> `Developer: Reload Window`** whenever you are ready so VS Code activates the
> updated extension bundle (no rebuild step required).

`lib/events.js`, `lib/cli.js`, `lib/session.js`, `lib/history.js`, `lib/slash.js`,
`lib/live-ipc.js`, `lib/semantic.js`, `lib/code-index.js`, and
`lib/mcp-selection.js` have zero VS Code dependencies; `media/` holds the
webview (no build step, no runtime dependencies).

## Verification & Credits

- **Agent-run automated checks:** `npm test` (unit, reliability, security, semantic search, MCP, UI, Web, Live IPC, PWA, and optional read-only real-CLI contract suites + `test/smoke.js`), syntax checks (`node --check`), real-Chromium Playwright audits (`npm run test:e2e`), sidebar preview screenshot inspection, secret scanning (`secrets-guard`), and multi-lens AI code reviews.
- **Owner-performed checks:** Interactive `grok` subscription usage inside VS Code / iPhone PWA and project direction/review.
- **Credits & attribution:** Built around the **Grok Build CLI** (xAI), **Visual Studio Code Extension API**, and **Node.js**, with optional read-only integration for **Kilo Code** LanceDB codebase indexes and local semantic-search tooling, developed with AI coding assistance.
