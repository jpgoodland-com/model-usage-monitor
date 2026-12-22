# Architecture

This document describes the design of Model Usage Monitor: its components, data flow, data model,
the reasoning behind key decisions, and how to extend it.

## Overview

```
┌─────────────┐    HTTP (127.0.0.1 only)    ┌────────────────────────────────┐
│   Browser   │ ◄─────────────────────────► │  Node server (server.js)       │
│  dashboard  │   static files + JSON API   │  node:http, no framework       │
└─────────────┘                             └───────┬──────────────┬─────────┘
                                                    │              │
                                     ┌──────────────▼───┐   ┌──────▼───────────┐
                                     │  TTL cache layer │   │ background       │
                                     │  lib/cache.js    │   │ sampler          │
                                     │  dedupe + stale  │   │ lib/sampler.js   │
                                     └──────────────┬───┘   └──────┬───────────┘
                                                    │              │ GET /status, /metrics
                              collectors            │              │ every N seconds
              ┌──────────────┬─────────────┬────────┴────┐         │
              ▼              ▼             ▼             ▼         ▼
        Claude limits   Antigravity    ccusage       Splash /   data/
        (keychain +     quota (agy     (local agent  metrics    perf-sessions
        oauth usage     CLI)           logs)                         .jsonl
        API)                                                       settings.json
```

The system has three moving parts:

1. **Collectors** (`lib/collectors/`) — one module per data source. Each normalizes a raw source
   into a small, UI-friendly shape and is wrapped in a TTL cache.
2. **Sampler** (`lib/sampler.js`) — a background loop that polls the inference server and rolls
   samples into per-model *serving sessions*, persisted under `data/`.
3. **Dashboard** (`public/`) — a build-free vanilla-JS single page with three tabs, polling two
   JSON endpoints.

## Components

### `server.js`

A plain `node:http` server (no framework — the API surface is six routes). Responsibilities:

- Serve static files from `public/` (path-traversal guarded).
- `GET /api/snapshot` — fans out to the Claude, Antigravity, Splash, and local-model collectors plus
  any enabled extra providers (harness history, inference-server telemetry) in parallel
  (`Promise.all`), each independently guarded so one failure never sinks the payload.
- `GET /api/performance` — merges live server status, recorded sessions, per-model aggregates, and
  log-derived local-model usage.
- `GET/PUT /api/settings` — validated settings CRUD; a PUT that changes the server URL also runs a
  connectivity test and returns the result; `providers` selections are validated against the registry.
- `POST /api/detect` — provider detection sweep (harness usage logs + inference port probes).
- `POST /api/performance/clear` — wipes recorded sessions.
- Starts/stops the sampler with the process; `SIGINT`/`SIGTERM` shut down cleanly.

### `lib/cache.js` — the collector pattern

`cached(key, ttlMs, fn)` provides:

- **TTL caching** per source ( Splash 10s · Claude limits 120s · Antigravity quota 120s · log
  history 5min · local-model usage 10min · extra-harness history 5min · inference telemetry 30s ).
- **In-flight deduping** — concurrent requests for a stale key share one refresh.
- **Stale-on-error** — if a refresh fails but a previous value exists, the last good value is
  returned flagged `stale`, so the dashboard keeps working through transient source failures.

This is the core reason the dashboard feels instant and survives flaky sources: the browser polls
every ~20s, but each upstream source is touched at its own comfortable rate.

### Collectors

| Collector | Source | Notes |
|---|---|---|
| `claude.js` | macOS keychain (`Claude Code-credentials`) → `GET api.anthropic.com/api/oauth/usage` with the `anthropic-beta: oauth-2025-04-20` header | The same undocumented endpoint Claude Code's `/usage` uses. Token is read fresh per fetch (tokens rotate), used in-process only. 401/403 → a friendly "run `claude` to re-authenticate" error; 429s are surfaced, not retried. Also runs `ccusage claude daily` for history + per-model breakdowns. |
| `antigravity.js` | `agy usage --json` (official CLI) | Quota nests at top-level `command.data.groups[].buckets[]`; `remaining_fraction` is 0–1; `disabled` buckets mean "not applicable". Binary resolution: `$AGY_PATH` → PATH → `~/.local/bin/agy`. History via `ccusage antigravity daily`. |
| `splash.js` | `GET <base>/status` + `GET <base>/metrics` | Normalizes rich telemetry: request counters, prompt/completion token accounting (decode batch widths are keyed `b1`, `b2`, …), TTFT percentiles, KV cache, memory pressure, thermal state, and the engine identity (`splash_info{runtime="…"}` label from `/metrics`). |
| `localmodels.js` | all-agent `ccusage daily --json` | Local models have no price table, so ccusage lists them in `totals.unpricedModels`; this aggregates their token volume per day across all agent logs and computes each model's share of local usage. |
| `providers.js` | registry-driven | Extra harnesses (`ccusage <agent> daily`) + inference-server telemetry (Ollama `/api/version|tags|ps`, OpenAI-compatible `/v1/models`, llama.cpp `/props`). Also implements detection: harnesses are "available" when ccusage finds usage logs (ccusage exits 0 with an empty report otherwise); inference servers are found by probing candidate loopback URLs with distinguishing endpoints and attributing by port. |
| `performance.js` | sampler store + the above | Merges live status, session history, and per-model aggregates into the Performance-tab payload. |

### `lib/registry.js` — provider registry

Declarative lists of supported harnesses (17, keyed to ccusage agent names) and inference tools
(6, with candidate URLs + probe kind). `core: true` entries (Claude, Antigravity, Splash) are
always enabled; the rest are opt-in via `settings.providers` (validated against the registry on
PUT). Adding a harness = one registry line (ccusage must support the agent); adding an inference
tool = one registry line with its default port(s).

`lib/collectors/helpers.js` holds the shared `ccusageHistory()` runner, which normalizes ccusage's
JSON (day rows use `date` in agent-specific mode but `period` in all-agent mode; costs live in
`modelBreakdowns[].cost`), aggregates per-model breakdowns with share percentages, and emits
per-day per-model maps (`dailyModels`) for timeframe-scoped shares. It also owns `nodeBin()`, which
resolves the node binary for child spawns defensively: `process.execPath` is used only if it still
exists on disk, else `node` on PATH — a Homebrew node upgrade replaces the Cellar directory out
from under a long-running server, and a stale `process.execPath` makes every spawn fail with ENOENT.

### `lib/sampler.js` — serving sessions

A session = a contiguous period where the inference server served one model instance (keyed on
`instance.id` + model id). The sampler:

1. Polls `/status` every `sampleIntervalSec` (default 20s).
2. Starts a new session when the model or instance changes; finalizes the previous one.
3. Finalizes when the server goes offline or not-ready.
4. Persists the in-progress session to `data/perf-current.json` every tick, so it survives monitor
   restarts; finalized sessions append to `data/perf-sessions.jsonl`.
5. Prunes sessions older than the retention window periodically.

Each finalized session carries: duration, request/token deltas, **`activeTokPerSec`** (completion
tokens ÷ decode-active time — true inference speed), **`effectiveTokPerSec`** (÷ wall time —
includes idle), TTFT percentiles as reported by the server, and memory/thermal state shares.

Design note: raw per-sample storage was rejected in favor of session aggregation — one JSON line per
serving period keeps the store tiny and human-inspectable, while the cumulative counters in each
sample make session deltas exact.

### `lib/store.js`

Plain-file persistence under `data/` (gitignored): `settings.json`, `perf-sessions.jsonl` (append-only
JSONL), `perf-current.json` (written atomically via temp+rename). State restored at startup is
**validated and repaired** (shape checks, defaults for missing fields) — a malformed or legacy file
is discarded or finalized rather than crashing the restore path.

### `public/` — dashboard

Vanilla HTML/CSS/JS, no build step, no frontend dependencies. `app.js` keeps one `state` object,
polls `/api/snapshot` on an interval, and re-renders the active tab. Tab state, refresh interval,
and the selected timeframe persist in `localStorage`; tabs are hash-deep-linkable. The timeframe
selector (1d–4w) scopes usage history, models-used breakdowns, and serving sessions entirely
client-side from the full payload — changing it never refetches; the server supplies per-day
per-model breakdowns (`dailyModels`) to make period-scoped shares exact. Countdowns tick
client-side every second from ISO reset timestamps. All server-provided strings are HTML-escaped.
`scripts/test-timeframe-helpers.mjs` smoke-tests the pure timeframe helpers in a VM against live
API payloads (expects `/tmp/aum-snapshot.json` + `/tmp/aum-perf.json`).

## Data model

### Serving session (one line of `perf-sessions.jsonl`)

```jsonc
{
  "model": "owner/repo:VARIANT",
  "instanceId": "…",                  // server instance; changes on restart
  "startedAt": "ISO", "endedAt": "ISO",
  "durationSec": 3600,
  "samples": 180,
  "requests": { "served": 42, "failed": 0, "cancelled": 0 },
  "tokens": { "prompt": 12345, "completion": 6789, "total": 19134 },
  "activeTokPerSec": 34.7,            // completion ÷ decode-active time
  "effectiveTokPerSec": 1.9,          // completion ÷ wall time
  "decodeWallMs": 195,                // decode-time delta (ms)
  "ttft": { "p50Start": …, "p95Start": …, "p50End": …, "p95End": … },
  "memoryPressure": { "normal": 160, "warning": 20 },
  "thermal": { "nominal": 180 },
  "kvEnd": { "active": …, "cache": …, "free": …, "allocMB": … }
}
```

Per-model aggregates (`perfByModel` in `/api/performance`) merge sessions: totals, serving time,
`rateStats { min, avg, max, sessions }` over per-session inference rates (sessions without decode
timing are excluded from rates), TTFT of the latest timed session, memory/thermal shares.

### API payloads

`/api/snapshot` returns one block per provider, each `{ ok, data | error, code?, cachedAt, stale? }`
— the UI renders errors inline per card instead of failing the page. `/api/performance` returns
`{ generatedAt, splash, current, sessions[≤100], perfByModel, usage }`.

## Design decisions

1. **Local-first, loopback-only.** The tool exists to watch *your* accounts and *your* local models.
   Binding to `127.0.0.1` and making exactly one outbound call (the Claude usage endpoint, with your
   own token) keeps the security surface minimal and the privacy story simple.
2. **No database.** JSONL + JSON files under `data/` are grep-able, diff-able, and survive without
   any driver or native module. Volumes are small by construction (one line per session).
3. **Single runtime dependency (ccusage).** Log parsing and pricing are the one genuinely hard,
   slowly-changing problem here; ccusage already solves it across many agent log formats. Everything
   else is `node:http`, `fetch`, and `child_process`.
4. **TTL-cached collectors with stale-on-error.** Different sources have very different costs and
   rate limits (a keychain read + HTTPS call vs. a local CLI vs. a local HTTP poll). Per-source TTLs
   plus stale-on-error let the UI poll aggressively without hammering anything.
5. **Sessions, not raw samples, for performance history.** Exact deltas come free from the server's
   cumulative counters; the store stays tiny; and "min/avg/max inference tok/s" falls out naturally
   as a spread over session rates.
6. **Active vs. effective tok/s.** Completion tokens ÷ wall time understates inference speed on an
   idle-heavy server; completion tokens ÷ decode-active time (from the server's cumulative decode
   timer) is the number that matches "how fast does this model actually generate". Both are shown.
7. **Graceful degradation everywhere.** Every source is optional: missing CLI → one card shows an
   error; expired token → an actionable warning; offline server → the performance panel explains it
   while log-derived history keeps working.
8. **Build-free frontend.** Three tabs and a handful of cards don't justify a bundler; the whole UI
   is one HTML file, one CSS file, one JS file with no dependencies.
9. **Registry-driven providers.** Supported harnesses/inference tools live in one declarative
   registry; detection, enable/disable validation, and panel rendering all derive from it, so adding
   a provider is a data change, not code. Harness detection is log-based (ccusage returns an empty
   report — not an error — for agents with no usage), and inference detection is port-probe-based
   with endpoint discrimination (`/status` → Splash, `/api/version` → Ollama, `/props` → llama.cpp,
   `/v1/models` → any OpenAI-compatible server), attributing results to known tools by port.

## Graceful degradation matrix

| Source down | Usage tab | Performance tab |
|---|---|---|
| Claude token expired | Limits card shows "run `claude`" warning; history still renders | — |
| Claude usage API 429 | Limits card shows the rate-limit error; retries on next cache expiry | — |
| `agy` missing / signed out | Quota card error; Antigravity history still renders | — |
| Inference server offline | Splash card shows offline + last state | Current-server card explains; recorded sessions still browsable |
| ccusage failure | History/models cards show the error; limits still render | Log-derived usage note; sessions still browsable |

## Extending

**Add a provider/collector:** create `lib/collectors/<x>.js` exporting `collect<X>()` that returns
`{ ok, data, cachedAt }` blocks (use `cached()` from `lib/cache.js`), add it to `buildSnapshot()` in
`server.js`, and render it in `public/app.js` (see `renderClaude` for the pattern: header badges +
per-card error boxes).

**Add a metric to sessions:** add the field to `snapshotOf()` and `finalizeSession()` in
`lib/sampler.js`, then surface it in `lib/collectors/performance.js` aggregation and the UI. Older
sessions simply lack the field — guard with `?? null` and the UI degrades to "—".

**Add an API route:** one `if` branch in `server.js`'s request handler; validate input and return
`{ ok, … }` JSON. Remember: 400 + message for client errors.

**Add a tab:** a `<button class="tab" data-tab="…">` in `index.html`, an empty
`<div id="tab-…" class="tab-panel">`, and a render function wired into `switchTab()`.

## Known limitations

- Claude limits rely on an undocumented endpoint that may change or disappear at any time.
- Usage history covers this machine's logs only; other devices' usage is invisible.
- Performance sessions begin only once the monitor is running (log-derived usage backfills history,
  but telemetry-derived metrics cannot).
- TTFT percentiles are the server's own cumulative values for the latest session, not per-session
  recomputed percentiles.
- macOS-specific: keychain credential read and LaunchAgent autostart (both degrade gracefully or
  are skipped elsewhere).