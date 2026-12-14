// Splash collector: live telemetry from the local Splash inference server.
// Source of truth is `GET <baseUrl>/status` (settings splashUrl, else SPLASH_URL env,
// else default http://127.0.0.1:8000).
import { cached } from '../cache.js';
import { round1 } from './helpers.js';

const STATUS_TTL_MS = 10_000;

async function fetchEngineInfo(baseUrl) {
  // The engine/runtime identity is exposed via the Prometheus metrics endpoint
  // (splash_info{runtime="…"}); /status itself has no engine field.
  const info = { runtime: null, metalHealthy: null, draft: false };
  try {
    const res = await fetch(`${baseUrl}/metrics`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const text = await res.text();
      const m = text.match(/splash_info\{runtime="([^"]+)"\}/);
      if (m) info.runtime = m[1];
    }
  } catch {
    // engine info unavailable — not fatal
  }
  return info;
}

async function fetchStatus(baseUrl) {
  let res;
  try {
    res = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(4000) });
  } catch (err) {
    throw new Error(`Splash server unreachable at ${baseUrl} (${err.cause?.code || err.message})`);
  }
  if (!res.ok) throw new Error(`Splash /status returned HTTP ${res.status}`);
  const s = await res.json();
  const engineInfo = await fetchEngineInfo(baseUrl);

  // Token accounting since server start:
  //  - prompt tokens  = scheduler.prefill_rows (rows processed through prefill)
  //  - completion tok = sum over decode batch widths (b1*count + b2*count + …)
  const widths = s?.scheduler?.decode_batches_by_width || {};
  let completionTokens = 0;
  for (const [w, n] of Object.entries(widths)) {
    const width = Number(String(w).replace(/^b/i, '')); // keys look like "b1", "b2", …
    if (Number.isFinite(width)) completionTokens += width * (Number(n) || 0);
  }
  const promptTokens = Number(s?.scheduler?.prefill_rows) || 0;

  const startedAtSec = s?.instance?.started_at ?? null;
  const startedAt = startedAtSec ? new Date(startedAtSec * 1000) : null;
  const uptimeSec = startedAt ? Math.max(0, Date.now() / 1000 - startedAtSec) : null;
  const decodeWallSec = (Number(s?.model_timing?.decode?.total_wall_ms) || 0) / 1000;
  const prefillWallSec = (Number(s?.model_timing?.prefill?.total_wall_ms) || 0) / 1000;
  const totalTokens = promptTokens + completionTokens;

  return {
    online: true,
    ready: !!s.ready,
    model: s?.instance?.model ?? null,
    instanceId: s?.instance?.id ?? null,
    // Which engine is serving: runtime identity from /metrics + backend state from /status.
    engine: {
      runtime: engineInfo.runtime,
      metalHealthy: s?.metal?.healthy ?? null,
      draft: s?.draft_context != null, // draft model present → speculative decoding active
      aneFfn: s?.ane_ffn?.state ?? null,
    },
    host: s?.instance?.host ?? null,
    port: s?.instance?.port ?? null,
    maxContextTokens: s.maximum_context_tokens ?? null,
    startedAt: startedAt ? startedAt.toISOString() : null,
    uptimeSec,
    requests: s.requests ?? null,
    activeRequests: Array.isArray(s.active_requests) ? s.active_requests.length : 0,
    httpActive: s?.http?.requests?.active ?? null,
    httpCapacity: s?.http?.requests?.capacity ?? null,
    tokens: { prompt: promptTokens, completion: completionTokens, total: totalTokens },
    throughput: {
      // decode-only rate since server start, and blended (prefill+decode) rate
      decodeTokPerSec: decodeWallSec > 0 ? round1(completionTokens / decodeWallSec) : null,
      prefillTokPerSec: prefillWallSec > 0 ? round1(promptTokens / prefillWallSec) : null,
      avgTokPerSec: uptimeSec && uptimeSec > 0 ? round1(totalTokens / uptimeSec) : null,
    },
    latencyMs: {
      ttftP50: s?.metrics?.ttft_ms?.p50 ?? null,
      ttftP95: s?.metrics?.ttft_ms?.p95 ?? null,
      samples: s?.metrics?.ttft_ms?.samples ?? null,
    },
    // Cumulative timing counters (since server start) — deltas give true inference rates.
    modelTiming: {
      decodeWallMs: Number(s?.model_timing?.decode?.total_wall_ms) || 0,
      prefillWallMs: Number(s?.model_timing?.prefill?.total_wall_ms) || 0,
    },
    memoryPressure: s.memory_pressure ?? null,
    thermalState: s.thermal_state ?? null,
    kv: s.kv
      ? {
          pagesActive: s.kv.pages_active ?? 0,
          pagesCache: s.kv.pages_cache ?? 0,
          pagesFree: s.kv.pages_free ?? 0,
          pagesAllocated: s.kv.pages_allocated ?? 0,
          allocatedMB: round1((Number(s.kv.allocated_bytes) || 0) / 1048576),
        }
      : null,
    stateEntries: s?.state?.entries ?? null,
    fetchedAt: new Date().toISOString(),
  };
}

export async function collectSplash(baseUrlOverride) {
  const baseUrl = baseUrlOverride || process.env.SPLASH_URL || 'http://127.0.0.1:8000';
  try {
    const { data, cachedAt, stale, error } = await cached(`splash.status:${baseUrl}`, STATUS_TTL_MS, () => fetchStatus(baseUrl));
    return { ok: true, data, cachedAt, stale: !!stale, error: error ?? null, baseUrl };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err), baseUrl };
  }
}