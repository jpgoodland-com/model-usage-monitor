// Provider collectors: harness usage (via ccusage) + inference-server telemetry.
//
// Harness detection: ccusage exits 0 with an empty report for agents that have
// no local usage logs, so "available" == "has usage history on this machine".
//
// Inference detection: probe candidate loopback URLs with distinguishing
// endpoints — /status (Splash), /api/version (Ollama), /props (llama.cpp),
// /v1/models (any OpenAI-compatible server). Best-effort attribution to known
// tools by port; unknown OpenAI-compatible servers are reported generically.
import { cached } from '../cache.js';
import { run, ccusageHistory } from './helpers.js';
import { HARNESS_REGISTRY, INFERENCE_REGISTRY, harnessById, inferenceById } from '../registry.js';

const HARNESS_TTL_MS = 300_000; // 5 min, same as core history collectors
const INFERENCE_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 2000;

// ---------- harnesses ----------

/** Usage history for one harness (ccusage). Cached like the core collectors. */
export async function collectHarnessHistory(id) {
  try {
    const { data, cachedAt, stale, error } = await cached(`harness.${id}.history`, HARNESS_TTL_MS, () =>
      ccusageHistory(id, { days: 31 })
    );
    return { ok: true, data, cachedAt, stale: !!stale, error: error ?? null };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err) };
  }
}

/** Detection sweep: which harnesses have usage logs on this machine? */
export async function detectHarnesses() {
  const results = await Promise.all(
    HARNESS_REGISTRY.map(async (h) => {
      if (h.core) {
        // Core providers are always on; still report their current footprint.
        try {
          const { days, totals } = await ccusageHistory(h.id, { days: 31 });
          const last = days.length ? days[days.length - 1] : null;
          return { id: h.id, name: h.name, core: true, available: totals.totalTokens > 0, totalTokens: totals.totalTokens, lastUsed: last?.date ?? null, days: days.length };
        } catch {
          return { id: h.id, name: h.name, core: true, available: true, totalTokens: null, lastUsed: null, days: 0 };
        }
      }
      try {
        const { days, totals } = await ccusageHistory(h.id, { days: 90 });
        const last = days.length ? days[days.length - 1] : null;
        return {
          id: h.id,
          name: h.name,
          core: false,
          available: totals.totalTokens > 0,
          totalTokens: totals.totalTokens,
          lastUsed: last?.date ?? null,
          days: days.length,
        };
      } catch (err) {
        return { id: h.id, name: h.name, core: false, available: false, error: err?.message ? String(err.message) : String(err) };
      }
    })
  );
  return results;
}

// ---------- inference servers ----------

async function fetchJson(url, timeoutMs = PROBE_TIMEOUT_MS) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Probe one URL and identify what (if anything) is serving there. */
async function probeUrl(rawUrl) {
  const base = rawUrl.replace(/\/$/, '');
  // Splash: /status with instance/scheduler sections.
  try {
    const j = await fetchJson(`${base}/status`);
    if (j && (j.instance || j.scheduler)) return { marker: 'splash', url: base };
  } catch {}
  // Ollama: /api/version.
  try {
    const j = await fetchJson(`${base}/api/version`);
    if (j && j.version) return { marker: 'ollama', url: base, version: String(j.version) };
  } catch {}
  // OpenAI-compatible: /v1/models.
  let models = null;
  try {
    const j = await fetchJson(`${base}/v1/models`);
    if (j && Array.isArray(j.data)) models = j.data.map((m) => m && m.id).filter(Boolean);
  } catch {}
  if (models) {
    // llama.cpp: /props with model_path.
    try {
      const j = await fetchJson(`${base}/props`, 1500);
      if (j && (j.model_path || j.model_basename)) {
        return { marker: 'llamacpp', url: base, models, modelPath: j.model_path || j.model_basename };
      }
    } catch {}
    return { marker: 'openai', url: base, models };
  }
  return null;
}

function portOf(url) {
  try {
    return Number(new URL(url).port) || (new URL(url).protocol === 'https:' ? 443 : 80);
  } catch {
    return null;
  }
}

/** Attribute a probe result to a registry id (best effort, by port). */
function attributeProbe(probe) {
  if (probe.marker === 'splash') return { id: 'splash', name: 'Splash' };
  if (probe.marker === 'ollama') return { id: 'ollama', name: 'Ollama' };
  if (probe.marker === 'llamacpp') return { id: 'llamacpp', name: 'llama.cpp' };
  const port = portOf(probe.url);
  const known = INFERENCE_REGISTRY.find((entry) => entry.kind === 'openai' && entry.urls.some((u) => portOf(u) === port));
  if (known) return { id: known.id, name: known.name };
  return { id: 'openai-generic', name: 'OpenAI-compatible server' };
}

/** Detection sweep: probe all candidate URLs in parallel. */
export async function detectInference(splashUrl) {
  const candidates = new Map(); // url -> registry hint
  for (const entry of INFERENCE_REGISTRY) {
    for (const u of entry.urls) candidates.set(u, entry);
  }
  if (splashUrl && !candidates.has(splashUrl)) candidates.set(splashUrl, inferenceById('splash'));

  const probes = await Promise.all(
    [...candidates.entries()].map(async ([url, entry]) => {
      try {
        const probe = await probeUrl(url);
        return probe ? { url, entry, probe } : null;
      } catch {
        return null;
      }
    })
  );

  const found = [];
  const seenUrls = new Set();
  for (const p of probes.filter(Boolean)) {
    const attribution = attributeProbe(p.probe);
    if (seenUrls.has(p.probe.url)) continue;
    seenUrls.add(p.probe.url);
    found.push({
      id: attribution.id,
      name: attribution.name,
      url: p.probe.url,
      kind: p.probe.marker,
      version: p.probe.version ?? null,
      models: p.probe.models ?? null,
      modelPath: p.probe.modelPath ?? null,
    });
  }

  // Registry view: every known tool, found or not.
  const registryView = INFERENCE_REGISTRY.map((entry) => {
    const hit = found.find((f) => f.id === entry.id);
    return {
      id: entry.id,
      name: entry.name,
      core: !!entry.core,
      available: !!hit,
      url: hit?.url ?? null,
      version: hit?.version ?? null,
      modelCount: hit?.models ? hit.models.length : null,
    };
  });
  const extras = found.filter((f) => !INFERENCE_REGISTRY.some((e) => e.id === f.id));

  return { registryView, found, extras, timestamp: new Date().toISOString() };
}

/** Live telemetry for one enabled inference server (non-core kinds). */
export async function collectInferenceServer(entry) {
  const kind = entry.kind;
  const urls = entry.urls;
  const cacheKey = `inference.${entry.id}`;
  try {
    const { data, cachedAt, stale, error } = await cached(cacheKey, INFERENCE_TTL_MS, async () => {
      // Find the first responding URL.
      let base = null;
      for (const u of urls) {
        try {
          await fetchJson(`${u.replace(/\/$/, '')}/v1/models`, 1500);
          base = u.replace(/\/$/, '');
          break;
        } catch {
          try {
            if (kind === 'ollama') {
              await fetchJson(`${u.replace(/\/$/, '')}/api/version`, 1500);
              base = u.replace(/\/$/, '');
              break;
            }
          } catch {}
        }
      }
      if (!base) throw new Error('no responding endpoint on known URLs');

      if (kind === 'ollama') {
        const [version, tags, ps] = await Promise.all([
          fetchJson(`${base}/api/version`).catch(() => null),
          fetchJson(`${base}/api/tags`).catch(() => null),
          fetchJson(`${base}/api/ps`).catch(() => null),
        ]);
        const fmtModel = (m) => ({
          name: m?.name ?? m?.model ?? 'unknown',
          sizeMB: m?.size ? Math.round(m.size / 1048576) : null,
          vramMB: m?.size_vram ? Math.round(m.size_vram / 1048576) : null,
          quantization: m?.details?.quantization_level ?? null,
          parameterSize: m?.details?.parameter_size ?? null,
          expiresAt: m?.expires_at ?? null,
        });
        return {
          url: base,
          kind: 'ollama',
          version: version?.version ?? null,
          models: (tags?.models || []).map(fmtModel),
          loaded: (ps?.models || []).map(fmtModel),
        };
      }

      if (kind === 'llamacpp') {
        const [models, props] = await Promise.all([
          fetchJson(`${base}/v1/models`).catch(() => null),
          fetchJson(`${base}/props`, 1500).catch(() => null),
        ]);
        return {
          url: base,
          kind: 'llamacpp',
          modelPath: props?.model_path ?? props?.model_basename ?? null,
          nCtx: props?.n_ctx ?? null,
          models: (models?.data || []).map((m) => m?.id).filter(Boolean),
        };
      }

      // Generic OpenAI-compatible.
      const models = await fetchJson(`${base}/v1/models`);
      return {
        url: base,
        kind: 'openai',
        models: (models?.data || []).map((m) => m?.id).filter(Boolean),
      };
    });
    return { ok: true, data, cachedAt, stale: !!stale, error: error ?? null, id: entry.id, name: entry.name };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err), id: entry.id, name: entry.name };
  }
}