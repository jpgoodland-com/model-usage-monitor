// AI Usage Monitor — frontend. Tabbed dashboard: Usage / Performance / Settings.
'use strict';

const state = {
  snapshot: null,
  performance: null,
  settings: null,
  detectResult: null,
  timer: null,
  intervalMs: Number(localStorage.getItem('aum.intervalMs') ?? 20000),
  timeframeDays: Number(localStorage.getItem('aum.timeframeDays') ?? 7),
  activeTab: localStorage.getItem('aum.tab') || 'usage',
  selectedModel: null,
  refreshing: false,
};

// ---------- formatting helpers ----------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtInt(n) {
  return n == null ? '—' : Number(n).toLocaleString('en-US');
}

function fmtCompact(n) {
  if (n == null) return '—';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function fmtCost(n) {
  if (n == null) return '—';
  return '$' + Number(n).toFixed(2);
}

function fmtDuration(sec) {
  if (sec == null) return '—';
  sec = Math.max(0, Math.floor(sec));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime()) ? '—' : dt.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}

function countdownText(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return 'resetting…';
  const min = Math.floor(ms / 60000);
  if (min < 60) return `resets in ${min}m`;
  const h = Math.floor(min / 60);
  if (h < 48) return `resets in ${h}h ${min % 60}m`;
  return `resets ${new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

function usedSeverity(pct) {
  if (pct == null) return 'gray';
  if (pct >= 90) return 'red';
  if (pct >= 70) return 'yellow';
  return 'green';
}

function bar(pct, severity) {
  const w = Math.max(0, Math.min(100, pct == null ? 0 : pct));
  return `<div class="bar"><div class="fill ${severity}" style="width:${w}%"></div></div>`;
}

function pill(cls, text) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

function errBox(msg, warn = false) {
  return `<div class="error-box${warn ? ' warn' : ''}">${msg}</div>`;
}

function shortModel(id) {
  if (!id) return '—';
  const s = String(id);
  return s.length > 46 ? s.slice(0, 43) + '…' : s;
}

// ---------- timeframe ----------

const TIMEFRAMES = [
  { days: 1, label: '1d' },
  { days: 3, label: '3d' },
  { days: 5, label: '5d' },
  { days: 7, label: '1w' },
  { days: 14, label: '2w' },
  { days: 28, label: '4w' },
];

function tfLabel(days) {
  return (TIMEFRAMES.find((t) => t.days === days) || { label: `${days}d` }).label;
}

// Inclusive local-date cutoff (YYYY-MM-DD) for the selected timeframe.
function timeframeCutoffDate(days) {
  const d = new Date(Date.now() - (days - 1) * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function periodTotals(daysArr) {
  return daysArr.reduce(
    (a, d) => {
      a.totalTokens += d.totalTokens || 0;
      a.cost += d.cost || 0;
      a.inputTokens += d.inputTokens || 0;
      a.outputTokens += d.outputTokens || 0;
      a.cacheReadTokens += d.cacheReadTokens || 0;
      a.cacheCreationTokens += d.cacheCreationTokens || 0;
      return a;
    },
    { totalTokens: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  );
}

// Models-used rows scoped to the timeframe, from per-day per-model breakdowns
// (Claude / Antigravity history payloads).
function modelsFromDailyModels(dailyModels, cutoff) {
  const byModel = {};
  for (const [date, models] of Object.entries(dailyModels || {})) {
    if (date < cutoff) continue;
    for (const [name, m] of Object.entries(models)) {
      const e = byModel[name] || (byModel[name] = { model: name, totalTokens: 0, cost: 0, daysUsed: 0 });
      e.totalTokens += m.tokens || 0;
      e.cost += m.cost || 0;
      e.daysUsed += 1;
    }
  }
  const rows = Object.values(byModel)
    .filter((m) => m.totalTokens > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const total = rows.reduce((s, m) => s + m.totalTokens, 0);
  for (const m of rows) {
    m.sharePct = total ? Math.round((m.totalTokens / total) * 1000) / 10 : null;
    m.cost = Math.round(m.cost * 100) / 100;
  }
  return rows;
}

// Models-used rows scoped to the timeframe, from per-model daily token maps
// (local-model / unpriced usage).
function modelsFromLocalDaily(models, cutoff) {
  const rows = (models || [])
    .map((m) => {
      let totalTokens = 0;
      let daysUsed = 0;
      for (const [date, tokens] of Object.entries(m.daily || {})) {
        if (date >= cutoff) {
          totalTokens += tokens;
          daysUsed += 1;
        }
      }
      return { model: m.model, totalTokens, daysUsed, sharePct: null };
    })
    .filter((m) => m.totalTokens > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const total = rows.reduce((s, m) => s + m.totalTokens, 0);
  for (const m of rows) m.sharePct = total ? Math.round((m.totalTokens / total) * 1000) / 10 : null;
  return rows;
}

function sharesOf(counts) {
  const total = Object.values(counts || {}).reduce((a, b) => a + b, 0);
  if (!total) return null;
  return Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Math.round((v / total) * 100)]));
}

// Client-side mirror of the server's per-model aggregation, scoped to a
// (already filtered) list of sessions — lets the timeframe selector recompute
// everything instantly without another API round-trip.
function computeModelStats(sessions) {
  const e = {
    sessions: 0,
    servingSec: 0,
    requestsServed: 0,
    promptTokens: 0,
    completionTokens: 0,
    rates: [],
    ttftP50: null,
    ttftP95: null,
    mem: {},
    thermal: {},
    firstSeen: null,
    lastSeen: null,
    inProgress: false,
  };
  for (const s of sessions) {
    e.sessions += 1;
    e.servingSec += s.durationSec || 0;
    e.requestsServed += s.requests?.served ?? 0;
    e.promptTokens += s.tokens?.prompt ?? 0;
    e.completionTokens += s.tokens?.completion ?? 0;
    if (s.activeTokPerSec != null) e.rates.push(s.activeTokPerSec);
    if (e.ttftP50 == null && s.ttft?.p50End != null) {
      e.ttftP50 = s.ttft.p50End;
      e.ttftP95 = s.ttft.p95End;
    }
    for (const [k, v] of Object.entries(s.memoryPressure || {})) e.mem[k] = (e.mem[k] || 0) + v;
    for (const [k, v] of Object.entries(s.thermal || {})) e.thermal[k] = (e.thermal[k] || 0) + v;
    if (!e.firstSeen || s.startedAt < e.firstSeen) e.firstSeen = s.startedAt;
    const end = s.endedAt || s.startedAt;
    if (!e.lastSeen || end > e.lastSeen) e.lastSeen = end;
    if (s.inProgress) e.inProgress = true;
  }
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
  delete e.rates;
  return e;
}

// ---------- sparkline ----------

function sparkline(days, valueFn, titleFn) {
  const max = Math.max(1, ...days.map(valueFn));
  const bars = days
    .map((d) => {
      const v = valueFn(d);
      const h = v > 0 ? Math.max(3, Math.round((v / max) * 100)) : 0;
      const cls = v > 0 ? 'day' : 'day zero';
      const style = h > 0 ? `style="height:${h}%"` : 'style="height:2px"';
      return `<div class="${cls}" ${style} title="${esc(titleFn(d))}"></div>`;
    })
    .join('');
  const first = days.length ? days[0].date : '';
  const last = days.length ? days[days.length - 1].date : '';
  return `<div class="spark">${bars}</div><div class="spark-labels"><span>${esc(first)}</span><span>${esc(last)}</span></div>`;
}

// ---------- models-used card (per-provider model breakdown) ----------

function modelsCard(title, rows, opts = {}) {
  if (!rows) return '';
  if (!rows.length) {
    return `<div class="card"><h3>${esc(title)}</h3><div class="note">No model usage recorded in the selected timeframe.</div></div>`;
  }
  const showCost = opts.showCost && rows.some((m) => m.cost > 0);
  const MAX = 10;
  const list = rows.slice(0, MAX).map((m) => {
      const share = m.sharePct != null ? m.sharePct : null;
      const nums = [
        share != null ? `${share}%` : null,
        `${fmtCompact(m.totalTokens)} tok`,
        showCost ? fmtCost(m.cost) : null,
        m.daysUsed != null ? `${m.daysUsed}d used` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return `
      <div class="limit-row">
        <div class="top">
          <span class="name" title="${esc(m.model)}">${esc(m.model)}</span>
          <span class="nums">${esc(nums)}</span>
        </div>
        ${bar(share, 'blue')}
      </div>`;
    })
    .join('');
  const rest = rows.length > MAX ? `<div class="note">+ ${rows.length - MAX} smaller model${rows.length - MAX === 1 ? '' : 's'}</div>` : '';
  const sub = opts.subtitle ? ` <span class="sub">${esc(opts.subtitle)}</span>` : '';
  return `<div class="card"><h3>${esc(title)}${sub}</h3>${list}${rest}</div>`;
}

// ---------- usage history card (shared by Claude & Antigravity) ----------

function usageCard(title, hist, emptyMsg) {
  if (!hist.ok) {
    return `<div class="card"><h3>${esc(title)}</h3>${errBox(esc(hist.error))}</div>`;
  }
  const d = hist.data;
  if (!d || !d.days || d.days.length === 0) {
    return `<div class="card"><h3>${esc(title)}</h3><div class="note">${esc(emptyMsg)}</div></div>`;
  }
  const tf = state.timeframeDays;
  const cutoff = timeframeCutoffDate(tf);
  const periodDays = d.days.filter((x) => x.date >= cutoff);
  const today = d.days[d.days.length - 1];
  if (!periodDays.length) {
    return `<div class="card"><h3>${esc(title)} <span class="sub">last ${tfLabel(tf)}</span></h3><div class="note">No usage recorded in the selected timeframe.</div></div>`;
  }
  const pt = periodTotals(periodDays);
  const avgPerDay = Math.round(pt.totalTokens / periodDays.length);
  return `
  <div class="card">
    <h3>${esc(title)} <span class="sub">last ${tfLabel(tf)} · ${d.days.length} days of logs</span></h3>
    <div class="kv-grid">
      <div class="kv"><div class="k">Today tokens</div><div class="v">${fmtCompact(today?.totalTokens)} <small>in ${fmtCompact(today?.inputTokens)} · out ${fmtCompact(today?.outputTokens)}</small></div></div>
      <div class="kv"><div class="k">Today cost</div><div class="v">${fmtCost(today?.cost)}</div></div>
      <div class="kv"><div class="k">${tfLabel(tf)} total</div><div class="v">${fmtCompact(pt.totalTokens)} <small>avg ${fmtCompact(avgPerDay)}/day</small></div></div>
      <div class="kv"><div class="k">${tfLabel(tf)} cost</div><div class="v">${fmtCost(pt.cost)}</div></div>
    </div>
    ${sparkline(
      periodDays,
      (x) => x.totalTokens,
      (x) => `${x.date}: ${fmtInt(x.totalTokens)} tokens (${fmtInt(x.inputTokens)} in / ${fmtInt(x.outputTokens)} out, cache read ${fmtCompact(x.cacheReadTokens)}) — ${fmtCost(x.cost)}`
    )}
    <div class="note">Cache-read tokens (${tfLabel(tf)}): ${fmtCompact(pt.cacheReadTokens)} · cache creation: ${fmtCompact(pt.cacheCreationTokens)}</div>
  </div>`;
}

// ---------- Claude panel ----------

function claudeLimitRow(label, bucket) {
  if (!bucket) return '';
  const sev = usedSeverity(bucket.usedPct);
  const pct = bucket.usedPct == null ? '—' : `${bucket.usedPct}%`;
  return `
    <div class="limit-row">
      <div class="top">
        <span class="name">${esc(label)}</span>
        <span class="nums">${pct} used${bucket.resetsAt ? ` · <span class="countdown" data-ts="${esc(bucket.resetsAt)}">${esc(countdownText(bucket.resetsAt))}</span>` : ''}</span>
      </div>
      ${bar(bucket.usedPct, sev)}
    </div>`;
}

function renderClaude(sec, snap) {
  const c = snap.claude;
  const limits = c.limits;
  let headerMeta = '';
  let body = '';

  let limitsInner = '';
  if (limits.ok) {
    const d = limits.data;
    const badges = [];
    if (d.plan) badges.push(pill('', `plan: ${d.plan}`));
    if (d.rateLimitTier) badges.push(pill('', d.rateLimitTier));
    headerMeta = badges.join(' ');

    let rows = '';
    if (d.limits && d.limits.length) {
      for (const l of d.limits) {
        const label = l.kind === 'session' ? '5-hour session'
          : l.kind === 'weekly_all' ? 'Weekly (all models)'
          : l.kind.replace(/_/g, ' ');
        rows += claudeLimitRow(label, { usedPct: l.usedPct, resetsAt: l.resetsAt });
      }
    } else {
      rows += claudeLimitRow('5-hour session', d.fiveHour);
      rows += claudeLimitRow('Weekly (all models)', d.sevenDay);
    }
    if (d.extraUsage) {
      rows += claudeLimitRow('Extra usage (credits)', { usedPct: d.extraUsage.usedPct, resetsAt: null });
    }
    limitsInner = rows + `<div class="note">Updated ${esc(timeAgo(d.fetchedAt))} · source: ${esc(d.tokenSource)} login</div>`;
  } else if (limits.code === 'AUTH') {
    limitsInner = errBox(`⚠ ${esc(limits.error)}`, true);
    headerMeta = pill('yellow', 'auth needed');
  } else {
    limitsInner = errBox(esc(limits.error));
    headerMeta = pill('red', 'limits unavailable');
  }

  body += `<div class="card"><h3>Account limits</h3>${limitsInner}</div>`;
  body += usageCard('Usage — local session logs', c.history, 'No Claude Code session logs found.');
  const claudeModelRows = c.history.ok ? modelsFromDailyModels(c.history.data.dailyModels, timeframeCutoffDate(state.timeframeDays)) : null;
  body += modelsCard('Models used', claudeModelRows, {
    showCost: true,
    subtitle: claudeModelRows?.length
      ? `${fmtCompact(claudeModelRows.reduce((s, m) => s + m.totalTokens, 0))} tokens in ${tfLabel(state.timeframeDays)}`
      : '',
  });

  sec.innerHTML = `
    <div class="provider-header">
      <h2>Claude ${headerMeta}</h2>
    </div>
    ${body}`;
}

// ---------- Antigravity panel ----------

function agyBucketRow(b) {
  if (b.disabled) {
    return `
    <div class="limit-row">
      <div class="top">
        <span class="name">${esc(displayBucketName(b))}</span>
        <span class="nums">not applicable</span>
      </div>
      ${bar(0, 'gray')}
      ${b.note ? `<div class="note" title="${esc(b.note)}">${esc(b.note.slice(0, 90))}${b.note.length > 90 ? '…' : ''}</div>` : ''}
    </div>`;
  }
  // Display as quota USED % (same semantics as the Claude panel).
  const used = b.remainingPct != null ? Math.round((100 - b.remainingPct) * 10) / 10 : null;
  const sev = usedSeverity(used);
  const pct = used == null ? '—' : `${used}%`;
  return `
    <div class="limit-row" title="${esc(b.note || '')}">
      <div class="top">
        <span class="name">${esc(displayBucketName(b))}</span>
        <span class="nums">${pct} used${b.resetsAt ? ` · <span class="countdown" data-ts="${esc(b.resetsAt)}">${esc(countdownText(b.resetsAt))}</span>` : ''}</span>
      </div>
      ${bar(used, sev)}
    </div>`;
}

// agy names buckets "… Limit Remaining"; we display used %, so rename to avoid
// reading as "Weekly Limit Remaining: 10.7% used".
function displayBucketName(b) {
  const name = b.name || b.id || '';
  return name.replace(/\s*Limit Remaining$/i, ' limit');
}

function renderAntigravity(sec, snap) {
  const a = snap.antigravity;
  const quota = a.quota;
  let headerMeta = '';
  let body = '';

  let quotaInner = '';
  if (quota.ok) {
    const groups = quota.data.groups || [];
    if (!groups.length) {
      quotaInner = `<div class="note">No quota groups returned.</div>`;
    }
    for (const g of groups) {
      quotaInner += `<div class="limit-group"><div class="note" style="margin:6px 0 8px">${esc(g.name)}</div>`;
      for (const b of g.buckets) quotaInner += agyBucketRow(b);
      quotaInner += `</div>`;
    }
    quotaInner += `<div class="note">Updated ${esc(timeAgo(quota.data.fetchedAt))} · source: agy CLI</div>`;
    // header badge: highest quota usage across enabled buckets (used % semantics)
    const usedVals = groups
      .flatMap((g) => g.buckets)
      .filter((b) => !b.disabled && b.remainingPct != null)
      .map((b) => Math.round((100 - b.remainingPct) * 10) / 10);
    if (usedVals.length) {
      const max = Math.max(...usedVals);
      headerMeta = pill(usedSeverity(max), `highest usage ${max}%`);
    }
  } else {
    quotaInner = errBox(esc(quota.error));
    headerMeta = pill('red', 'quota unavailable');
  }

  body += `<div class="card"><h3>Account quota</h3>${quotaInner}</div>`;
  body += usageCard('Usage — local session logs', a.history, 'No Antigravity session logs found.');
  const agyModelRows = a.history.ok ? modelsFromDailyModels(a.history.data.dailyModels, timeframeCutoffDate(state.timeframeDays)) : null;
  body += modelsCard('Models used', agyModelRows, {
    showCost: true,
    subtitle: agyModelRows?.length
      ? `${fmtCompact(agyModelRows.reduce((s, m) => s + m.totalTokens, 0))} tokens in ${tfLabel(state.timeframeDays)}`
      : '',
  });

  sec.innerHTML = `
    <div class="provider-header">
      <h2>Antigravity ${headerMeta}</h2>
    </div>
    ${body}`;
}

// ---------- Splash panel ----------

function renderSplash(sec, snap) {
  const s = snap.splash;
  let headerMeta = '';
  let body = '';

  if (!s.ok) {
    headerMeta = pill('red', 'offline');
    body = `<div class="card"><h3>Local server</h3>${errBox(`Splash server unreachable at <code>${esc(s.baseUrl)}</code>.<br><span class="note">${esc(s.error)}</span>`)}</div>`;
  } else {
    const d = s.data;
    headerMeta = d.ready ? pill('green', 'ready') : pill('yellow', 'starting…');
    const memSev = d.memoryPressure === 'normal' ? 'green' : d.memoryPressure === 'warning' ? 'yellow' : 'red';
    const thermSev = d.thermalState === 'nominal' ? 'green' : d.thermalState === 'fair' ? 'yellow' : 'red';

    body += `
    <div class="card">
      <h3>Server <span class="sub">${esc(d.model || '')}</span></h3>
      <div class="kv-grid">
        <div class="kv"><div class="k">Uptime</div><div class="v">${fmtDuration(d.uptimeSec)}</div></div>
        <div class="kv"><div class="k">Memory pressure</div><div class="v">${pill(memSev, d.memoryPressure || '?')}</div></div>
        <div class="kv"><div class="k">Thermal</div><div class="v">${pill(thermSev, d.thermalState || '?')}</div></div>
        <div class="kv"><div class="k">Max context</div><div class="v">${fmtCompact(d.maxContextTokens)} <small>tok</small></div></div>
      </div>
      <div class="note">Started ${esc(d.startedAt ? new Date(d.startedAt).toLocaleString() : '?')} · counters are since server start</div>
    </div>

    <div class="card">
      <h3>Activity</h3>
      <div class="kv-grid">
        <div class="kv"><div class="k">Active requests</div><div class="v">${fmtInt(d.activeRequests)}${d.httpCapacity ? ` <small>of ${d.httpCapacity} capacity</small>` : ''}</div></div>
        <div class="kv"><div class="k">Requests served</div><div class="v">${fmtInt(d.requests?.completed)}</div></div>
        <div class="kv"><div class="k">Failed / cancelled</div><div class="v">${fmtInt(d.requests?.failed)} / ${fmtInt(d.requests?.cancelled)}</div></div>
        <div class="kv"><div class="k">Prompt tokens</div><div class="v">${fmtCompact(d.tokens?.prompt)}</div></div>
        <div class="kv"><div class="k">Completion tokens</div><div class="v">${fmtCompact(d.tokens?.completion)}</div></div>
        <div class="kv"><div class="k">Total tokens</div><div class="v">${fmtCompact(d.tokens?.total)}</div></div>
        <div class="kv"><div class="k">Decode speed</div><div class="v">${d.throughput?.decodeTokPerSec ?? '—'} <small>tok/s</small></div></div>
        <div class="kv"><div class="k">Avg speed</div><div class="v">${d.throughput?.avgTokPerSec ?? '—'} <small>tok/s</small></div></div>
        <div class="kv"><div class="k">TTFT p50 / p95</div><div class="v">${Math.round(d.latencyMs?.ttftP50 ?? NaN)} / ${Math.round(d.latencyMs?.ttftP95 ?? NaN)} <small>ms</small></div></div>
      </div>
      ${d.kv ? `
      <div class="limit-row" style="margin-top:12px">
        <div class="top">
          <span class="name">KV cache</span>
          <span class="nums">${fmtInt(d.kv.pagesActive)} active · ${fmtInt(d.kv.pagesCache)} cached · ${fmtInt(d.kv.pagesFree)} free (${fmtInt(d.kv.allocatedMB)} MB)</span>
        </div>
        ${bar(d.kv.pagesAllocated ? (d.kv.pagesActive / d.kv.pagesAllocated) * 100 : 0, 'green')}
      </div>` : ''}
      <div class="note">Updated ${esc(timeAgo(d.fetchedAt))} · ${esc(s.baseUrl)}/status</div>
    </div>`;
  }

  // Models used across local engines (from agent session logs) — independent of server state.
  const lm = snap.localModels;
  if (lm?.ok && lm.data?.models?.length) {
    const rows = modelsFromLocalDaily(lm.data.models, timeframeCutoffDate(state.timeframeDays));
    body += modelsCard('Models used — from agent logs', rows, {
      subtitle: rows.length ? `${fmtCompact(rows.reduce((s, m) => s + m.totalTokens, 0))} tokens in ${tfLabel(state.timeframeDays)}` : '',
    });
  }

  sec.innerHTML = `
    <div class="provider-header">
      <h2>Splash <span class="badge">local model</span> ${headerMeta}</h2>
    </div>
    ${body}`;
}

// ---------- Performance tab ----------

async function refreshPerformance() {
  try {
    const res = await fetch('/api/performance', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.performance = await res.json();
    renderPerformance();
  } catch (err) {
    document.getElementById('tab-performance').innerHTML = errBox(`Failed to load performance data: ${esc(err.message)}`);
  }
}

function modelList(p) {
  const map = new Map();
  if (p.usage?.ok) {
    for (const m of p.usage.data.models) {
      map.set(m.model, { id: m.model, usage: m, perf: null, lastSeen: m.lastUsed });
    }
  }
  for (const [id, perf] of Object.entries(p.perfByModel || {})) {
    const e = map.get(id) || { id, usage: null, perf: null, lastSeen: perf.firstSeen };
    e.perf = perf;
    if (perf.lastSeen > e.lastSeen) e.lastSeen = perf.lastSeen;
    map.set(id, e);
  }
  return [...map.values()].sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : -1));
}

function shareText(share) {
  if (!share) return '—';
  return Object.entries(share)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${k} ${v}%`)
    .join(' · ');
}

function renderPerformance() {
  const p = state.performance;
  const el = document.getElementById('tab-performance');
  if (!p) {
    el.innerHTML = '<div class="note">Loading…</div>';
    return;
  }

  const models = modelList(p);
  const servingModel = p.splash.ok && p.splash.data.ready ? p.splash.data.model : null;
  if (!state.selectedModel || !models.some((m) => m.id === state.selectedModel)) {
    state.selectedModel = (servingModel && models.find((m) => m.id === servingModel)?.id) || models[0]?.id || null;
  }

  // Timeframe scoping: sessions overlapping the window (including the live
  // in-progress session, which the server reports separately from finalized ones),
  // aggregated client-side.
  const tf = state.timeframeDays;
  const cutoffISO = new Date(Date.now() - tf * 86400000).toISOString();
  const inWindow = (s) => (s.endedAt || s.startedAt) >= cutoffISO;
  const periodSessions = [
    ...(p.current && inWindow(p.current) ? [p.current] : []),
    ...(p.sessions || []).filter(inWindow),
  ];
  const sessionsByModel = {};
  for (const s of periodSessions) {
    (sessionsByModel[s.model] ||= []).push(s);
  }
  const statsByModel = {};
  for (const [model, list] of Object.entries(sessionsByModel)) {
    statsByModel[model] = computeModelStats(list);
  }

  // --- current server card ---
  let currentHtml = '';
  if (p.splash.ok) {
    const d = p.splash.data;
    const eng = d.engine || {};
    const engineBits = [];
    if (eng.runtime) engineBits.push(`${eng.runtime} runtime`);
    if (eng.metalHealthy === true) engineBits.push('Metal backend healthy');
    if (eng.draft) engineBits.push('speculative decoding (draft model)');
    if (eng.aneFfn && eng.aneFfn !== 'off') engineBits.push(`ANE FFN: ${eng.aneFfn}`);
    const engineText = engineBits.length ? engineBits.join(' · ') : 'Splash (runtime unknown)';
    currentHtml = `
    <div class="card">
      <h3>Current server ${d.ready ? pill('green', 'ready') : pill('yellow', 'starting…')} ${servingModel ? pill('', 'tracking') : ''}</h3>
      <div class="kv-grid">
        <div class="kv"><div class="k">Serving</div><div class="v" style="font-size:13px">${esc(d.model || '—')}</div></div>
        <div class="kv"><div class="k">Inference engine</div><div class="v" style="font-size:13px" title="${esc(engineText)}">${esc(engineText)}</div></div>
        <div class="kv"><div class="k">Uptime</div><div class="v">${fmtDuration(d.uptimeSec)}</div></div>
        <div class="kv"><div class="k">Active requests</div><div class="v">${fmtInt(d.activeRequests)}</div></div>
        <div class="kv"><div class="k">Inference speed</div><div class="v">${d.throughput?.decodeTokPerSec ?? '—'} <small>tok/s</small></div></div>
        <div class="kv"><div class="k">Tokens this server life</div><div class="v">${fmtCompact(d.tokens?.total)}</div></div>
        <div class="kv"><div class="k">Memory / thermal</div><div class="v" style="font-size:13px">${esc(d.memoryPressure || '?')} / ${esc(d.thermalState || '?')}</div></div>
      </div>
      <div class="note">Sampled every ${esc(String(state.settings?.sampleIntervalSec ?? 20))}s into per-model sessions · updated ${esc(timeAgo(d.fetchedAt))}</div>
    </div>`;
  } else {
    currentHtml = `<div class="card"><h3>Current server</h3>${errBox(`Splash offline at <code>${esc(p.splash.baseUrl)}</code> — <span class="note">${esc(p.splash.error)}</span>`, true)}</div>`;
  }

  // --- model picker ---
  const options = models
    .map((m) => {
      const tag = m.id === servingModel ? ' — serving now' : '';
      return `<option value="${esc(m.id)}"${m.id === state.selectedModel ? ' selected' : ''}>${esc(shortModel(m.id))}${esc(tag)}</option>`;
    })
    .join('');
  const pickerHtml = models.length
    ? `
    <div class="card">
      <div class="model-picker">
        <label for="model-select" style="font-size:13px;color:var(--muted)">Model</label>
        <select id="model-select">${options}</select>
        <span class="note">${models.length} model${models.length === 1 ? '' : 's'} tracked</span>
      </div>
    </div>`
    : '';

  // --- selected model detail ---
  let detailHtml = '';
  const sel = models.find((m) => m.id === state.selectedModel);
  if (sel) {
    // performance metrics (scoped to the selected timeframe)
    let perfInner;
    const e = statsByModel[state.selectedModel] || null;
    if (e) {
      perfInner = `
      <div class="kv-grid">
        <div class="kv"><div class="k">Sessions tracked</div><div class="v">${fmtInt(e.sessions)}${e.inProgress ? ' ' + pill('green', 'live') : ''}</div></div>
        <div class="kv"><div class="k">Serving time</div><div class="v">${fmtDuration(e.servingSec)}</div></div>
        <div class="kv"><div class="k">Requests served</div><div class="v">${fmtInt(e.requestsServed)}</div></div>
        <div class="kv"><div class="k">Prompt tokens</div><div class="v">${fmtCompact(e.promptTokens)}</div></div>
        <div class="kv"><div class="k">Completion tokens</div><div class="v">${fmtCompact(e.completionTokens)}</div></div>
        <div class="kv"><div class="k">Inference speed (min/avg/max)</div><div class="v">${
          e.rateStats
            ? `${e.rateStats.min} / ${e.rateStats.avg} / ${e.rateStats.max} <small>tok/s · ${e.rateStats.sessions} session${e.rateStats.sessions === 1 ? '' : 's'}</small>`
            : '—'
        }</div></div>
        <div class="kv"><div class="k">Effective (incl. idle)</div><div class="v">${e.effectiveTokPerSec ?? '—'} <small>tok/s</small></div></div>
        <div class="kv"><div class="k">TTFT p50 / p95</div><div class="v">${e.ttftP50 != null ? Math.round(e.ttftP50) + ' / ' + Math.round(e.ttftP95) : '—'} <small>ms</small></div></div>
        <div class="kv"><div class="k">Memory pressure</div><div class="v" style="font-size:13px">${esc(shareText(e.memShare))}</div></div>
        <div class="kv"><div class="k">Thermal</div><div class="v" style="font-size:13px">${esc(shareText(e.thermalShare))}</div></div>
        <div class="kv"><div class="k">First seen</div><div class="v" style="font-size:13px">${esc(fmtDateTime(e.firstSeen))}</div></div>
        <div class="kv"><div class="k">Last seen</div><div class="v" style="font-size:13px">${esc(fmtDateTime(e.lastSeen))}</div></div>
      </div>
      <div class="note">Inference speed = completion tokens ÷ time actually spent decoding (excludes idle), min / avg / max across the model's timed serving sessions. Effective includes idle gaps. TTFT percentiles as reported by Splash (cumulative for the latest session).</div>`;
    } else {
      perfInner = `<div class="note">No serving sessions for this model in the selected timeframe (${tfLabel(tf)}). Widen the timeframe, or check the sessions table — older sessions may exist.</div>`;
    }

    // log-derived usage (scoped to the selected timeframe)
    let usageInner;
    if (sel.usage) {
      const cutoffDate = timeframeCutoffDate(tf);
      const entries = Object.entries(sel.usage.daily || {})
        .filter(([date]) => date >= cutoffDate)
        .sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (entries.length) {
        const days = entries.map(([date, tokens]) => ({ date, totalTokens: tokens }));
        const periodTokens = entries.reduce((s, [, t]) => s + t, 0);
        usageInner = `
        <div class="kv-grid">
          <div class="kv"><div class="k">${tfLabel(tf)} tokens</div><div class="v">${fmtCompact(periodTokens)}</div></div>
          <div class="kv"><div class="k">Days used</div><div class="v">${fmtInt(entries.length)}</div></div>
          <div class="kv"><div class="k">First used</div><div class="v" style="font-size:13px">${esc(entries[0][0])}</div></div>
          <div class="kv"><div class="k">Last used</div><div class="v" style="font-size:13px">${esc(entries[entries.length - 1][0])}</div></div>
        </div>
        ${sparkline(days, (x) => x.totalTokens, (x) => `${x.date}: ${fmtInt(x.totalTokens)} tokens`)}
        <div class="note">From agent session logs (ccusage) — within the selected timeframe.</div>`;
      } else {
        usageInner = `<div class="note">No log-derived usage in the selected timeframe.</div>`;
      }
    } else {
      usageInner = `<div class="note">No log-derived usage found for this model id.</div>`;
    }

    detailHtml = `
    <div class="card">
      <h3>Performance <span class="sub">${esc(sel.id)}</span></h3>
      ${perfInner}
    </div>
    <div class="card">
      <h3>Usage from agent logs</h3>
      ${usageInner}
    </div>`;
  } else if (!p.usage?.ok && !Object.keys(p.perfByModel || {}).length) {
    detailHtml = `<div class="card"><h3>Models</h3><div class="note">No local models tracked yet. Models appear here once Splash serves them${p.usage?.ok ? '' : ' or once agent logs are parsed'}.</div></div>`;
  }

  // --- recent sessions table (scoped to the selected timeframe) ---
  let sessionsHtml;
  const sessions = periodSessions;
  if (sessions.length) {
    const rows = sessions
      .slice(0, 25)
      .map(
        (s) => `
      <tr>
        <td>${esc(fmtDateTime(s.startedAt))}</td>
        <td class="model" title="${esc(s.model)}">${esc(shortModel(s.model))}</td>
        <td>${esc(fmtDuration(s.durationSec))}${s.inProgress ? ' ' + pill('green', 'live') : ''}</td>
        <td>${fmtInt(s.requests?.served)}</td>
        <td>${fmtCompact(s.tokens?.total)}</td>
        <td title="${s.activeTokPerSec != null ? 'inference speed (decode-active time)' : 'effective speed (wall time, incl. idle)'}">${s.activeTokPerSec ?? s.effectiveTokPerSec ?? '—'}</td>
      </tr>`
      )
      .join('');
    sessionsHtml = `
    <div class="card">
      <h3>Recent serving sessions <span class="sub">newest first · last ${tfLabel(tf)} · up to 25</span></h3>
      <table class="sessions-table">
        <thead><tr><th>Started</th><th>Model</th><th>Duration</th><th>Requests</th><th>Tokens</th><th title="Inference speed (decode-active time) when available, else effective (wall time incl. idle)">tok/s</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  } else {
    sessionsHtml = `<div class="card"><h3>Recent serving sessions</h3><div class="note">No sessions in the selected timeframe (${tfLabel(tf)}) — they accumulate as the inference server serves models.</div></div>`;
  }

  const usageErr = p.usage && !p.usage.ok ? `<div class="note" style="margin-top:8px">⚠ Log-derived model usage unavailable: ${esc(p.usage.error)}</div>` : '';

  el.innerHTML = `
    ${timeframeBarHtml()}
    <div class="usage-grid">
      <div class="provider">
        ${currentHtml}
        ${pickerHtml}
        ${detailHtml}
        ${usageErr}
      </div>
      <div class="provider">
        ${sessionsHtml}
      </div>
    </div>`;

  const selEl = document.getElementById('model-select');
  if (selEl) selEl.addEventListener('change', (e) => { state.selectedModel = e.target.value; renderPerformance(); });
}

// ---------- Settings tab ----------

async function loadSettings() {
  try {
    const res = await fetch('/api/settings', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.settings = data.settings;
    if (state.activeTab === 'settings') renderSettings();
  } catch (err) {
    console.error('settings load failed:', err);
  }
}

async function putSettings(patch) {
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
  state.settings = data.settings;
  return data;
}

function setMsg(id, text, cls) {
  const el = document.getElementById(id);
  if (el) {
    el.textContent = text;
    el.className = `inline-msg ${cls || ''}`;
  }
}

function renderSettings() {
  const el = document.getElementById('tab-settings');
  const s = state.settings || {};
  const snap = state.snapshot;

  const intervalOpts = [10000, 20000, 60000, 0]
    .map((v) => `<option value="${v}"${state.intervalMs === v ? ' selected' : ''}>${v === 0 ? 'off' : v / 1000 + 's'}</option>`)
    .join('');
  const sampleOpts = [10, 20, 30, 60]
    .map((v) => `<option value="${v}"${(s.sampleIntervalSec ?? 20) === v ? ' selected' : ''}>${v}s</option>`)
    .join('');
  const retentionOpts = [30, 90, 365]
    .map((v) => `<option value="${v}"${(s.retentionDays ?? 90) === v ? ' selected' : ''}>${v} days</option>`)
    .join('');

  // data sources rows
  let sourcesHtml = '<div class="note">Waiting for first snapshot…</div>';
  if (snap) {
    const row = (label, ok, detail) => `
      <div class="source-row">
        <span>${esc(label)}</span>
        <span>${ok ? pill('green', 'ok') : pill('red', 'error')} <span class="note">${esc(detail || '')}</span></span>
      </div>`;
    sourcesHtml =
      row('Claude limits', snap.claude?.limits?.ok, snap.claude?.limits?.ok ? `plan ${snap.claude.limits.data?.plan || '?'}` : snap.claude?.limits?.error) +
      row('Claude history (logs)', snap.claude?.history?.ok, snap.claude?.history?.ok ? `${snap.claude.history.data?.days?.length ?? 0} days` : snap.claude?.history?.error) +
      row('Antigravity quota (agy)', snap.antigravity?.quota?.ok, snap.antigravity?.quota?.ok ? `${snap.antigravity.quota.data?.groups?.length ?? 0} groups` : snap.antigravity?.quota?.error) +
      row('Antigravity history (logs)', snap.antigravity?.history?.ok, snap.antigravity?.history?.ok ? `${snap.antigravity.history.data?.days?.length ?? 0} days` : snap.antigravity?.history?.error) +
      row(`Splash (${esc(s.splashUrl || '?')})`, snap.splash?.ok, snap.splash?.ok ? `model ${snap.splash.data?.model || '?'}` : snap.splash?.error);
  }

  el.innerHTML = `
    <div class="usage-grid">
      <div class="provider">
        <div class="card">
          <h3>Dashboard</h3>
          <div class="settings-row">
            <span class="lbl">Auto-refresh interval<small>How often the dashboard polls for new data</small></span>
            <select id="set-interval">${intervalOpts}</select>
          </div>
          <span id="msg-interval" class="inline-msg"></span>
        </div>

        <div class="card">
          <h3>Performance sampling</h3>
          <div class="settings-row">
            <span class="lbl">Sample interval<small>How often Splash /status is sampled into per-model sessions</small></span>
            <select id="set-sample">${sampleOpts}</select>
          </div>
          <div class="settings-row">
            <span class="lbl">Session retention<small>How long serving-session history is kept (data/perf-sessions.jsonl)</small></span>
            <select id="set-retention">${retentionOpts}</select>
          </div>
          <span id="msg-sampling" class="inline-msg"></span>
        </div>

        <div class="card">
          <h3>Splash server</h3>
          <div class="settings-row">
            <span class="lbl">Base URL<small>Local Splash inference server</small></span>
            <span style="display:flex;gap:8px;align-items:center">
              <input type="text" id="set-url" value="${esc(s.splashUrl || '')}" spellcheck="false" />
              <button type="button" id="set-url-save">Save &amp; test</button>
            </span>
          </div>
          <span id="msg-url" class="inline-msg"></span>
        </div>

        <div class="card">
          <h3>Providers <span class="sub">harnesses &amp; inference tools</span></h3>
          <div class="note">Claude, Antigravity and Splash are always on. Detection looks for other AI harnesses (via their local usage logs) and probes common inference-server ports; enable what you use and it appears on the Usage tab.</div>
          <div class="settings-row">
            <span class="lbl">Detection<small>Harness logs: Codex, Gemini, Hermes, OpenCode, Cline, Goose, Amp, Droid, Copilot, Kimi, Qwen, Grok, Pi, OpenClaw, DeepSeek Harness · Servers: Ollama, LM Studio, vLLM, llama.cpp, Jan</small></span>
            <button type="button" id="detect-btn">Detect now</button>
          </div>
          <div id="detect-results"></div>
          <span id="msg-detect" class="inline-msg"></span>
        </div>
      </div>

      <div class="provider">
        <div class="card">
          <h3>Data sources</h3>
          ${sourcesHtml}
        </div>
        <div class="card">
          <h3>Danger zone</h3>
          <div class="settings-row">
            <span class="lbl">Clear performance history<small>Deletes all recorded serving sessions; usage logs are untouched</small></span>
            <button type="button" id="clear-history" class="danger-btn">Clear history</button>
          </div>
          <span id="msg-clear" class="inline-msg"></span>
        </div>
      </div>
    </div>`;

  document.getElementById('set-interval').addEventListener('change', (e) => {
    state.intervalMs = Number(e.target.value);
    localStorage.setItem('aum.intervalMs', String(state.intervalMs));
    scheduleRefresh();
    updateAutoLabel();
    setMsg('msg-interval', 'saved ✓', 'ok');
  });
  document.getElementById('set-sample').addEventListener('change', async (e) => {
    try {
      await putSettings({ sampleIntervalSec: Number(e.target.value) });
      setMsg('msg-sampling', 'saved ✓ — sampler restarted', 'ok');
    } catch (err) {
      setMsg('msg-sampling', `failed: ${err.message}`, 'err');
    }
  });
  document.getElementById('set-retention').addEventListener('change', async (e) => {
    try {
      await putSettings({ retentionDays: Number(e.target.value) });
      setMsg('msg-sampling', 'saved ✓ — history pruned', 'ok');
    } catch (err) {
      setMsg('msg-sampling', `failed: ${err.message}`, 'err');
    }
  });
  document.getElementById('set-url-save').addEventListener('click', async () => {
    const input = document.getElementById('set-url');
    setMsg('msg-url', 'testing…');
    try {
      const data = await putSettings({ splashUrl: input.value.trim() });
      if (data.splashTest?.ok) {
        setMsg('msg-url', 'saved ✓ — Splash reachable', 'ok');
        refresh();
      } else {
        setMsg('msg-url', `saved, but test failed: ${data.splashTest?.error || 'unknown'}`, 'err');
      }
    } catch (err) {
      setMsg('msg-url', `failed: ${err.message}`, 'err');
    }
  });
  document.getElementById('clear-history').addEventListener('click', async () => {
    if (!confirm('Delete all recorded performance sessions? This cannot be undone.')) return;
    try {
      const res = await fetch('/api/performance/clear', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setMsg('msg-clear', 'history cleared ✓', 'ok');
      refreshPerformance();
    } catch (err) {
      setMsg('msg-clear', `failed: ${err.message}`, 'err');
    }
  });
  const detectBtn = document.getElementById('detect-btn');
  if (detectBtn) detectBtn.addEventListener('click', runDetection);
  renderDetectResults();
}

// ---------- provider detection ----------

// Mirrors lib/registry.js core entries (always-on providers).
const CORE_PROVIDER_IDS = { harness: ['claude', 'antigravity'], inference: ['splash'] };

function isProviderEnabled(kind, id) {
  const p = (state.settings && state.settings.providers) || { harnesses: [], inference: [] };
  const list = kind === 'harness' ? p.harnesses || [] : p.inference || [];
  return list.includes(id) || (CORE_PROVIDER_IDS[kind] || []).includes(id);
}

async function runDetection() {
  const btn = document.getElementById('detect-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Detecting…';
  }
  setMsg('msg-detect', 'scanning harness logs & probing inference ports…');
  try {
    const res = await fetch('/api/detect', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.detectResult = data;
    renderDetectResults();
    const availH = data.harnesses.filter((h) => h.available && !h.core).length;
    const availI = data.inference.registryView.filter((i) => i.available && !i.core).length;
    setMsg(
      'msg-detect',
      `done — ${availH} additional harness${availH === 1 ? '' : 'es'} with usage, ${availI} additional inference server${availI === 1 ? '' : 's'} found`,
      'ok'
    );
  } catch (err) {
    setMsg('msg-detect', `detection failed: ${err.message}`, 'err');
  } finally {
    const b = document.getElementById('detect-btn');
    if (b) {
      b.disabled = false;
      b.textContent = 'Detect now';
    }
  }
}

function providerRowHtml(kind, entry) {
  const locked = !!entry.core;
  const enabled = locked || isProviderEnabled(kind, entry.id);
  let status = '';
  if (kind === 'harness') {
    status = entry.available
      ? `${fmtCompact(entry.totalTokens)} tokens · last used ${esc(entry.lastUsed || '?')}`
      : 'no usage logs found';
  } else {
    status = entry.available
      ? `${esc(entry.url || '')}${entry.version ? ` · v${esc(entry.version)}` : ''}${entry.modelCount != null ? ` · ${entry.modelCount} models` : ''}`
      : 'not found';
  }
  return `
  <div class="provider-row">
    <label class="provider-check">
      <input type="checkbox" data-kind="${kind}" data-id="${esc(entry.id)}" ${enabled ? 'checked' : ''} ${locked ? 'disabled' : ''} />
      <span>${esc(entry.name)}</span>
    </label>
    <span class="note">${status}</span>
    ${locked ? pill('', 'always on') : ''}
  </div>`;
}

function renderDetectResults() {
  const el = document.getElementById('detect-results');
  if (!el) return;
  const data = state.detectResult;
  if (!data) {
    el.innerHTML = '<div class="note">Run detection to list what\'s available on this system.</div>';
    return;
  }
  const harnessRows = data.harnesses.map((h) => providerRowHtml('harness', h)).join('');
  const inferenceRows = data.inference.registryView.map((i) => providerRowHtml('inference', i)).join('');
  const extras = (data.inference.extras || [])
    .map(
      (e) => `
  <div class="provider-row">
    <span style="font-size:13px">${esc(e.name)} <span class="note">${esc(e.url || '')}</span></span>
    <span class="note">unlisted tool — not configurable yet</span>
  </div>`
    )
    .join('');
  el.innerHTML = `
    <div class="note" style="margin:12px 0 4px">Harnesses — usage from local session logs</div>
    ${harnessRows}
    <div class="note" style="margin:12px 0 4px">Inference tools — probed loopback ports</div>
    ${inferenceRows}
    ${extras}`;
  for (const cb of el.querySelectorAll('input[type=checkbox]')) {
    cb.addEventListener('change', saveProviderSelection);
  }
}

async function saveProviderSelection() {
  const providers = { harnesses: [], inference: [] };
  for (const cb of document.querySelectorAll('#detect-results input[type=checkbox]')) {
    const list = cb.dataset.kind === 'harness' ? providers.harnesses : providers.inference;
    if (cb.checked && !list.includes(cb.dataset.id)) list.push(cb.dataset.id);
  }
  try {
    const data = await putSettings({ providers });
    state.settings = data.settings;
    setMsg('msg-detect', 'saved ✓ — Usage tab updated', 'ok');
    refresh();
  } catch (err) {
    setMsg('msg-detect', `failed: ${err.message}`, 'err');
  }
}

// ---------- tabs ----------

function timeframeBarHtml() {
  const opts = TIMEFRAMES.map((t) => `<option value="${t.days}"${state.timeframeDays === t.days ? ' selected' : ''}>${t.label}</option>`).join('');
  return `<div class="tab-toolbar"><label for="tf-select">Timeframe</label><select id="tf-select" class="tf-select">${opts}</select><span class="note">history &amp; breakdowns — limits and quota are live</span></div>`;
}

// Delegated listener: the timeframe selects are rebuilt on every render, so
// per-element wiring would accumulate duplicate listeners on the Performance
// panel's select (which renderAll does not rebuild).
document.addEventListener('change', (e) => {
  if (e.target && e.target.classList && e.target.classList.contains('tf-select')) {
    state.timeframeDays = Number(e.target.value);
    localStorage.setItem('aum.timeframeDays', String(state.timeframeDays));
    renderAll();
    if (state.performance) renderPerformance();
  }
});

function renderUsageToolbar() {
  const el = document.getElementById('usage-toolbar');
  if (el) {
    el.innerHTML = timeframeBarHtml();
  }
}

function switchTab(name) {
  if (!['usage', 'performance', 'settings'].includes(name)) name = 'usage';
  state.activeTab = name;
  localStorage.setItem('aum.tab', name);
  if (location.hash !== `#${name}`) history.replaceState(null, '', `#${name}`);
  for (const btn of document.querySelectorAll('.tabs .tab')) {
    btn.classList.toggle('active', btn.dataset.tab === name);
  }
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.classList.toggle('active', panel.id === `tab-${name}`);
  }
  if (name === 'performance') refreshPerformance();
  if (name === 'settings') {
    if (state.settings) renderSettings();
    else loadSettings();
  }
}

function initTabs() {
  for (const btn of document.querySelectorAll('.tabs .tab')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }
  window.addEventListener('hashchange', () => switchTab(location.hash.slice(1)));
  switchTab(location.hash.slice(1) || state.activeTab);
}

// ---------- rendering & refresh ----------

function renderAll() {
  const snap = state.snapshot;
  if (!snap) return;
  renderUsageToolbar();
  renderClaude(document.getElementById('claude-section'), snap);
  renderAntigravity(document.getElementById('antigravity-section'), snap);
  renderSplash(document.getElementById('splash-section'), snap);
  renderExtraProviders(snap);
  updateGlobalStatus(snap);
  if (state.activeTab === 'settings' && state.settings) renderSettings();
}

// ---------- extra providers (detected harnesses & inference servers) ----------

function fmtResident(expiresAt) {
  if (!expiresAt) return '';
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(ms) || ms <= 0) return '';
  const min = Math.floor(ms / 60000);
  const label = min >= 60 ? `${Math.floor(min / 60)}h ${min % 60}m` : `${min}m`;
  return ` · unloads in ${label}`;
}

function chipList(items, titleFn, max = 16) {
  if (!items.length) return '';
  const chips = items
    .slice(0, max)
    .map((m) => `<span class="badge" title="${esc(titleFn(m))}">${esc(shortModel(typeof m === 'string' ? m : m.name))}</span>`)
    .join('');
  return `<div class="chip-list">${chips}${items.length > max ? `<span class="note">+${items.length - max} more</span>` : ''}</div>`;
}

function inferenceServerSection(srv) {
  const name = srv.name || srv.id || 'Inference server';
  if (!srv.ok) {
    return `
    <section class="provider">
      <div class="provider-header"><h2>${esc(name)} ${pill('red', 'offline')} ${pill('', 'inference')}</h2></div>
      <div class="card"><h3>Server</h3>${errBox(esc(srv.error))}</div>
    </section>`;
  }
  const d = srv.data || {};
  let inner = '';
  if (d.kind === 'ollama') {
    const installed = d.models || [];
    const loaded = d.loaded || [];
    inner = `
      <div class="kv-grid">
        <div class="kv"><div class="k">URL</div><div class="v" style="font-size:13px">${esc(d.url || srv.id)}</div></div>
        <div class="kv"><div class="k">Version</div><div class="v">${esc(d.version || '—')}</div></div>
        <div class="kv"><div class="k">Models installed</div><div class="v">${fmtInt(installed.length)}</div></div>
        <div class="kv"><div class="k">Models loaded</div><div class="v">${fmtInt(loaded.length)}</div></div>
      </div>
      ${loaded.length ? `<div class="note" style="margin-top:10px">Loaded now</div><ul class="model-list">${loaded
        .map(
          (m) =>
            `<li><span class="m">${esc(m.name)}</span><span class="n">${m.vramMB != null ? fmtInt(m.vramMB) + ' MB VRAM' : fmtInt(m.sizeMB) + ' MB'}${esc(fmtResident(m.expiresAt))}</span></li>`
        )
        .join('')}</ul>` : ''}
      ${installed.length ? `<div class="note" style="margin-top:10px">Installed models</div>${chipList(installed, (m) => `${m.name}${m.quantization ? ' · ' + m.quantization : ''}${m.parameterSize ? ' · ' + m.parameterSize : ''}${m.sizeMB != null ? ' · ' + fmtInt(m.sizeMB) + ' MB' : ''}`)}` : ''}`;
  } else {
    const models = d.models || [];
    inner = `
      <div class="kv-grid">
        <div class="kv"><div class="k">URL</div><div class="v" style="font-size:13px">${esc(d.url || '')}</div></div>
        <div class="kv"><div class="k">Engine</div><div class="v" style="font-size:13px">${esc(d.kind === 'llamacpp' ? 'llama.cpp' : 'OpenAI-compatible')}${d.modelPath ? ` · ${esc(shortModel(d.modelPath))}` : ''}</div></div>
        <div class="kv"><div class="k">Models served</div><div class="v">${fmtInt(models.length)}</div></div>
      </div>
      ${models.length ? `<div class="note" style="margin-top:10px">Served models</div>${chipList(models, (m) => m)}` : ''}`;
  }
  return `
  <section class="provider">
    <div class="provider-header"><h2>${esc(name)} ${pill('green', 'online')} ${pill('', 'inference')}</h2></div>
    <div class="card"><h3>Server</h3>${inner}<div class="note">Updated ${esc(timeAgo(srv.cachedAt))}</div></div>
  </section>`;
}

function renderExtraProviders(snap) {
  const el = document.getElementById('extra-providers');
  if (!el) return;
  let html = '';

  for (const [id, block] of Object.entries(snap.harnesses || {})) {
    const name = block.name || id;
    if (!block.ok) {
      html += `
      <section class="provider">
        <div class="provider-header"><h2>${esc(name)} ${pill('yellow', 'unavailable')} ${pill('', 'harness')}</h2></div>
        <div class="card"><h3>Usage</h3>${errBox(esc(block.error))}</div>
      </section>`;
      continue;
    }
    const rows = modelsFromDailyModels(block.data.dailyModels, timeframeCutoffDate(state.timeframeDays));
    html += `
    <section class="provider">
      <div class="provider-header">
        <h2>${esc(name)} ${pill('green', 'usage found')} ${pill('', 'harness')}</h2>
      </div>
      ${usageCard('Usage — local session logs', block, `No ${name} session logs found.`)}
      ${modelsCard('Models used', rows, {
        showCost: true,
        subtitle: rows.length ? `${fmtCompact(rows.reduce((s, m) => s + m.totalTokens, 0))} tokens in ${tfLabel(state.timeframeDays)}` : '',
      })}
    </section>`;
  }

  for (const srv of snap.inferenceServers || []) {
    html += inferenceServerSection(srv);
  }

  el.innerHTML = html;
}

function updateGlobalStatus(snap) {
  const dot = document.getElementById('status-dot');
  const text = document.getElementById('status-text');
  const oks = [snap.claude?.limits?.ok, snap.antigravity?.quota?.ok, snap.splash?.ok].filter(Boolean).length;
  dot.className = 'dot ' + (oks === 3 ? 'ok' : oks > 0 ? 'warn' : 'err');
  const authIssue = snap.claude?.limits?.code === 'AUTH';
  text.textContent = `updated ${new Date(snap.generatedAt).toLocaleTimeString()} · ${oks}/3 sources live${authIssue ? ' · Claude login needs refresh' : ''}`;
}

function updateAutoLabel() {
  document.getElementById('auto-label').textContent = state.intervalMs > 0 ? `auto: ${state.intervalMs / 1000}s` : 'auto: off';
}

function tickCountdowns() {
  for (const el of document.querySelectorAll('.countdown[data-ts]')) {
    const ts = el.getAttribute('data-ts');
    if (ts) el.textContent = countdownText(ts);
  }
}

async function refresh() {
  if (state.refreshing) return;
  state.refreshing = true;
  const dot = document.getElementById('status-dot');
  dot.classList.add('spinning');
  try {
    const res = await fetch('/api/snapshot', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.snapshot = await res.json();
    renderAll();
    if (state.activeTab === 'performance') refreshPerformance();
  } catch (err) {
    const text = document.getElementById('status-text');
    dot.className = 'dot err';
    text.textContent = `fetch failed: ${err.message}`;
  } finally {
    dot.classList.remove('spinning');
    state.refreshing = false;
  }
}

function scheduleRefresh() {
  if (state.timer) clearInterval(state.timer);
  if (state.intervalMs > 0) {
    state.timer = setInterval(refresh, state.intervalMs);
  }
}

document.getElementById('refresh-btn').addEventListener('click', refresh);
setInterval(tickCountdowns, 1000);

updateAutoLabel();
initTabs();
refresh();
loadSettings();
scheduleRefresh(); // arm the auto-refresh timer (boot must not rely on Settings being visited)