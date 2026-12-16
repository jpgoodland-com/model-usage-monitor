// Persistent local store: settings + performance session history (data/ dir, gitignored).
import { readFile, writeFile, rename, mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'perf-sessions.jsonl');
const CURRENT_FILE = path.join(DATA_DIR, 'perf-current.json');

export const DEFAULT_SETTINGS = {
  sampleIntervalSec: 20,
  retentionDays: 90,
  splashUrl: process.env.SPLASH_URL || 'http://127.0.0.1:8000',
  providers: { harnesses: ['claude', 'antigravity'], inference: ['splash'] },
};

let settingsCache = null;

export async function loadSettings() {
  if (settingsCache) return { ...DEFAULT_SETTINGS, ...settingsCache };
  try {
    settingsCache = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'));
  } catch {
    settingsCache = {};
  }
  return { ...DEFAULT_SETTINGS, ...settingsCache };
}

export async function saveSettings(patch) {
  const cur = await loadSettings();
  const next = { ...DEFAULT_SETTINGS, ...cur, ...patch };
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2) + '\n');
  settingsCache = next;
  return next;
}

// ---- performance sessions ----

export async function loadSessions() {
  try {
    const raw = await readFile(SESSIONS_FILE, 'utf8');
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export async function appendSession(session) {
  await mkdir(DATA_DIR, { recursive: true });
  await appendFile(SESSIONS_FILE, JSON.stringify(session) + '\n');
}

export async function pruneSessions(retentionDays) {
  const cutoff = Date.now() - retentionDays * 86_400_000;
  const sessions = await loadSessions();
  const keep = sessions.filter((s) => new Date(s.endedAt || s.startedAt).getTime() >= cutoff);
  if (keep.length !== sessions.length) {
    await writeFile(SESSIONS_FILE, keep.map((s) => JSON.stringify(s)).join('\n') + (keep.length ? '\n' : ''));
  }
  return keep;
}

export async function saveCurrent(current) {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${CURRENT_FILE}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(current));
  await rename(tmp, CURRENT_FILE);
}

export async function loadCurrent() {
  try {
    const c = JSON.parse(await readFile(CURRENT_FILE, 'utf8'));
    // Validate the internal shape; discard anything malformed (e.g. legacy files).
    if (!c || typeof c !== 'object' || !c.model || !c.first || !c.last || typeof c.startedAt !== 'number') {
      return null;
    }
    c.mem = c.mem && typeof c.mem === 'object' ? c.mem : {};
    c.thermal = c.thermal && typeof c.thermal === 'object' ? c.thermal : {};
    c.samples = Number.isFinite(c.samples) ? c.samples : 1;
    c.lastTs = Number.isFinite(c.lastTs) ? c.lastTs : c.startedAt;
    return c;
  } catch {
    return null;
  }
}

export async function clearSessions() {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SESSIONS_FILE, '');
  await saveCurrent(null);
}