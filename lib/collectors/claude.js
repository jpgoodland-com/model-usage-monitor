// Claude collector:
//  - account limits from the (undocumented) OAuth usage endpoint Claude Code's /usage uses,
//    authenticated with the local Claude Code login (macOS keychain first, legacy file fallback).
//  - usage history from local Claude Code session logs via ccusage.
// Tokens are used in-process only and never leave the machine or appear in API responses.
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { cached } from '../cache.js';
import { run, round1, ccusageHistory } from './helpers.js';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';
const CREDS_FILE = path.join(os.homedir(), '.claude', '.credentials.json');

// The oauth usage endpoint is undocumented and rate limited — keep polling gentle.
const LIMITS_TTL_MS = 120_000;
const HISTORY_TTL_MS = 300_000;

async function readCredentials() {
  // Claude Code 2.x stores credentials in the macOS keychain; older versions used a file.
  try {
    const out = await run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { timeout: 8000 });
    const parsed = JSON.parse(out.trim());
    const oauth = parsed?.claudeAiOauth;
    if (oauth?.accessToken) return { ...oauth, source: 'keychain' };
  } catch {
    // fall through to file
  }
  const raw = await readFile(CREDS_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  const oauth = parsed?.claudeAiOauth;
  if (!oauth?.accessToken) {
    throw new Error('No Claude OAuth token found — log in with the `claude` CLI first');
  }
  return { ...oauth, source: 'file' };
}

function normBucket(b) {
  if (!b) return null;
  return {
    usedPct: round1(b.utilization ?? b.utilization_precise),
    precisePct: b.utilization_precise != null ? round1(b.utilization_precise) : null,
    resetsAt: b.resets_at ?? null,
    lockedReason: b.locked_reason ?? null,
  };
}

async function fetchLimits() {
  const creds = await readCredentials();
  const res = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'ai-usage-monitor/0.1',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error('Claude login token expired or revoked — run `claude` in a terminal and re-authenticate to refresh limits');
    err.code = 'AUTH';
    throw err;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Claude usage API returned HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`);
  }
  const body = await res.json();

  // Generic limit rows (session, weekly, per-model…) — faithful to Claude Code's /usage.
  const limits = Array.isArray(body.limits)
    ? body.limits
        .filter((l) => l && l.percent != null)
        .map((l) => ({
          kind: l.kind ?? null,
          group: l.group ?? null,
          usedPct: round1(l.percent),
          precisePct: l.percent_precise != null ? round1(l.percent_precise) : null,
          resetsAt: l.resets_at ?? null,
          severity: l.severity ?? null,
          isActive: !!l.is_active,
        }))
    : [];

  const extra = body.extra_usage;
  return {
    plan: creds.subscriptionType ?? null,
    rateLimitTier: creds.rateLimitTier ?? null,
    tokenSource: creds.source,
    fiveHour: normBucket(body.five_hour),
    sevenDay: normBucket(body.seven_day),
    extraUsage:
      extra && extra.is_enabled
        ? {
            monthlyLimit: extra.monthly_limit ?? null,
            usedCredits: extra.used_credits ?? null,
            usedPct: round1(extra.utilization),
            currency: extra.currency ?? null,
          }
        : null,
    limits,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchHistory() {
  const { days, totals, models, dailyModels } = await ccusageHistory('claude', { days: 31 });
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
  return {
    days,
    totals,
    models,
    dailyModels,
    today,
    last7,
    weekTotals,
    fetchedAt: new Date().toISOString(),
  };
}

async function guard(name, fn) {
  try {
    const { data, cachedAt, stale, error } = await fn();
    return { ok: true, data, cachedAt, stale: !!stale, error: error ?? null };
  } catch (err) {
    return { ok: false, error: err?.message ? String(err.message) : String(err), code: err?.code ?? null };
  }
}

export async function collectClaude() {
  const [limits, history] = await Promise.all([
    guard('limits', () => cached('claude.limits', LIMITS_TTL_MS, fetchLimits)),
    guard('history', () => cached('claude.history', HISTORY_TTL_MS, fetchHistory)),
  ]);
  return { limits, history };
}