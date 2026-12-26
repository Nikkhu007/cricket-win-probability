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
// Adaptive cache: cheap in the middle overs, quick at the death.
const TTL_FIRST_INNINGS = 600;
const TTL_MIDDLE = 180;      // chase, more than 30 balls left
const TTL_DEATH = 60;        // chase, last five overs
const TTL_IDLE = 1800;       // no live India match
const SAFE_LIMIT = 90;
const ALLOWED_ORIGINS = [
  "https://cricket-win-probability-dyk.pages.dev",
  "http://localhost:5173",
  "http://localhost:4173",
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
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

async function quota(env) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `hits:${day}`;
  const raw = await env.CRICKET_CACHE.get(key);
  return { key, hits: raw ? Number(raw) || 0 : 0 };
}

async function bumpQuota(env, key, hits) {
  try {
    await env.CRICKET_CACHE.put(key, String(hits + 1), { expirationTtl: 172800 });
  } catch {
    /* ignore */
  }
}

function oversToBalls(o) {
  const whole = Math.floor(o || 0);
  return whole * 6 + Math.round(((o || 0) - whole) * 10);
}

function pickIndiaMatch(matches) {
  return matches.find((m) => {
    const teams = m.teams || [];
    const hasIndia = teams.some((t) => /^india$/i.test(String(t).trim()));
    return hasIndia && m.matchStarted && !m.matchEnded;
  });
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
  const batting = String((second || first).inning || "").replace(/\s*Inning.*$/i, "");
  const base = {
    id: m.id,
    name: m.name,
    format,
    status: m.status,
    venue: m.venue,
    date: m.dateTimeGMT,
    teams: m.teams,
    battingTeam: batting,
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get("Origin"));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/health") return json({ ok: true, service: "cricket-live" }, cors);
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
      const fallback = cached ? cached.data : { live: false, match: null };
      return json(
        { ...fallback, cached: true, ageSeconds: age, quotaExhausted: true, hitsToday: q.hits,
          note: `daily upstream limit reached (${SAFE_LIMIT} of 100 used); serving cached state` },
        cors
      );
    }

    let payload;
    try {
      const res = await fetch(`${UPSTREAM}?apikey=${env.CRICKET_API_KEY}&offset=0`, {
        headers: { accept: "application/json" },
        cf: { cacheTtl: 0 },
      });
      payload = await res.json();
    } catch (err) {
      const fallback = cached ? cached.data : { live: false, match: null };
      return json({ ...fallback, cached: true, ageSeconds: age, upstreamError: String(err) }, cors);
    }

    await bumpQuota(env, q.key, q.hits);

    if (payload.status !== "success") {
      const fallback = cached ? cached.data : { live: false, match: null };
      return json(
        { ...fallback, cached: true, ageSeconds: age, upstreamError: payload.reason || payload.status },
        cors
      );
    }

    const found = pickIndiaMatch(payload.data || []);
    const state = found ? toState(found) : null;
    const body = {
      live: !!state,
      match: state,
      updatedAt: new Date().toISOString(),
      hitsToday: q.hits + 1,
      hitsLimit: (payload.info && payload.info.hitsLimit) || 100,
    };
    await writeCache(env, "live", { at: now, data: body });
    return json({ ...body, cached: false, ageSeconds: 0 }, cors);
  },
};
