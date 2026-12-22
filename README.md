# Model Usage Monitor

A local-first web dashboard that monitors your AI **model usage** and **account limits** across:

- **Claude** (Claude Code) — subscription limit utilization (5-hour session + weekly) and token/cost history from local session logs
- **Antigravity** — per-model-group quota utilization (used %) and token/cost history from local session logs
- **Local models** (e.g. served by Splash) — live inference telemetry and per-model performance history

Everything runs on your machine. The server binds to `127.0.0.1` only, there is no telemetry, and
credentials are used in-process and never stored or transmitted by this app.

## What you get

| Tab | Contents |
|---|---|
| **Usage** | Per-provider panels: account limits/quota with live reset countdowns (both providers display quota **used %**), timeframe-scoped usage history (tokens, estimated cost, sparkline), and a **models-used breakdown** — which specific models you've used and each one's share (%) of that provider's tokens in the selected timeframe |
| **Performance** | Local-model performance tracking: a background sampler records per-model *serving sessions* from the inference server's telemetry; pick any model you've used from a dropdown to see min/avg/max inference tok/s, TTFT percentiles, requests, tokens, memory/thermal state, and log-derived usage history |
| **Settings** | Refresh & sampling intervals, history retention, inference-server URL (with connectivity test), live data-source health, and history management |

Both the Usage and Performance tabs carry a **timeframe selector** (1d / 3d / 5d / 1w / 2w / 4w)
that scopes usage history, model breakdowns, and serving sessions; limits, quota, and live server
stats are always current-state. Your selection is remembered between visits.

Tabs are deep-linkable: `#usage`, `#performance`, `#settings`. The last-used tab is remembered.

## Providers: harnesses & inference tools

Claude, Antigravity, and Splash are always on. The app also supports the most popular AI coding
harnesses and local inference tools, discovered on demand:

- **Harnesses** (usage from local session logs, parsed with ccusage): Codex CLI, Gemini CLI,
  Hermes, OpenCode, Cline, Goose, Amp, Droid (Factory), Copilot CLI, Kimi Code, Qwen Code,
  Grok Build, Pi, OpenClaw, DeepSeek Harness. Each renders as a Usage-tab panel with timeframe
  history and a models-used breakdown.
- **Inference tools** (live server probes): Ollama (installed + loaded models with VRAM),
  LM Studio, vLLM, llama.cpp, Jan — detected by probing common loopback ports and identifying the
  server via distinguishing endpoints (`/status`, `/api/version`, `/props`, `/v1/models`).

**Settings → Providers → Detect now** scans for harness usage logs and probes inference ports, then
lists everything found with an enable/disable checkbox per provider. Enabled providers appear on the
Usage tab immediately; choices persist in `data/settings.json`. Detection is best-effort: a harness
with no usage logs yet, or a server on a non-default port, simply won't show up as available.

## Quick start

```bash
git clone https://github.com/jpgoodland-com/model-usage-monitor.git
cd model-usage-monitor
npm install
npm start          # starts the server and opens http://127.0.0.1:4310
```

Leave the tab open — the dashboard polls automatically (interval configurable in Settings).
Reset-time countdowns tick every second.

### Requirements

- **Node.js ≥ 20**
- **macOS** for the full experience (the Claude login is read from the macOS keychain, with a
  `~/.claude/.credentials.json` fallback; autostart uses LaunchAgents). The rest of the app is
  platform-neutral.
- A signed-in **Claude Code** login — for the Claude limits panel only. The app degrades gracefully
  without it (history and everything else still work).
- Optional: **Antigravity CLI** (`agy` ≥ 1.5.22, i.e. one with `agy usage`) for the Antigravity
  quota panel.
- Optional: a local **inference server** (Splash-compatible: `GET /status` + `GET /metrics`) for
  live local-model telemetry and performance sessions.

## Configuration

### Environment variables

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `4310` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (keep loopback for safety) |
| `SPLASH_URL` | `http://127.0.0.1:8000` | Inference server base URL (overridable in Settings) |
| `AGY_PATH` | auto (`agy` on PATH, else `~/.local/bin/agy`) | Antigravity CLI binary |

CLI flags: `--no-open` starts the server without opening a browser.

### In-app settings

Settings → sampling interval (default 20s), session retention (default 90 days), inference-server
URL, and the dashboard refresh interval. Persisted to `data/settings.json`.

### Runtime state

All state lives in `data/` (gitignored): `settings.json`, `perf-sessions.jsonl` (one JSON line per
recorded serving session), `perf-current.json` (the in-progress session, so it survives restarts).
Deleting `data/` resets the app; usage logs are untouched.

## HTTP API

The dashboard is a thin client over six local endpoints:

| Endpoint | Method | Returns |
|---|---|---|
| `/api/snapshot` | GET | Usage-tab payload: `{ claude: {limits, history}, antigravity: {quota, history}, splash, localModels, harnesses: {id: block}, inferenceServers: [...] }` — each block `{ ok, data \| error, cachedAt }` |
| `/api/performance` | GET | Performance-tab payload: `{ splash, current, sessions[], perfByModel, usage }` |
| `/api/settings` | GET / PUT | Settings read/update (PUT validates; 400 + message on bad input; tests the new server URL; `providers` selection validated against the registry) |
| `/api/detect` | POST | Provider detection sweep: harness usage-log scan + inference port probes |
| `/api/performance/clear` | POST | Deletes recorded serving sessions |
| `/health` | GET | Liveness probe |

## Autostart at login (macOS)

```bash
npm run autostart:enable    # install LaunchAgent + start the server now; starts at every login
npm run autostart:disable   # unload the service and remove the plist
npm run autostart:status    # installed / loaded / healthy at a glance
```

The LaunchAgent (label derived from your macOS username) runs the server with `--no-open` at login,
restarts it if it crashes (a clean stop is respected), logs to `~/Library/Logs/model-usage-monitor.log`,
and gives the job a `PATH` that includes Homebrew and `~/.local/bin`. On first run macOS may prompt
for keychain access to `Claude Code-credentials` — click **Always Allow**.

## Data, privacy & security

- **Network egress**: exactly one outbound call per refresh cycle — the Claude usage endpoint
  (`api.anthropic.com/api/oauth/usage`) using *your own* Claude Code login token. Antigravity quota
  comes from the local `agy` CLI, usage history from local log files, and local-model telemetry from
  your inference server on loopback.
- **Credentials**: the Claude token is read from the keychain (or the credentials file) at request
  time, used for that one request, and never written to disk, logged, or sent to the browser.
- **Binding**: the server listens on `127.0.0.1` only.
- **Stored data**: only aggregate usage numbers and performance sessions in `data/` (gitignored).

## Caveats

- The Claude limits endpoint is **undocumented and rate-limited**; this app polls it gently (2-minute
  cache) and surfaces auth/rate-limit errors instead of retrying aggressively. If your Claude token
  expires, run `claude` once in a terminal to refresh it.
- Usage history reflects activity **on this machine only**, parsed from local session logs. Costs are
  estimates at API pricing (ccusage's price table); subscription plans bill by utilization, not dollars.
- Local-model performance sessions are recorded **only while the monitor runs**. Inference speed is
  completion tokens ÷ time actually spent decoding; "effective" speed includes idle gaps.
- The same local model may appear under two ids (short name and repo form) in agent logs — both are
  kept as reported.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the component design, data model, and
extension guide. Summary: a dependency-light `node:http` server (single runtime dependency:
[ccusage](https://github.com/ryoppippi/ccusage) for log parsing), TTL-cached collectors per data
source, a background sampler that turns server telemetry into per-model sessions, and a build-free
vanilla-JS frontend.

```
server.js                  # node:http server, static files, JSON API
scripts/autostart.sh       # enable/disable/status the login LaunchAgent
lib/cache.js               # TTL cache with dedupe + stale-on-error
lib/store.js               # settings + session persistence (data/)
lib/registry.js            # supported harnesses & inference tools (detect/enable registry)
lib/sampler.js             # background inference-server sampler → serving sessions
lib/collectors/            # one collector per data source (claude, antigravity, splash, localmodels, performance, providers)
public/                    # dashboard (vanilla HTML/CSS/JS, no build step)
docs/ARCHITECTURE.md       # design document
CHANGELOG.md               # release history (Keep a Changelog)
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the release history.

## License

[MIT](LICENSE)