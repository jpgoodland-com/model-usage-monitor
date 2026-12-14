// Minimal TTL cache with in-flight request deduping and stale-on-error fallback.
const store = new Map(); // key -> { value, cachedAt, expiresAt, inflight }

/**
 * cached(key, ttlMs, fn) -> { data, cachedAt, stale? }
 * - Returns cached value while fresh.
 * - Dedupes concurrent refreshes for the same key.
 * - On refresh failure, returns the last good value flagged `stale: true`
 *   (with `error`) instead of throwing, if one exists.
 */
export async function cached(key, ttlMs, fn) {
  const now = Date.now();
  let entry = store.get(key);

  if (entry && !entry.inflight && entry.expiresAt > now) {
    return { data: entry.value, cachedAt: entry.cachedAt };
  }

  if (entry && entry.inflight) {
    try {
      const value = await entry.inflight;
      const cur = store.get(key);
      return { data: value, cachedAt: cur?.cachedAt ?? now };
    } catch (err) {
      if (entry && entry.value !== undefined) {
        return { data: entry.value, cachedAt: entry.cachedAt, stale: true, error: message(err) };
      }
      throw err;
    }
  }

  const inflight = fn().then(
    (value) => {
      store.set(key, { value, cachedAt: Date.now(), expiresAt: Date.now() + ttlMs, inflight: null });
      return value;
    },
    (err) => {
      const cur = store.get(key);
      if (cur) cur.inflight = null;
      throw err;
    }
  );
  store.set(key, { ...(entry || {}), inflight });

  const value = await inflight;
  const cur = store.get(key);
  return { data: value, cachedAt: cur?.cachedAt ?? Date.now() };
}

function message(err) {
  return err && err.message ? String(err.message) : String(err);
}