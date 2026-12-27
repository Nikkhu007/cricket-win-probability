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

export async function fetchRecord(timeoutMs = 6000) {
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
}

// Squad list for a match. The free feed has squads, not the playing XI.
export async function fetchSquad(id, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${LIVE_URL.replace(/\/live$/, "")}/squad?id=${encodeURIComponent(id)}`, {
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false };
    return { ok: true, ...(await res.json()) };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// Cricbuzz page for this match, so the card can link to a real scorecard with
// the striker, non-striker and bowler the free feed does not carry.
export async function fetchScorecard(matchId, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(
      `${LIVE_URL.replace(/\/live$/, "")}/scorecard?id=${encodeURIComponent(matchId)}`,
      { signal: ctrl.signal }
    );
    if (!res.ok) return { ok: false };
    return { ok: true, ...(await res.json()) };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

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
