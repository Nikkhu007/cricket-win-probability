// Cloudflare Worker: live India match state for the cricket win-probability app.
//
// The CricAPI/cricketdata key lives only in the Worker secret CRICKET_API_KEY.
// It is never in the repo and never reaches the browser.
//
// Free tier is 100 calls/day, so every response is cached in KV:
//   - a live state is reused for TTL_LIVE seconds
//   - "no live India match" is reused for TTL_IDLE seconds
//   - upstream calls stop at SAFE_LIMIT and the last cached answer is served
//     with quotaExhausted: true, so the app keeps working (fail soft).

const UPSTREAM = "https://api.cricapi.com/v1/currentMatches";
const SQUAD_API = "https://api.cricapi.com/v1/match_squad";
// Adaptive cache: cheap in the middle overs, quick at the death.
const TTL_FIRST_INNINGS = 600;
const TTL_MIDDLE = 180;      // chase, more than 30 balls left
const TTL_DEATH = 60;        // chase, last five overs
const TTL_IDLE = 1800;       // no live India match
const SAFE_LIMIT = 90;
// The last live India match state is kept so a cold open after the match can
// still show the result instead of nothing. Cache only: no extra API calls.
const LAST_KEY = "live:last";
const LAST_WINDOW_MS = 12 * 60 * 60 * 1000;
const ALLOWED_ORIGINS = [
  "https://cricket-win-probability-dyk.pages.dev",
  "http://localhost:5173",
  "http://localhost:4173",
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "Cache-Control": "public, max-age=60",
  };
}

function cacheTtl(data) {
  if (!data || !data.live || !data.match) return TTL_IDLE;
  const m = data.match;
  if (m.phase === "first_innings") return TTL_FIRST_INNINGS;
  if (typeof m.ballsRemaining === "number" && m.ballsRemaining <= 30) return TTL_DEATH;
  return TTL_MIDDLE;
}

const json = (body, cors, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors },
  });

async function readCache(env, key) {
  try {
    const raw = await env.CRICKET_CACHE.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function writeCache(env, key, value) {
  try {
    await env.CRICKET_CACHE.put(key, JSON.stringify(value), { expirationTtl: 3600 });
  } catch {
    /* cache is best effort */
  }
}

async function writeLast(env, body) {
  try {
    await env.CRICKET_CACHE.put(LAST_KEY, JSON.stringify({ at: Date.now(), data: body }), {
      expirationTtl: 60 * 60 * 13,
    });
  } catch {
    /* best effort */
  }
}

// The stored ended state, or null when there is none, it is older than the
// window, or the KV read failed. A null here keeps the old behaviour exactly.
async function readLast(env) {
  try {
    const raw = await env.CRICKET_CACHE.get(LAST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.data || !parsed.data.match) return null;
    if (Date.now() - Number(parsed.at || 0) > LAST_WINDOW_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Idle response: today's body, plus the last match state marked ended when one
// is still inside the window.
async function withLastMatch(env, body) {
  const last = await readLast(env);
  if (!last) return body;
  return {
    ...body,
    live: false,
    match: last.data.match,
    ended: true,
    endedAt: new Date(Number(last.at) || Date.now()).toISOString(),
  };
}

async function quota(env) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `hits:${day}`;
  const raw = await env.CRICKET_CACHE.get(key);
  return { key, hits: raw ? Number(raw) || 0 : 0 };
}

async function addHits(env, key, hits, delta) {
  try {
    await env.CRICKET_CACHE.put(key, String(hits + delta), { expirationTtl: 172800 });
  } catch {
    /* ignore */
  }
}

async function bumpQuota(env, key, hits) {
  try {
    await env.CRICKET_CACHE.put(key, String(hits + 1), { expirationTtl: 172800 });
  } catch {
    /* ignore */
  }
}

// --- upstream resilience: timeout + retry with backoff + circuit breaker ----
const UPSTREAM_TIMEOUT_MS = 5000;
const UPSTREAM_RETRIES = 2;
const CB_KEY = "cb:upstream";
const CB_THRESHOLD = 3;
const CB_OPEN_MS = 60 * 1000;

async function fetchUpstreamJson(env, url) {
  const cb = (await readCache(env, CB_KEY)) || { failures: 0, openUntil: 0 };
  if (cb.openUntil && Date.now() < cb.openUntil) {
    throw new Error("circuit_open");
  }
  let lastErr;
  for (let attempt = 0; attempt <= UPSTREAM_RETRIES; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { accept: "application/json" },
        cf: { cacheTtl: 0 },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (cb.failures > 0 || cb.openUntil) {
        await writeCache(env, CB_KEY, { failures: 0, openUntil: 0 });
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (attempt < UPSTREAM_RETRIES) {
        const delayMs = 200 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const failures = (cb.failures || 0) + 1;
  await writeCache(env, CB_KEY, {
    failures,
    openUntil: failures >= CB_THRESHOLD ? Date.now() + CB_OPEN_MS : 0,
  });
  throw lastErr;
}

function oversToBalls(o) {
  const whole = Math.floor(o || 0);
  return whole * 6 + Math.round(((o || 0) - whole) * 10);
}

const OFFSET_KEY = "india:offset";
const PAGE_SIZE = 25;
const MAX_PAGES = 6;

function isIndiaMatch(m) {
  return (m.teams || []).some((t) => /^india$/i.test(String(t).trim()));
}

// currentMatches pages at 25 rows and a busy day has 70+ matches, so the India
// match is often not on the first page. Try the offset that worked last time
// first (so a live poll normally costs one call), then the rest in order.
async function pollIndia(env, startHits) {
  const raw = await env.CRICKET_CACHE.get(OFFSET_KEY).catch(() => null);
  const hint = raw !== null && raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null;
  const order = [];
  if (hint !== null) order.push(hint);
  for (let o = 0; o < PAGE_SIZE * MAX_PAGES; o += PAGE_SIZE) if (!order.includes(o)) order.push(o);

  const rows = [];
  let first = null;
  let hits = 0;
  let last = null;
  for (const offset of order) {
    if (startHits + hits >= SAFE_LIMIT) break;
    let payload;
    try {
      payload = await fetchUpstreamJson(env, `${UPSTREAM}?apikey=${env.CRICKET_API_KEY}&offset=${offset}`);
    } catch (err) {
      if (hits === 0) throw err; // first page failing keeps today's behaviour
      break;
    }
    hits += 1;
    last = payload;
    if (!first) first = payload;
    if (payload.status !== "success") break;
    const page = payload.data || [];
    rows.push(...page);
    const found = pickIndiaMatch(page);
    if (found) {
      try {
        await env.CRICKET_CACHE.put(OFFSET_KEY, String(offset), { expirationTtl: 3600 });
      } catch {
        /* best effort */
      }
      return { payload, found, rows, hits };
    }
    const total = payload.info && payload.info.totalRows;
    if (page.length < PAGE_SIZE) break;
    if (typeof total === "number" && offset + PAGE_SIZE >= total) break;
  }
  return { payload: first || last, found: null, rows, hits };
}

function pickIndiaMatch(matches) {
  return matches.find((m) => {
    const teams = m.teams || [];
    const hasIndia = teams.some((t) => /^india$/i.test(String(t).trim()));
    return hasIndia && m.matchStarted && !m.matchEnded;
  });
}

// The feed names the innings team in lower case ("india Inning 1") and often
// has no tossWinner field, only a status like "India opt to bat".
function teamLabel(raw, teams) {
  const cleaned = String(raw || "")
    .replace(/\s*Inning.*$/i, "")
    .replace(/,.*$/, "")
    .trim();
  const hit = (teams || []).find((t) => String(t).trim().toLowerCase() === cleaned.toLowerCase());
  return hit ? String(hit).trim() : cleaned;
}

function tossFrom(m) {
  if (m.tossWinner) return { winner: m.tossWinner, choice: m.tossChoice || "" };
  const hit = String(m.status || "").match(/^\s*(.+?)\s+(?:opt|opted|elect|elected|chose|choose|decided)\s+to\s+(bat|bowl|field)/i);
  return hit ? { winner: hit[1].trim(), choice: hit[2].toLowerCase() } : null;
}

function toState(m) {
  const type = String(m.matchType || "").toLowerCase();
  const format = type === "t20" ? "T20" : type === "odi" ? "ODI" : null;
  if (!format) return null;
  const innings = (m.score || []).filter((s) => s && typeof s.r === "number");
  if (!innings.length) return null;
  const totalBalls = format === "T20" ? 120 : 300;
  const first = innings[0];
  const second = innings[1];
  const batting = teamLabel((second || first).inning, m.teams);
  const base = {
    id: m.id,
    name: m.name,
    format,
    status: m.status,
    venue: m.venue,
    date: m.dateTimeGMT,
    teams: m.teams,
    battingTeam: batting,
    toss: tossFrom(m),
    innings: innings.map((s) => ({
      team: teamLabel(s.inning, m.teams),
      r: s.r,
      w: s.w,
      o: s.o,
    })),
  };
  if (!second) {
    return { ...base, phase: "first_innings", score: first.r, wickets: first.w, overs: first.o };
  }
  const target = first.r + 1;
  const ballsBowled = oversToBalls(second.o);
  return {
    ...base,
    phase: "chase",
    target,
    score: second.r,
    wickets: second.w,
    overs: second.o,
    ballsRemaining: Math.max(totalBalls - ballsBowled, 0),
    runsRequired: Math.max(target - second.r, 0),
    firstInnings: { score: first.r, wickets: first.w, overs: first.o },
  };
}

// --- track record -----------------------------------------------------------
// Each live call the app shows is written here, then resolved against the
// result. Resolution happens three ways so a call is never left dangling: on
// the next /live poll that sees the match ended, on any /record read, and on a
// two-hourly cron that only spends an API call when something is pending.

const PENDING_KEY = "record:pending";

async function readPending(env) {
  const raw = await readCache(env, PENDING_KEY);
  return Array.isArray(raw) ? raw : [];
}

async function writePending(env, ids) {
  try {
    await env.CRICKET_CACHE.put(PENDING_KEY, JSON.stringify(ids.slice(-200)));
  } catch {
    /* best effort */
  }
}

async function saveCall(env, call) {
  const key = `call:${call.matchId}`;
  const existing = await readCache(env, key);
  const now = Date.now();
  const entry = existing || {
    matchId: call.matchId,
    name: call.name,
    format: call.format,
    firstTeam: call.team,
    firstProb: call.prob,
    firstTs: now,
    samples: 0,
    status: "pending",
  };
  entry.lastTeam = call.team;
  entry.lastProb = call.prob;
  entry.lastPhase = call.phase;
  entry.lastScore = call.score;
  entry.lastWickets = call.wickets;
  entry.lastOvers = call.overs;
  entry.lastTs = now;
  entry.samples = (entry.samples || 0) + 1;
  try {
    await env.CRICKET_CACHE.put(key, JSON.stringify(entry), { expirationTtl: 60 * 60 * 24 * 30 });
  } catch {
    return null;
  }
  if (entry.status === "pending") {
    const pending = await readPending(env);
    if (!pending.includes(call.matchId)) {
      pending.push(call.matchId);
      await writePending(env, pending);
    }
  }
  return entry;
}

function winnerFrom(m) {
  if (m.matchWinner) return String(m.matchWinner);
  const status = String(m.status || "");
  if (/no result|abandoned|drawn|tied/i.test(status)) return null;
  if (!/\b(won|wins)\b/i.test(status)) return undefined;
  const teams = m.teams || [];
  for (const t of teams) {
    const name = String(t).trim();
    if (!name) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`^${escaped}\\b.*\\b(won|wins)\\b`, "i").test(status)) return t;
  }
  return undefined; // unknown, leave it pending
}

async function resolveOne(env, match, entry) {
  const winner = winnerFrom(match);
  if (winner === undefined) return false;
  entry.status = "resolved";
  entry.winner = winner || "no result";
  entry.resolvedAt = new Date().toISOString();
  if (winner) {
    entry.correct = (entry.lastProb >= 0.5) === (winner === entry.lastTeam);
  } else {
    entry.correct = null; // washed out: nothing to be right about
  }
  try {
    await env.CRICKET_CACHE.put(`call:${entry.matchId}`, JSON.stringify(entry), {
      expirationTtl: 60 * 60 * 24 * 365,
    });
  } catch {
    /* ignore */
  }
  return true;
}

const RESOLVE_COOLDOWN_MS = 10 * 60 * 1000; // 10 min between /record upstream checks
const RESOLVE_TS_KEY = "record:lastResolveAt";

async function resolvePending(env, { force = false } = {}) {
  const pending = await readPending(env);
  if (!pending.length) return { checked: 0, resolved: 0 };
  const now = Date.now();
  if (!force) {
    const last = Number(await env.CRICKET_CACHE.get(RESOLVE_TS_KEY)) || 0;
    if (now - last < RESOLVE_COOLDOWN_MS) {
      return { checked: 0, resolved: 0, skipped: "cooldown" };
    }
  }
  const q = await quota(env);
  if (q.hits >= SAFE_LIMIT) return { checked: 0, resolved: 0, quotaExhausted: true };
  try {
    await env.CRICKET_CACHE.put(RESOLVE_TS_KEY, String(now), { expirationTtl: 3600 });
  } catch {
    /* best effort */
  }
  let payload;
  try {
    payload = await fetchUpstreamJson(env, `${UPSTREAM}?apikey=${env.CRICKET_API_KEY}&offset=0`);
    await bumpQuota(env, q.key, q.hits);
  } catch {
    return { checked: 0, resolved: 0, error: "upstream" };
  }
  if (payload.status !== "success") return { checked: 0, resolved: 0, error: payload.status };
  const byId = new Map((payload.data || []).map((m) => [m.id, m]));
  const still = [];
  let resolved = 0;
  const loaded = await Promise.all(pending.map((id) => readCache(env, `call:${id}`)));
  for (let i = 0; i < pending.length; i += 1) {
    const id = pending[i];
    const entry = loaded[i];
    if (!entry || entry.status !== "pending") continue;
    const match = byId.get(id);
    const age = Date.now() - (entry.lastTs || 0);
    if (match && match.matchEnded) {
      if (await resolveOne(env, match, entry)) {
        await rememberResolved(env, entry);
        resolved += 1;
      } else still.push(id);
    } else if (age > 1000 * 60 * 60 * 24 * 3) {
      entry.status = "expired";
      entry.resolvedAt = new Date().toISOString();
      await env.CRICKET_CACHE.put(`call:${id}`, JSON.stringify(entry), { expirationTtl: 60 * 60 * 24 * 365 });
    } else {
      still.push(id);
    }
  }
  await writePending(env, still);
  return { checked: pending.length, resolved };
}

async function recordList(env) {
  const [pending, history] = await Promise.all([readPending(env), readCache(env, "record:resolved")]);
  const entries = (await Promise.all(pending.map((id) => readCache(env, `call:${id}`)))).filter(Boolean);
  // resolved entries are discovered from the recent live state history
  if (Array.isArray(history)) entries.push(...history);
  const sorted = entries.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  const resolved = sorted.filter((e) => e.status === "resolved");
  const judged = resolved.filter((e) => e.correct === true || e.correct === false);
  return {
    entries: sorted,
    summary: {
      calls: sorted.length,
      pending: sorted.filter((e) => e.status === "pending").length,
      resolved: resolved.length,
      correct: judged.filter((e) => e.correct).length,
      judged: judged.length,
      rate: judged.length ? judged.filter((e) => e.correct).length / judged.length : null,
    },
  };
}

async function rememberResolved(env, entry) {
  const history = (await readCache(env, "record:resolved")) || [];
  const next = history.filter((e) => e.matchId !== entry.matchId);
  next.push(entry);
  try {
    await env.CRICKET_CACHE.put("record:resolved", JSON.stringify(next.slice(-100)));
  } catch {
    /* ignore */
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(resolvePending(env, { force: true }));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get("Origin"));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/health") return json({ ok: true, service: "cricket-live" }, cors);

    // the record endpoints must never be served from an edge cache
    const noStore = { ...cors, "Cache-Control": "no-store" };

    if (url.pathname === "/call" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "bad json" }, cors, 400);
      }
      const matchId = typeof body?.matchId === "string" ? body.matchId.trim() : "";
      const prob = body?.prob;
      if (
        !matchId ||
        matchId.length > 100 ||
        !/^[a-zA-Z0-9_-]+$/.test(matchId) ||
        typeof prob !== "number" ||
        !Number.isFinite(prob) ||
        prob < 0 ||
        prob > 1
      ) {
        return json({ error: "valid matchId and prob in [0, 1] required" }, cors, 400);
      }
      // Only accept calls for the currently cached live match or an already-pending match
      const cached = await readCache(env, "live");
      const liveId = cached?.data?.match?.id;
      const pending = await readPending(env);
      if (matchId !== liveId && !pending.includes(matchId)) {
        return json({ error: "matchId is not currently live" }, noStore, 403);
      }
      const entry = await saveCall(env, { ...body, matchId, prob });
      return json({ saved: !!entry, matchId, samples: entry ? entry.samples : 0 }, noStore);
    }

    if (url.pathname === "/squad") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "id required" }, cors, 400);
      const key = `squad:${id}`;
      const cachedSquad = await readCache(env, key);
      if (cachedSquad) return json({ ...cachedSquad, cached: true }, noStore);
      const q2 = await quota(env);
      if (q2.hits >= SAFE_LIMIT) return json({ squads: [], quotaExhausted: true }, noStore);
      try {
        const payload = await fetchUpstreamJson(
          env,
          `${SQUAD_API}?apikey=${env.CRICKET_API_KEY}&id=${encodeURIComponent(id)}`
        );
        await bumpQuota(env, q2.key, q2.hits);
        const squads = (payload.data || []).map((t) => ({
          team: t.teamName,
          players: (t.players || []).map((p) => p.name).filter(Boolean),
        }));
        const body = { squads, note: "squad list, not the playing XI" };
        if (squads.length) {
          try {
            await env.CRICKET_CACHE.put(key, JSON.stringify(body), { expirationTtl: 60 * 60 * 6 });
          } catch {
            /* cache best effort */
          }
        }
        return json(body, noStore);
      } catch (err) {
        return json({ squads: [], error: String(err) }, noStore);
      }
    }

    if (url.pathname === "/record") {
      const resolution = await resolvePending(env);
      const body = await recordList(env);
      return json({ ...body, resolution }, noStore);
    }

    if (url.pathname !== "/live") return json({ error: "not found" }, cors, 404);

    const now = Date.now();
    const cached = await readCache(env, "live");
    const age = cached ? Math.floor((now - cached.at) / 1000) : null;
    const ttl = cacheTtl(cached && cached.data);
    if (cached && age !== null && age < ttl) {
      return json({ ...cached.data, cached: true, ageSeconds: age }, cors);
    }

    const q = await quota(env);
    if (q.hits >= SAFE_LIMIT) {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json(
        { ...fallback, cached: true, ageSeconds: age, quotaExhausted: true, hitsToday: q.hits,
          note: `daily upstream limit reached (${SAFE_LIMIT} of 100 used); serving cached state` },
        cors
      );
    }

    let payload;
    let found = null;
    let rows = [];
    let upstreamHits = 0;
    try {
      const polled = await pollIndia(env, q.hits);
      payload = polled.payload;
      found = polled.found;
      rows = polled.rows;
      upstreamHits = polled.hits;
    } catch (err) {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json({ ...fallback, cached: true, ageSeconds: age, upstreamError: String(err) }, cors);
    }

    if (upstreamHits > 0) await addHits(env, q.key, q.hits, upstreamHits);

    if (payload.status !== "success") {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json(
        { ...fallback, cached: true, ageSeconds: age, upstreamError: payload.reason || payload.status },
        cors
      );
    }

    // a poll that sees an India match end can resolve its pending calls
    const ended = rows.find((m) => isIndiaMatch(m) && m.matchEnded);
    if (ended) {
      const pending = await readPending(env);
      if (pending.includes(ended.id)) {
        const entry = await readCache(env, `call:${ended.id}`);
        if (entry && (await resolveOne(env, ended, entry))) {
          await rememberResolved(env, entry);
          await writePending(env, pending.filter((id) => id !== ended.id));
        }
      }
    }

    const state = found ? toState(found) : null;
    let body = {
      live: !!state,
      match: state,
      updatedAt: new Date().toISOString(),
      hitsToday: q.hits + upstreamHits,
      hitsLimit: (payload.info && payload.info.hitsLimit) || 100,
    };
    if (state) {
      await writeLast(env, body);
    } else {
      body = await withLastMatch(env, body);
    }
    await writeCache(env, "live", { at: now, data: body });
    return json({ ...body, cached: false, ageSeconds: 0 }, cors);
  },
};
