// Antigravity collector:
//  - account quota from the official `agy usage --json` CLI (Antigravity CLI 1.5.22+).
//  - usage history from local Antigravity session logs via ccusage.
import os from 'node:os';
import path from 'node:path';
import { cached } from '../cache.js';
import { run, round1, ccusageHistory } from './helpers.js';

const QUOTA_TTL_MS = 120_000;
const HISTORY_TTL_MS = 300_000;

async function resolveAgy() {
  if (process.env.AGY_PATH) return process.env.AGY_PATH;
  const homeBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  try {
    await run('agy', ['--version'], { timeout: 8000 });
    return 'agy';
  } catch (err) {
    if (err.code === 'ENOENT') {
      // Not on PATH; fall back to the conventional install location.
      const { access } = await import('node:fs/promises');
      await access(homeBin);
      return homeBin;
    }
    throw err;
  }
}

async function fetchQuota() {
  const agy = await resolveAgy();
  let out;
  try {
    out = await run(agy, ['usage', '--json'], { timeout: 30_000 });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('Antigravity CLI (`agy`) not found — install it or set AGY_PATH');
    }
    const detail = err.stderr ? `: ${err.stderr.slice(0, 200)}` : err.message ? `: ${err.message}` : '';
    throw new Error(`\`agy usage\` failed${detail}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error('Unexpected `agy usage --json` output');
  }
  const data = parsed?.command?.data ?? parsed?.response?.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('`agy usage` returned no quota groups — is the Antigravity CLI signed in?');
  }
  const groups = data.groups.map((g) => ({
    name: g.name ?? 'Unknown group',
    description: g.description ?? null,
    buckets: (g.buckets || []).map((b) => ({
      id: b.id ?? null,
      name: b.name ?? null,
      window: b.window ?? null,
      disabled: !!b.disabled,
      remainingPct: b.remaining_fraction != null ? round1(Number(b.remaining_fraction) * 100) : null,
      resetsAt: b.reset_time ?? null,
      note: b.description ?? null,
    })),
  }));
  return { groups, fetchedAt: new Date().toISOString() };
}

async function fetchHistory() {
  const { days, totals, models, dailyModels } = await ccusageHistory('antigravity', { days: 31 });
  const today = days.length ? days[days.length - 1] : null;
  const last7 = days.slice(-7);
  const weekTotals = last7.reduce(
    (acc, d) => {
      acc.totalTokens += d.totalTokens;
      acc.cost += d.cost;
      return acc;
    },
    { totalTokens: 0, cost: 0 }
  );
  weekTotals.cost = Math.round(weekTotals.cost * 100) / 100;
  return { days, totals, models, dailyModels, today, last7, weekTotals, fetchedAt: new Date().toISOString() };
}

async function guard(fn) {
  try {
    const { data, cachedAt, stale, error } = await fn();
    return { ok: true, data, cachedAt, stale: !!stale, error: error ?? null };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err) };
  }
}

export async function collectAntigravity() {
  const [quota, history] = await Promise.all([
    guard(() => cached('antigravity.quota', QUOTA_TTL_MS, fetchQuota)),
    guard(() => cached('antigravity.history', HISTORY_TTL_MS, fetchHistory)),
  ]);
  return { quota, history };
}