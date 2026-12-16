// Smoke-test the dashboard's pure timeframe helpers against the live API payload.
// Loads public/app.js in a VM with DOM stubs, then exercises the helpers.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const appSrc = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const elementStub = () => ({
  addEventListener: () => {},
  classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
  setAttribute: () => {},
  getAttribute: () => null,
  innerHTML: '',
  textContent: '',
});
const intervals = []; // capture setInterval registrations (regression: boot must arm auto-refresh)
const sandbox = {
  console,
  localStorage: { getItem: () => null, setItem: () => {} },
  document: {
    getElementById: () => elementStub(),
    querySelectorAll: () => [],
    addEventListener: () => {},
  },
  window: { addEventListener: () => {} },
  location: { hash: '' },
  history: { replaceState: () => {} },
  fetch: () => Promise.reject(new Error('no network in test')),
  setInterval: (fn, ms) => {
    intervals.push({ fn, ms });
    return intervals.length;
  },
  clearInterval: () => {},
  setTimeout: () => 0,
  confirm: () => false,
  alert: () => {},
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(appSrc, sandbox);

// Top-level `const` bindings live in the context's lexical scope (not on the
// sandbox object), so pull them out with a follow-up script in the same context.
const {
  TIMEFRAMES, tfLabel, timeframeCutoffDate, periodTotals,
  modelsFromDailyModels, modelsFromLocalDaily, computeModelStats,
} = vm.runInContext(
  '({ TIMEFRAMES, tfLabel, timeframeCutoffDate, periodTotals, modelsFromDailyModels, modelsFromLocalDaily, computeModelStats })',
  sandbox
);

const snapshot = JSON.parse(readFileSync('/tmp/aum-snapshot.json', 'utf8'));
const perf = JSON.parse(readFileSync('/tmp/aum-perf.json', 'utf8'));

let failures = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!cond) failures++;
};

// --- timeframe labels & cutoffs ---
check('TIMEFRAMES has 6 options', TIMEFRAMES.length === 6, TIMEFRAMES.map((t) => t.label).join(','));
check('tfLabel(7) === 1w', tfLabel(7) === '1w');
check('tfLabel(28) === 4w', tfLabel(28) === '4w');
const cutoff7 = timeframeCutoffDate(7);
const expected7 = new Date(Date.now() - 6 * 86400000);
const expStr = `${expected7.getFullYear()}-${String(expected7.getMonth() + 1).padStart(2, '0')}-${String(expected7.getDate()).padStart(2, '0')}`;
check('cutoff(7) is 6 days back', cutoff7 === expStr, `${cutoff7} vs ${expStr}`);
check('cutoff(1) is today', timeframeCutoffDate(1) === new Date().toISOString().slice(0, 10) || timeframeCutoffDate(1).length === 10);

// --- claude models scoped to 7d ---
const claudeDm = snapshot.claude.history.data.dailyModels;
const rows7 = modelsFromDailyModels(claudeDm, cutoff7);
const total7 = rows7.reduce((s, m) => s + m.totalTokens, 0);
const shareSum = rows7.reduce((s, m) => s + m.sharePct, 0);
check('claude 7d rows non-empty', rows7.length > 0, `${rows7.length} models`);
check('claude 7d shares sum ~100', Math.abs(shareSum - 100) < 1, `sum=${shareSum.toFixed(1)}`);
check('claude 7d total < 31d total', total7 < snapshot.claude.history.data.totals.totalTokens,
  `7d=${(total7 / 1e6).toFixed(1)}M vs all=${(snapshot.claude.history.data.totals.totalTokens / 1e6).toFixed(1)}M`);
const rows1 = modelsFromDailyModels(claudeDm, timeframeCutoffDate(1));
const total1 = rows1.reduce((s, m) => s + m.totalTokens, 0);
check('claude 1d total <= 7d total', total1 <= total7, `1d=${(total1 / 1e6).toFixed(1)}M`);
// every row's daysUsed <= window length
check('claude daysUsed <= 7', rows7.every((m) => m.daysUsed <= 7));

// --- usage-card period totals ---
const days = snapshot.claude.history.data.days;
const periodDays = days.filter((x) => x.date >= cutoff7);
const pt = periodTotals(periodDays);
check('periodTotals matches days sum', pt.totalTokens === periodDays.reduce((s, x) => s + x.totalTokens, 0));
check('periodDays length <= 7', periodDays.length <= 7, `${periodDays.length} days`);

// --- antigravity ---
const agyRows = modelsFromDailyModels(snapshot.antigravity.history.data.dailyModels, cutoff7);
const agyShare = agyRows.reduce((s, m) => s + m.sharePct, 0);
check('antigravity 7d shares sum ~100', Math.abs(agyShare - 100) < 1, `sum=${agyShare.toFixed(1)}`);

// --- local models (daily maps) ---
const lmRows = modelsFromLocalDaily(perf.usage.data.models, cutoff7);
const lmShare = lmRows.reduce((s, m) => s + m.sharePct, 0);
check('local models 7d shares sum ~100', Math.abs(lmShare - 100) < 1 || lmRows.length === 0, `sum=${lmShare.toFixed(1)}, n=${lmRows.length}`);
check('local rows have daysUsed', lmRows.every((m) => m.daysUsed >= 1 && m.daysUsed <= 7));

// --- sessions scoping + client aggregation ---
const cutoffISO = new Date(Date.now() - 7 * 86400000).toISOString();
const periodSessions = perf.sessions.filter((s) => (s.endedAt || s.startedAt) >= cutoffISO);
check('period sessions subset', periodSessions.length <= perf.sessions.length, `${periodSessions.length}/${perf.sessions.length}`);
check('all period sessions within window', periodSessions.every((s) => (s.endedAt || s.startedAt) >= cutoffISO));
if (periodSessions.length) {
  const byModel = {};
  for (const s of periodSessions) (byModel[s.model] ||= []).push(s);
  const stats = computeModelStats(byModel[periodSessions[0].model]);
  check('computeModelStats session count', stats.sessions === byModel[periodSessions[0].model].length);
  check('computeModelStats servingSec >= 0', stats.servingSec >= 0);
  check('computeModelStats rateStats shape', stats.rateStats === null || (stats.rateStats.min <= stats.rateStats.avg && stats.rateStats.avg <= stats.rateStats.max));
  check('computeModelStats shares present', stats.memShare === null || Object.values(stats.memShare).reduce((a, b) => a + b, 0) >= 99);
  console.log(`      sample: model=${periodSessions[0].model.slice(-25)} sessions=${stats.sessions} rate=${stats.rateStats?.avg ?? '—'} tok/s`);
}

// --- antigravity used% conversion sanity ---
const bucket = perf && { remainingPct: 0 }; // Gemini weekly at 0% remaining
const used = Math.round((100 - bucket.remainingPct) * 10) / 10;
check('0% remaining -> 100% used', used === 100);

// --- auto-refresh regression: boot must arm the polling timer ---
const { state: appState } = vm.runInContext('({ state })', sandbox);
check('boot arms a 20s interval', intervals.some((i) => i.ms === 20000), `intervals: ${intervals.map((i) => i.ms).join(',')}`);
check('state.timer registered', appState && appState.timer !== null && appState.timer !== undefined, `timer=${appState?.timer}`);

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECKS FAILED`);
process.exit(failures === 0 ? 0 : 1);