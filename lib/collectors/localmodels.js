// Historical usage of local (unpriced) models across agent session logs, via ccusage.
// Local models have no API pricing, so ccusage reports them in `totals.unpricedModels`;
// we aggregate their token volume per day from the per-day model breakdowns.
import { cached } from '../cache.js';
import { run, nodeBin, CCUSAGE_CLI } from './helpers.js';

const TTL_MS = 600_000; // 10 min

async function fetchLocalUsage() {
  const out = await run(nodeBin(), [CCUSAGE_CLI, 'daily', '--json', '--offline', '--last', '120'], { timeout: 120_000 });
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error('ccusage returned unparseable output');
  }
  const unpriced = new Set((parsed?.totals?.unpricedModels || []).map(String));
  const byModel = {};
  for (const day of parsed?.daily || []) {
    const date = day?.date || day?.period;
    if (!date) continue;
    for (const m of day?.modelBreakdowns || []) {
      const name = m?.modelName;
      if (!name || !unpriced.has(name) || /placeholder/i.test(name)) continue;
      const tokens =
        (Number(m.inputTokens) || 0) + (Number(m.outputTokens) || 0) + (Number(m.cacheReadTokens) || 0) + (Number(m.cacheCreationTokens) || 0);
      const e = byModel[name] || (byModel[name] = { model: name, totalTokens: 0, daysUsed: 0, firstUsed: date, lastUsed: date, daily: {} });
      e.totalTokens += tokens;
      e.daysUsed += 1;
      e.daily[date] = (e.daily[date] || 0) + tokens;
      if (date < e.firstUsed) e.firstUsed = date;
      if (date > e.lastUsed) e.lastUsed = date;
    }
  }
  const models = Object.values(byModel).sort((a, b) => (a.lastUsed < b.lastUsed ? 1 : a.lastUsed > b.lastUsed ? -1 : 0));
  const totalTokens = models.reduce((s, m) => s + m.totalTokens, 0);
  if (totalTokens > 0) {
    for (const m of models) m.sharePct = Math.round((m.totalTokens / totalTokens) * 1000) / 10;
  }
  return { models, totalTokens, generatedAt: new Date().toISOString() };
}

export async function collectLocalModelUsage() {
  try {
    const { data, cachedAt } = await cached('localmodels.usage', TTL_MS, fetchLocalUsage);
    return { ok: true, data, cachedAt };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err) };
  }
}