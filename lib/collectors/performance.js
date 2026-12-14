// Performance panel data: live Splash status + per-model session history +
// log-derived usage of local models. Merged into a single payload for the UI.
import * as store from '../store.js';
import { getLiveCurrent } from '../sampler.js';
import { collectLocalModelUsage } from './localmodels.js';
import { collectSplash } from './splash.js';

async function guard(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err) };
  }
}

function sharesOf(counts) {
  const total = Object.values(counts || {}).reduce((a, b) => a + b, 0);
  if (!total) return null;
  return Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Math.round((v / total) * 100)]));
}

export async function collectPerformance() {
  const [usage, sessionsRes] = await Promise.all([collectLocalModelUsage(), guard(() => store.loadSessions())]);
  const sessions = (sessionsRes.ok ? sessionsRes.data : []).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)); // newest first
  const current = getLiveCurrent();

  // Per-model aggregates over sessions (newest first → first write wins for TTFT).
  const all = current ? [current, ...sessions] : sessions;
  const byModel = {};
  for (const s of all) {
    const e =
      byModel[s.model] ||
      (byModel[s.model] = {
        model: s.model,
        sessions: 0,
        servingSec: 0,
        rates: [],
        requestsServed: 0,
        promptTokens: 0,
        completionTokens: 0,
        ttftP50: null,
        ttftP95: null,
        mem: {},
        thermal: {},
        firstSeen: s.startedAt,
        lastSeen: s.endedAt || s.startedAt,
        inProgress: false,
      });
    e.sessions += 1;
    e.servingSec += s.durationSec || 0;
    e.requestsServed += s.requests?.served ?? 0;
    e.promptTokens += s.tokens?.prompt ?? 0;
    e.completionTokens += s.tokens?.completion ?? 0;
    // Per-session inference speed (decode-active time). Untimed legacy sessions
    // have no rate and are excluded from min/avg/max.
    if (s.activeTokPerSec != null) e.rates.push(s.activeTokPerSec);
    if (e.ttftP50 == null && s.ttft?.p50End != null) {
      e.ttftP50 = s.ttft.p50End;
      e.ttftP95 = s.ttft.p95End;
    }
    for (const [k, v] of Object.entries(s.memoryPressure || {})) e.mem[k] = (e.mem[k] || 0) + v;
    for (const [k, v] of Object.entries(s.thermal || {})) e.thermal[k] = (e.thermal[k] || 0) + v;
    if (s.startedAt < e.firstSeen) e.firstSeen = s.startedAt;
    const end = s.endedAt || s.startedAt;
    if (end > e.lastSeen) e.lastSeen = end;
    if (s.inProgress) e.inProgress = true;
  }
  for (const e of Object.values(byModel)) {
    // Min / avg / max inference speed across the model's timed sessions.
    e.rateStats = e.rates.length
      ? {
          min: Math.min(...e.rates),
          avg: Math.round((e.rates.reduce((a, b) => a + b, 0) / e.rates.length) * 10) / 10,
          max: Math.max(...e.rates),
          sessions: e.rates.length,
        }
      : null;
    e.effectiveTokPerSec = e.servingSec > 1 && e.completionTokens ? Math.round((e.completionTokens / e.servingSec) * 10) / 10 : null;
    e.memShare = sharesOf(e.mem);
    e.thermalShare = sharesOf(e.thermal);
    delete e.mem;
    delete e.thermal;
    delete e.rates;
  }

  const settings = await store.loadSettings();
  const splashRes = await collectSplash(settings.splashUrl);

  return {
    generatedAt: new Date().toISOString(),
    splash: splashRes.ok ? { ok: true, data: splashRes.data } : { ok: false, error: splashRes.error, baseUrl: splashRes.baseUrl },
    current,
    sessions: sessions.slice(0, 100),
    perfByModel: byModel,
    usage,
  };
}