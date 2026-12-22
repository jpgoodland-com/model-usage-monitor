import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const CCUSAGE_CLI = path.join(__dirname, '..', '..', 'node_modules', 'ccusage', 'src', 'cli.js');

/**
 * Resolve the node binary for spawning child processes (ccusage).
 *
 * `process.execPath` can go stale: a Homebrew node upgrade replaces the Cellar
 * directory (e.g. node/26.15.1 → node/26.15.1_2) while a long-running server
 * keeps its now-deleted binary path, making every spawn fail with ENOENT.
 * Fall back to `node` on PATH (the LaunchAgent sets a sane PATH; npm-started
 * servers always have node on PATH).
 */
export function nodeBin() {
  try {
    if (process.execPath && existsSync(process.execPath)) return process.execPath;
  } catch {
    // fall through
  }
  return 'node';
}

/** Promise wrapper around execFile with timeout. Rejects with err.stderr attached. */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: opts.timeout ?? 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = String(stderr || '').trim();
          reject(err);
        } else {
          resolve(String(stdout));
        }
      }
    );
  });
}

export function round1(n) {
  return n == null || Number.isNaN(Number(n)) ? null : Math.round(Number(n) * 10) / 10;
}

/**
 * Run `ccusage <agent> daily --json --offline --last N` and normalize the result.
 * Returns { days: [{date, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, totalTokens, cost}], totals }.
 */
export async function ccusageHistory(agent, { days = 31, timeout = 120000 } = {}) {
  let out;
  try {
    out = await run(nodeBin(), [CCUSAGE_CLI, agent, 'daily', '--json', '--offline', '--last', String(days)], { timeout });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('could not spawn node for ccusage — is Node.js installed and on PATH?');
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`ccusage (${agent}) returned unparseable output`);
  }
  const normDay = (d) => {
    const breakdownCost = Array.isArray(d.modelBreakdowns)
      ? d.modelBreakdowns.reduce((s, m) => s + (Number(m.cost) || 0), 0)
      : 0;
    const cost = d.cost != null ? Number(d.cost) : breakdownCost;
    const inputTokens = Number(d.inputTokens) || 0;
    const outputTokens = Number(d.outputTokens) || 0;
    const cacheReadTokens = Number(d.cacheReadTokens) || 0;
    const cacheCreationTokens = Number(d.cacheCreationTokens) || 0;
    return {
      date: d.date || d.period || null,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      cost: Math.round(cost * 100) / 100,
      models: Array.isArray(d.modelsUsed) ? d.modelsUsed : [],
    };
  };
  const rawDays = Array.isArray(parsed.daily) ? parsed.daily : [];
  const daysOut = rawDays.map(normDay).filter((d) => d.date).sort((a, b) => (a.date < b.date ? -1 : 1));
  const totals = daysOut.reduce(
    (acc, d) => {
      for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'totalTokens']) acc[k] += d[k];
      acc.cost += d.cost;
      return acc;
    },
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, cost: 0 }
  );
  totals.cost = Math.round(totals.cost * 100) / 100;

  // Per-model aggregation across all days (for the "models used" breakdown).
  const byModel = {};
  for (const day of rawDays) {
    for (const m of day?.modelBreakdowns || []) {
      const name = m?.modelName;
      if (!name) continue;
      const e =
        byModel[name] ||
        (byModel[name] = { model: name, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, cost: 0, daysUsed: 0 });
      const inp = Number(m.inputTokens) || 0;
      const out = Number(m.outputTokens) || 0;
      const cr = Number(m.cacheReadTokens) || 0;
      const cc = Number(m.cacheCreationTokens) || 0;
      e.inputTokens += inp;
      e.outputTokens += out;
      e.cacheReadTokens += cr;
      e.cacheCreationTokens += cc;
      e.totalTokens += inp + out + cr + cc;
      e.cost += Number(m.cost) || 0;
      e.daysUsed += 1;
    }
  }
  const models = Object.values(byModel)
    .filter((m) => m.totalTokens > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);
  if (totals.totalTokens > 0) {
    for (const m of models) {
      m.sharePct = Math.round((m.totalTokens / totals.totalTokens) * 1000) / 10;
      m.cost = Math.round(m.cost * 100) / 100;
    }
  }

  // Per-day, per-model tokens/cost — lets the UI scope the models-used breakdown
  // to an arbitrary timeframe without re-running ccusage.
  const dailyModels = {};
  for (const day of rawDays) {
    const date = day?.date || day?.period;
    if (!date) continue;
    for (const m of day?.modelBreakdowns || []) {
      const name = m?.modelName;
      if (!name) continue;
      const tokens =
        (Number(m.inputTokens) || 0) + (Number(m.outputTokens) || 0) + (Number(m.cacheReadTokens) || 0) + (Number(m.cacheCreationTokens) || 0);
      const entry = dailyModels[date] || (dailyModels[date] = {});
      const e = entry[name] || (entry[name] = { tokens: 0, cost: 0 });
      e.tokens += tokens;
      e.cost += Number(m.cost) || 0;
    }
  }

  return { days: daysOut, totals, models, dailyModels };
}