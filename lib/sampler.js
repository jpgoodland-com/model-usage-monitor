// Background sampler: polls Splash /status and rolls samples into per-model
// "serving sessions". A session spans a contiguous period where Splash served
// the same model instance; it is finalized when the model changes, the server
// goes offline, or the monitor stops tracking it. Sessions persist to data/.
import { collectSplash } from './collectors/splash.js';
import * as store from './store.js';

let timer = null;
let tickCount = 0;
let current = null; // { model, instanceId, startedAt, lastTs, first, last, samples, mem, thermal }

function snapshotOf(d) {
  return {
    requestsCompleted: d.requests?.completed ?? null,
    requestsFailed: d.requests?.failed ?? null,
    requestsCancelled: d.requests?.cancelled ?? null,
    promptTokens: d.tokens?.prompt ?? null,
    completionTokens: d.tokens?.completion ?? null,
    ttftP50: d.latencyMs?.ttftP50 ?? null,
    ttftP95: d.latencyMs?.ttftP95 ?? null,
    decodeWallMs: d.modelTiming?.decodeWallMs ?? null,
    prefillWallMs: d.modelTiming?.prefillWallMs ?? null,
    kvActive: d.kv?.pagesActive ?? null,
    kvCache: d.kv?.pagesCache ?? null,
    kvFree: d.kv?.pagesFree ?? null,
    kvAllocMB: d.kv?.allocatedMB ?? null,
  };
}

function bump(counts, key) {
  if (key) counts[key] = (counts[key] || 0) + 1;
}

function delta(a, b) {
  return a != null && b != null ? b - a : null;
}

function finalizeSession(cur, endedAt) {
  const durationSec = Math.max(0, (endedAt - cur.startedAt) / 1000);
  const dPrompt = delta(cur.first.promptTokens, cur.last.promptTokens);
  const dCompletion = delta(cur.first.completionTokens, cur.last.completionTokens);
  const dDecodeWallMs = delta(cur.first.decodeWallMs, cur.last.decodeWallMs);
  return {
    model: cur.model,
    instanceId: cur.instanceId,
    startedAt: new Date(cur.startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    durationSec: Math.round(durationSec),
    samples: cur.samples,
    requests: {
      served: delta(cur.first.requestsCompleted, cur.last.requestsCompleted),
      failed: delta(cur.first.requestsFailed, cur.last.requestsFailed),
      cancelled: delta(cur.first.requestsCancelled, cur.last.requestsCancelled),
    },
    tokens: { prompt: dPrompt, completion: dCompletion, total: (dPrompt ?? 0) + (dCompletion ?? 0) },
    // Inference speed: completion tokens over time actually spent decoding (excludes idle).
    activeTokPerSec:
      dDecodeWallMs != null && dDecodeWallMs > 500 && dCompletion != null
        ? Math.round((dCompletion / (dDecodeWallMs / 1000)) * 10) / 10
        : null,
    decodeWallMs: dDecodeWallMs,
    // Effective speed: completion tokens over wall time (includes idle gaps).
    effectiveTokPerSec: durationSec > 1 && dCompletion != null ? Math.round((dCompletion / durationSec) * 10) / 10 : null,
    ttft: { p50Start: cur.first.ttftP50, p95Start: cur.first.ttftP95, p50End: cur.last.ttftP50, p95End: cur.last.ttftP95 },
    memoryPressure: cur.mem,
    thermal: cur.thermal,
    kvEnd: { active: cur.last.kvActive, cache: cur.last.kvCache, free: cur.last.kvFree, allocMB: cur.last.kvAllocMB },
  };
}

async function rollIfNeeded(d, now) {
  // Returns true if a new session was started for d.model.
  if (current && current.model === d.model && (current.instanceId ?? null) === (d.instanceId ?? null)) {
    return false;
  }
  if (current) {
    await store.appendSession(finalizeSession(current, current.lastTs));
  }
  current = {
    model: d.model,
    instanceId: d.instanceId ?? null,
    startedAt: now,
    lastTs: now,
    first: snapshotOf(d),
    last: snapshotOf(d),
    samples: 1,
    mem: {},
    thermal: {},
  };
  return true;
}

async function tick() {
  try {
    const settings = await store.loadSettings();
    const res = await collectSplash(settings.splashUrl);
    const now = Date.now();
    const serving = res.ok && res.data.ready && res.data.model;

    if (!serving) {
      if (current) {
        await store.appendSession(finalizeSession(current, current.lastTs));
        current = null;
        await store.saveCurrent(null);
      }
      return;
    }

    const d = res.data;
    await rollIfNeeded(d, now);
    current.last = snapshotOf(d);
    current.lastTs = now;
    current.samples += 1;
    bump(current.mem, d.memoryPressure);
    bump(current.thermal, d.thermalState);

    await store.saveCurrent(current); // internal shape (first/last snapshots); the API derives the live view

    tickCount += 1;
    if (tickCount % 50 === 0) await store.pruneSessions(settings.retentionDays);
  } catch (err) {
    console.error('[ai-usage-monitor] sampler error:', err?.message || err);
  }
}

export async function startSampler() {
  const settings = await store.loadSettings();
  const loaded = await store.loadCurrent(); // continue an in-progress session across monitor restarts
  if (loaded) {
    if (loaded.first?.decodeWallMs == null) {
      // Legacy snapshot format (no decode timing): finalize what we have so history is kept,
      // then start a fresh session with complete metrics.
      await store.appendSession(finalizeSession(loaded, loaded.lastTs));
      current = null;
    } else {
      current = loaded;
    }
  }
  await tick();
  if (timer) clearInterval(timer);
  timer = setInterval(tick, Math.max(5, settings.sampleIntervalSec) * 1000);
  timer.unref?.();
}

export function setSamplerInterval(sec) {
  if (timer) clearInterval(timer);
  timer = setInterval(tick, Math.max(5, sec) * 1000);
  timer.unref?.();
}

export function stopSampler() {
  if (timer) clearInterval(timer);
  timer = null;
}

export function getLiveCurrent() {
  if (!current || !current.first || !current.last || !current.model) return null;
  return { ...finalizeSession(current, current.lastTs), inProgress: true };
}

export function resetCurrent() {
  current = null;
}