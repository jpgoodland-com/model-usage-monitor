#!/usr/bin/env node
// Model Usage Monitor — local server for the live usage/limits dashboard.
// Binds to 127.0.0.1 only; no data leaves the machine beyond the provider APIs
// the collectors query (Anthropic usage endpoint, local `agy` CLI, local Splash).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { collectClaude } from './lib/collectors/claude.js';
import { collectAntigravity } from './lib/collectors/antigravity.js';
import { collectSplash } from './lib/collectors/splash.js';
import { collectLocalModelUsage } from './lib/collectors/localmodels.js';
import { collectPerformance } from './lib/collectors/performance.js';
import { collectHarnessHistory, detectHarnesses, detectInference, collectInferenceServer } from './lib/collectors/providers.js';
import { CORE_HARNESSES, CORE_INFERENCE, inferenceById, harnessById, isValidProviderSelection, DEFAULT_PROVIDERS } from './lib/registry.js';
import * as store from './lib/store.js';
import { startSampler, stopSampler, setSamplerInterval, resetCurrent } from './lib/sampler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.PORT || 4310);
const HOST = process.env.HOST || '127.0.0.1';
const OPEN_BROWSER = !process.argv.includes('--no-open') && process.platform === 'darwin';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

async function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  // prevent path traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const buf = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
}

async function readJsonBody(req, limitBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function buildSnapshot() {
  const settings = await store.loadSettings();
  const providers = settings.providers || DEFAULT_PROVIDERS;

  const [claude, antigravity, splash, localModels, harnesses, inferenceServers] = await Promise.all([
    collectClaude(),
    collectAntigravity(),
    collectSplash(settings.splashUrl),
    collectLocalModelUsage(),
    // Extra (non-core) harnesses the user enabled.
    Promise.all(
      providers.harnesses
        .filter((id) => !CORE_HARNESSES.includes(id))
        .map(async (id) => [id, { name: harnessById(id)?.name || id, ...(await collectHarnessHistory(id)) }])
    ).then((pairs) => Object.fromEntries(pairs)),
    // Extra (non-core) inference servers the user enabled.
    Promise.all(
      providers.inference
        .filter((id) => !CORE_INFERENCE.includes(id))
        .map(async (id) => {
          const entry = inferenceById(id);
          return entry ? await collectInferenceServer(entry) : { ok: false, id, error: 'unknown provider' };
        })
    ),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    claude,
    antigravity,
    splash,
    localModels,
    harnesses,
    inferenceServers,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/api/snapshot') {
      const snapshot = await buildSnapshot();
      await sendJson(res, 200, snapshot);
      return;
    }
    if (url.pathname === '/health') {
      await sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/performance') {
      const perf = await collectPerformance();
      await sendJson(res, 200, perf);
      return;
    }
    if (url.pathname === '/api/performance/clear' && req.method === 'POST') {
      await store.clearSessions();
      resetCurrent();
      await sendJson(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/api/detect' && req.method === 'POST') {
      const settings = await store.loadSettings();
      const [harnesses, inference] = await Promise.all([detectHarnesses(), detectInference(settings.splashUrl)]);
      await sendJson(res, 200, { ok: true, harnesses, inference });
      return;
    }
    if (url.pathname === '/api/settings') {
      if (req.method === 'GET') {
        const settings = await store.loadSettings();
        await sendJson(res, 200, { ok: true, settings, defaults: store.DEFAULT_SETTINGS });
        return;
      }
      if (req.method === 'PUT') {
        let next;
        const patch = {};
        try {
          const body = await readJsonBody(req);
          if (body.sampleIntervalSec != null) {
            const n = Number(body.sampleIntervalSec);
            if (!Number.isFinite(n) || n < 5 || n > 600) throw new Error('sampleIntervalSec must be 5–600');
            patch.sampleIntervalSec = Math.round(n);
          }
          if (body.retentionDays != null) {
            const n = Number(body.retentionDays);
            if (!Number.isFinite(n) || n < 1 || n > 3650) throw new Error('retentionDays must be 1–3650');
            patch.retentionDays = Math.round(n);
          }
          if (body.splashUrl != null) {
            let u;
            try {
              u = new URL(String(body.splashUrl).trim());
            } catch {
              throw new Error('splashUrl is not a valid URL');
            }
            if (!['http:', 'https:'].includes(u.protocol)) throw new Error('splashUrl must be http(s)');
            patch.splashUrl = u.toString().replace(/\/$/, '');
          }
          if (body.providers != null) {
            if (!isValidProviderSelection(body.providers)) throw new Error('providers must be { harnesses: [...], inference: [...] } with known ids');
            // Core providers are always enabled; merge them in so they can't be dropped.
            patch.providers = {
              harnesses: [...new Set([...(body.providers.harnesses || []), ...CORE_HARNESSES])],
              inference: [...new Set([...(body.providers.inference || []), ...CORE_INFERENCE])],
            };
          }
          next = await store.saveSettings(patch);
        } catch (err) {
          await sendJson(res, 400, { ok: false, error: err?.message ? String(err.message) : 'invalid settings' });
          return;
        }
        if (patch.sampleIntervalSec != null) setSamplerInterval(next.sampleIntervalSec);
        if (patch.retentionDays != null) await store.pruneSessions(next.retentionDays);
        // Connectivity test against the (possibly new) Splash URL.
        let splashTest = { ok: true };
        try {
          const r = await fetch(`${next.splashUrl}/status`, { signal: AbortSignal.timeout(4000) });
          splashTest = r.ok ? { ok: true } : { ok: false, error: `HTTP ${r.status}` };
        } catch (err) {
          splashTest = { ok: false, error: err?.message ? String(err.message) : String(err) };
        }
        await sendJson(res, 200, { ok: true, settings: next, splashTest });
        return;
      }
    }
    await serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[model-usage-monitor] request error:', err);
    if (!res.headersSent) {
      await sendJson(res, 500, { ok: false, error: 'internal error' });
    }
  }
});

server.listen(PORT, HOST, async () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`[model-usage-monitor] dashboard: ${url}`);
  console.log('[model-usage-monitor] sources: Claude (keychain + oauth usage API + ccusage logs), Antigravity (agy CLI + ccusage logs), Splash (/status)');
  await startSampler();
  console.log('[model-usage-monitor] performance sampler running (data/perf-sessions.jsonl)');
  if (OPEN_BROWSER) {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[model-usage-monitor] ${sig} received, shutting down`);
    stopSampler();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}