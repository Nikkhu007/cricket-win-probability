// Live match state from the Cloudflare Worker (worker/index.js).
// The Worker holds the cricket API key; the browser never sees it.
const LIVE_URL = import.meta.env.VITE_LIVE_URL || "https://green-glade-cf48.njborse007.workers.dev/live";

export async function fetchLive(timeoutMs = 4000) {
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
}
