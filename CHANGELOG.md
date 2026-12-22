# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.1.0] - 2026-12-21

### Added

- **Provider registry** (`lib/registry.js`): support for 15 additional AI coding harnesses
  (Codex CLI, Gemini CLI, Hermes, OpenCode, Cline, Goose, Amp, Droid, Copilot CLI, Kimi Code,
  Qwen Code, Grok Build, Pi, OpenClaw, DeepSeek Harness) and 5 additional local inference tools
  (Ollama, LM Studio, vLLM, llama.cpp, Jan).
- **Provider detection**: `POST /api/detect` + Settings → Providers → "Detect now" — harness
  discovery via local usage logs, inference-server discovery via loopback port probes with endpoint
  discrimination. Per-provider enable/disable checkboxes persist in settings; enabled harnesses
  render full Usage-tab panels (timeframe history + models-used breakdown), enabled inference
  servers render live cards (Ollama shows installed/loaded models with VRAM).
- **Timeframe selector** (1d / 3d / 5d / 1w / 2w / 4w) on the Usage and Performance tabs, scoping
  usage history, models-used breakdowns, and serving sessions; selection persisted.
- **Per-day, per-model breakdowns** (`dailyModels`) so timeframe-scoped model shares are exact.
- Smoke test for the frontend timeframe helpers (`scripts/test-timeframe-helpers.mjs`).

### Changed

- Quota display unified to **used %** for both providers (Antigravity's remaining-fraction is
  converted; bucket names relabeled from "… Limit Remaining" to "… limit").
- Claude limits endpoint cache relaxed 60s → 120s (the endpoint is rate limited).

### Fixed

- **Auto-refresh never armed at page load** — `scheduleRefresh()` had been dropped from the boot
  sequence; the polling timer now starts on load. Timeframe selects use a delegated listener to
  avoid accumulating duplicate listeners across re-renders.
- **ccusage spawns after Homebrew node upgrades** — a running server kept a stale
  `process.execPath` pointing at a replaced Cellar directory, breaking every ccusage-backed panel
  with ENOENT. Node resolution now verifies the binary exists and falls back to `node` on PATH.
- Performance tab: the live in-progress session is merged into per-model stats and the sessions
  table (previously only finalized sessions were shown).

## [1.0.0] - 2026-12-14

Initial public release.

- **Usage tab**: Claude account limits (5-hour session + weekly utilization with live reset
  countdowns, via the OAuth usage endpoint Claude Code's `/usage` uses, authenticated with the
  local keychain login); Antigravity per-model-group quota via the official `agy` CLI; per-provider
  usage history (tokens, estimated cost, sparkline) and models-used breakdowns parsed from local
  session logs with ccusage; Splash live telemetry (requests, tokens, tok/s, TTFT, KV cache,
  memory/thermal).
- **Performance tab**: background sampler recording per-model serving sessions from inference-server
  telemetry; model dropdown (recorded sessions + log-derived usage); min/avg/max inference tok/s,
  TTFT percentiles, memory/thermal shares; recent-sessions table.
- **Settings tab**: refresh/sampling intervals, retention, server URL with connectivity test,
  data-source health, history management.
- Local-first by design: loopback-only server, no telemetry, credentials never persisted;
  LaunchAgent autostart script; MIT license.

[Unreleased]: https://github.com/jpgoodland-com/model-usage-monitor/compare/v1.0.0...HEAD
[1.1.0]: https://github.com/jpgoodland-com/model-usage-monitor/releases/tag/v1.1.0
[1.0.0]: https://github.com/jpgoodland-com/model-usage-monitor/releases/tag/v1.0.0