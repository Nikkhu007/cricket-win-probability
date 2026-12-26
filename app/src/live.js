// Live match state from the Cloudflare Worker (worker/index.js).
// The Worker holds the cricket API key; the browser never sees it.
const LIVE_URL = import.meta.env.VITE_LIVE_URL || "https://cricket-live.njborse007.workers.dev/live";

// Write the call the app is showing, so the record can be checked later.
export async function postCall(call) {
  try {
    await fetch(`${LIVE_URL.replace(/\/live$/, "")}/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(call),
    });
  } catch {
    /* the record is best effort; never break the page over it */
  }
}

const inFlight = new Map();

function dedupe(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = fn().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

export function fetchRecord(timeoutMs = 6000) {
  return dedupe("record", async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${LIVE_URL.replace(/\/live$/, "")}/record`, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      return { ok: true, ...(await res.json()) };
    } catch (err) {
      return { ok: false, reason: String(err) };
    } finally {
      clearTimeout(timer);
    }
  });
}

export function fetchLive(timeoutMs = 4000) {
  return dedupe("live", async () => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(LIVE_URL, { signal: ctrl.signal });
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
      const data = await res.json();
      if (!data || typeof data.live !== "boolean") return { ok: false, reason: "bad payload" };
      return { ok: true, ...data };
    } catch (err) {
      return { ok: false, reason: String(err) };
    } finally {
      clearTimeout(timer);
    }
  });
}
