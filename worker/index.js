// Cloudflare Worker: live India match state for the cricket win-probability app.
//
// The CricAPI/cricketdata key lives only in the Worker secret CRICKET_API_KEY.
// It is never in the repo and never reaches the browser.
//
// Free tier is 100 calls/day, so every response is cached in KV and the refresh
// window is worked out from the budget that is left (refreshWindow below):
//   - a client poll inside the window costs nothing: it is answered from KV
//   - the window widens as the day's budget is spent, so a whole match day fits
//   - one refresh at a time, so a burst of visitors still costs one call
//   - when the budget is gone the last good state is served with its age, and
//     the client is told to back off, so nothing freezes silently.

const UPSTREAM = "https://api.cricapi.com/v1/currentMatches";
const SQUAD_API = "https://api.cricapi.com/v1/match_squad";
// The free tier counts every request, so a slow upstream that triggers retries
// can burn several hits for one refresh. Fewer, reliable refreshes beat running
// dry mid-chase.
// --- refresh budget (pure functions; tools/budget_sim.mjs runs this exact text)
// The free upstream allows 100 calls a day and every poll that reaches upstream
// spends one, so the refresh window is worked out from the budget that is left
// instead of from a fixed table. That is what keeps a full match day inside the
// limit: the window widens by itself as the day is spent.
const DAILY_BUDGET = 100;      // what cricketdata.org allows per day
const SAFE_LIMIT = 92;         // stop calling upstream here, keeping a margin
const RESERVE = 12;            // squads, the pending-resolution cron, scorecards
const MIN_WINDOW_S = 120;      // never refresh upstream faster than every 2 min
const MAX_WINDOW_S = 900;      // slowest live refresh, when the budget is nearly gone
const MIN_PER_BALL = 0.75;     // a T20 innings runs about 90 min for 120 balls
const CHANGE_OVER_MIN = 20;

// How long the match still has to run, in minutes, from the state we hold.
function minutesLeft(match) {
  if (!match) return 0;
  const perInnings = match.format === "T20" ? 120 : 300;
  const ballsLeft = match.phase === "first_innings"
    ? Math.max(perInnings - oversToBalls(match.overs), 0)
    : Math.max(Number(match.ballsRemaining) || 0, 0);
  const chaseToCome = match.phase === "first_innings" ? perInnings : 0;
  return Math.max(5, (ballsLeft + chaseToCome) * MIN_PER_BALL + CHANGE_OVER_MIN);
}

// Seconds between upstream refreshes. null means: do not call upstream at all,
// serve what is cached. `cost` is how many upstream calls one refresh takes:
// one when the paging hint hits, more when the feed has to be searched.
function refreshWindow(match, hitsToday, cost = 1) {
  const left = SAFE_LIMIT - Number(hitsToday || 0) - RESERVE;
  const perRefresh = Math.max(1, Number(cost) || 1);
  if (left <= 0) return null;
  const refreshesLeft = left / perRefresh;
  if (!match) {
    // Nothing live: the app is not showing a score, so a slow refresh costs
    // nothing but the budget it saves for the match. A reader who opens the app
    // still gets a fresh look through the ?refresh=1 path below.
    const hoursLeft = Math.max(1, 24 - new Date().getUTCHours());
    const seconds = (hoursLeft * 3600) / Math.max(1, refreshesLeft);
    return Math.min(3600, Math.max(1800, Math.round(seconds)));
  }
  const perMinute = refreshesLeft / minutesLeft(match);
  return Math.min(MAX_WINDOW_S, Math.max(MIN_WINDOW_S, Math.round(60 / perMinute)));
}

// What the client should wait before asking again: the cache window plus a
// little, so a thousand open apps still cost one upstream call per window.
function nextPollMs(windowSeconds, isLive) {
  if (!isLive || windowSeconds === null) return 15 * 60 * 1000;
  return Math.max(MIN_WINDOW_S, windowSeconds + 15) * 1000;
}
// --- end refresh budget ---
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

// Did the feed's picture of the match change between two polls?
function sameState(a, b) {
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.score === b.score &&
    a.wickets === b.wickets &&
    a.overs === b.overs &&
    (a.target || null) === (b.target || null)
  );
}

// How long without a change before the card should say the feed is behind.
// Twice the refresh window, and never under 12 minutes.
function staleAfter(windowSeconds) {
  return Math.max(720, (windowSeconds || MAX_WINDOW_S) * 2);
}

// Squad list for a match, cached for six hours. Costs one upstream hit the
// first time; callers can refuse the fetch when the quota is tight.
async function squadFor(env, id, { allowFetch = true } = {}) {
  const key = `squad:${id}`;
  const cached = await readCache(env, key);
  if (cached) return cached;
  if (!allowFetch) return null;
  const q = await quota(env);
  if (q.hits >= SAFE_LIMIT) return null;
  try {
    const payload = await fetchUpstreamJson(
      env,
      `${SQUAD_API}?apikey=${env.CRICKET_API_KEY}&id=${encodeURIComponent(id)}`
    );
    await bumpQuota(env, q.key, q.hits);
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
    return body;
  } catch (err) {
    return { squads: [], error: String(err) };
  }
}

// --- Cricbuzz scorecard link -----------------------------------------------
// The free feed has no striker/non-striker/bowler, so the card links out to a
// page that does. Resolve the match's own Cricbuzz page from their live-scores
// listing and cache it; if the lookup is not confident, fall back to the list.
const CB_BASE = "https://www.cricbuzz.com";
const CB_LIST = "https://www.cricbuzz.com/cricket-match/live-scores";
const CB_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

// Cricbuzz slugs use three letters for one-word teams and initials for two
// ("India" -> ind, "Sri Lanka" -> sl). Used only to score candidates.
function shortFromName(name) {
  const words = String(name || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  if (words.length === 1) return words[0].slice(0, 3);
  return words.map((w) => w[0]).join("");
}

function ordinalToken(name) {
  const m = String(name || "").match(/\b(\d+)(st|nd|rd|th)\b/i);
  return m ? `${m[1]}${m[2].toLowerCase()}` : null;
}

function formatToken(name) {
  const s = String(name || "").toLowerCase();
  if (/t20i|t20 international/.test(s)) return "t20i";
  if (/\bodi\b/.test(s)) return "odi";
  if (/\btest\b/.test(s)) return "test";
  return null;
}

async function resolveScorecard(env, match) {
  const id = match && match.id;
  if (!id) return { url: CB_LIST, matched: false };
  const key = `cb:${id}`;
  const cached = await readCache(env, key);
  if (cached && cached.url) return cached;

  let html = "";
  try {
    const res = await fetch(CB_LIST, { headers: { "user-agent": CB_UA, accept: "text/html" }, cf: { cacheTtl: 300 } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    html = await res.text();
  } catch (err) {
    return { url: CB_LIST, matched: false, reason: String(err) };
  }

  const shorts = (
    match.shortNames && match.shortNames.length
      ? match.shortNames
      : (match.teams || []).map(shortFromName)
  ).filter(Boolean);
  const ord = ordinalToken(match.name);
  const fmt = formatToken(match.name);
  const best = new Map();
  const re = /\/live-cricket-scores\/(\d+)\/([a-z0-9-]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const mid = m[1];
    const slug = m[2];
    let score = 0;
    if (shorts.length >= 2 && slug.includes(`${shorts[0]}-vs-${shorts[1]}`)) score += 4;
    if (ord && slug.split("-").includes(ord)) score += 2;
    if (fmt && slug.includes(fmt)) score += 1;
    if (score < 6) continue;
    const prev = best.get(mid);
    if (!prev || score > prev.score || (score === prev.score && slug.length > prev.slug.length)) {
      best.set(mid, { score, slug });
    }
  }
  const pick = [...best.entries()].sort((a, b) => b[1].score - a[1].score)[0];
  if (!pick) {
    const body = { url: CB_LIST, matched: false };
    try {
      await env.CRICKET_CACHE.put(key, JSON.stringify(body), { expirationTtl: 900 });
    } catch {
      /* best effort */
    }
    return body;
  }
  const body = { url: `${CB_BASE}/live-cricket-scores/${pick[0]}/${pick[1].slug}`, matched: true };
  try {
    await env.CRICKET_CACHE.put(key, JSON.stringify(body), { expirationTtl: 6 * 60 * 60 });
  } catch {
    /* best effort */
  }
  return body;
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

// Edge cache in front of KV. KV is eventually consistent: a replica can serve a
// value written a minute ago, which is how a poll that looks fresh to the Worker
// still reached upstream. The colo cache is consistent here and costs nothing,
// so it is what actually keeps N client polls down to one upstream call.
function edgeKey(request) {
  const u = new URL(request.url);
  return new Request(`${u.origin}/live`, { method: "GET" });
}

async function edgeGet(request) {
  try {
    const res = await caches.default.match(edgeKey(request));
    if (!res) return null;
    const parsed = await res.json();
    if (!parsed || !parsed.at || !parsed.data) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function edgePut(request, entry, seconds) {
  try {
    const res = new Response(JSON.stringify(entry), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${Math.max(60, Math.round(seconds))}`,
      },
    });
    await caches.default.put(edgeKey(request), res);
  } catch {
    /* the edge cache is an optimisation, never a requirement */
  }
}

// What one refresh actually costs in upstream calls. Searching the feed for a
// match that is not there costs a call per page, so the planner is told the
// measured average rather than assuming one.
const COST_KEY = "poll:cost";
async function readCost(env) {
  const c = await readCache(env, COST_KEY);
  return c && Number(c.ewma) > 0 ? Number(c.ewma) : 1;
}
async function writeCost(env, spent) {
  const prev = await readCost(env);
  const ewma = Math.round((prev * 0.7 + Math.max(1, spent) * 0.3) * 100) / 100;
  await writeCache(env, COST_KEY, { ewma });
}

// A full search of the feed costs a call per page, so an idle refresh looks at
// the first page only and a full sweep happens on a forced refresh (someone
// opened the app) or every FULL_SCAN_MS.
const FULL_SCAN_KEY = "scan:full";
const FULL_SCAN_MS = 45 * 60 * 1000;
async function fullScanDue(env) {
  const at = Number(await readCache(env, FULL_SCAN_KEY).then((v) => (v && v.at) || 0));
  return Date.now() - at > FULL_SCAN_MS;
}
async function markFullScan(env) {
  await writeCache(env, FULL_SCAN_KEY, { at: Date.now() });
}

// Best-effort single flight. KV is eventually consistent, so this is a dampener
// rather than a true mutex: it stops a burst of visitors spending a call each.
const LOCK_KEY = "poll:lock";
async function pollLocked(env) {
  try {
    const held = await env.CRICKET_CACHE.get(LOCK_KEY);
    if (held && Date.now() - (Number(held) || 0) < 90 * 1000) return true;
    await env.CRICKET_CACHE.put(LOCK_KEY, String(Date.now()), { expirationTtl: 90 });
    return false;
  } catch {
    return false; // a cache problem must never stop a refresh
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
const UPSTREAM_TIMEOUT_MS = 12000;
const UPSTREAM_RETRIES = 0;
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
const MAX_PAGES = 3;

function isIndiaMatch(m) {
  return (m.teams || []).some((t) => /^india$/i.test(String(t).trim()));
}

// currentMatches pages at 25 rows and a busy day has 70+ matches, so the India
// match is often not on the first page. Try the offset that worked last time
// first (so a live poll normally costs one call), then the rest in order.
async function pollIndia(env, startHits, maxPages = MAX_PAGES) {
  const raw = await env.CRICKET_CACHE.get(OFFSET_KEY).catch(() => null);
  const hint = raw !== null && raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : null;
  const order = [];
  if (hint !== null) order.push(hint);
  for (let o = 0; o < PAGE_SIZE * maxPages; o += PAGE_SIZE) if (!order.includes(o)) order.push(o);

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
  const teamList = (m.teams || []).map((t) => String(t).trim());
  const firstTeam = teamLabel(first.inning, teamList);
  const secondTeam =
    teamList.find((t) => t.toLowerCase() !== firstTeam.toLowerCase()) || teamLabel(second && second.inning, teamList);
  const batting = second ? secondTeam : firstTeam;
  const base = {
    id: m.id,
    name: m.name,
    format,
    status: m.status,
    venue: m.venue,
    date: m.dateTimeGMT,
    teams: m.teams,
    shortNames: (m.teamInfo || [])
      .map((t) => String(t.shortname || "").trim().toLowerCase())
      .filter(Boolean),
    battingTeam: batting,
    toss: tossFrom(m),
    innings: innings.map((s, i) => ({
      team: i === 0 ? firstTeam : secondTeam,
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

    if (url.pathname === "/scorecard") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "id required" }, cors, 400);
      const liveCache = await readCache(env, "live");
      const last = await readCache(env, "live:last");
      const match =
        (liveCache && liveCache.data && liveCache.data.match && liveCache.data.match.id === id && liveCache.data.match) ||
        (last && last.data && last.data.match && last.data.match.id === id && last.data.match) ||
        null;
      if (!match) return json({ url: CB_LIST, matched: false }, cors);
      return json(await resolveScorecard(env, match), cors);
    }

    if (url.pathname === "/squad") {
      const id = url.searchParams.get("id") || "";
      if (!id) return json({ error: "id required" }, cors, 400);
      const body = await squadFor(env, id);
      return json(body || { squads: [], quotaExhausted: true }, noStore);
    }

    if (url.pathname === "/record") {
      const resolution = await resolvePending(env);
      const body = await recordList(env);
      return json({ ...body, resolution }, noStore);
    }

    if (url.pathname !== "/live") return json({ error: "not found" }, cors, 404);

    const now = Date.now();
    // no-store for the browser: the Worker already serves from its own caches,
    // and a browser copy would hide the age the card shows.
    const liveCors = { ...cors, "Cache-Control": "no-store" };
    // the colo copy first (consistent), then the shared KV copy
    const cached = (await edgeGet(request)) || (await readCache(env, "live"));
    const age = cached ? Math.floor((now - cached.at) / 1000) : null;
    const q = await quota(env);
    const cachedMatch = cached && cached.data && cached.data.match ? cached.data.match : null;
    const cachedLive = cached && cached.data && cached.data.live ? cachedMatch : null;
    const cost = await readCost(env);
    const window = refreshWindow(cachedLive, q.hits, cost);
    const budget = { hitsToday: q.hits, hitsLimit: DAILY_BUDGET, refreshSeconds: window };

    // Opening the app is worth one real refresh even inside the window, so a
    // match that started while the cache was idle shows up at once. Capped by
    // the budget and by the same lock as every other poll.
    const asked = url.searchParams.get("refresh") === "1";
    const forced = asked && age !== null && age > 60 && window !== null;

    // 1. Fresh enough: answer from the cache. This is the step that keeps client
    // polls from turning into upstream calls, however many apps are open.
    if (cached && age !== null && (window === null || age < window) && !forced) {
      const body = { ...cached.data, cached: true, ageSeconds: age, ...budget };
      body.nextPollMs = nextPollMs(window, !!(body.live && body.match));
      if (body.live && body.match) {
        const changedAt = Number(cached.changedAt) || Number(cached.at) || now;
        body.stateChangedAt = new Date(changedAt).toISOString();
        body.staleSeconds = Math.round((now - changedAt) / 1000);
        body.staleAfterSeconds = staleAfter(window);
      }
      return json(body, liveCors);
    }

    // 2. Budget spent: serve the last good score, say so, and let the client back
    // off. Nothing freezes without the card saying how old it is.
    if (window === null) {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json(
        {
          ...fallback,
          cached: true,
          ageSeconds: age,
          quotaExhausted: true,
          ...budget,
          nextPollMs: nextPollMs(null, false),
          note: `daily upstream budget spent (${q.hits} of ${DAILY_BUDGET}); serving the last good score`,
        },
        liveCors
      );
    }

    // 3. One refresh at a time: another request is already asking upstream, so
    // this one answers from the cache instead of spending a second call.
    if (await pollLocked(env)) {
      const fallback = cached
        ? { ...cached.data, cached: true, ageSeconds: age }
        : await withLastMatch(env, { live: false, match: null });
      return json({ ...fallback, waiting: true, ...budget, nextPollMs: 30000 }, liveCors);
    }

    let payload;
    let found = null;
    let rows = [];
    let upstreamHits = 0;
    try {
      // With a match in hand the paging hint normally hits on the first page, so
      // allow the full search; when nothing is live, a single page is enough
      // unless this is a forced refresh or the periodic sweep is due.
      const liveScan = !!cachedLive;
      const sweep = liveScan || forced || (await fullScanDue(env));
      if (!liveScan && sweep) await markFullScan(env);
      const polled = await pollIndia(env, q.hits, sweep ? MAX_PAGES : 1);
      payload = polled.payload;
      found = polled.found;
      rows = polled.rows;
      upstreamHits = polled.hits;
    } catch (err) {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json(
        { ...fallback, cached: true, ageSeconds: age, upstreamError: String(err), ...budget, nextPollMs: 300000 },
        liveCors
      );
    }

    if (upstreamHits > 0) {
      await addHits(env, q.key, q.hits, upstreamHits);
      await writeCost(env, upstreamHits);
    }

    if (payload.status !== "success") {
      const fallback = cached ? cached.data : await withLastMatch(env, { live: false, match: null });
      return json(
        {
          ...fallback,
          cached: true,
          ageSeconds: age,
          upstreamError: payload.reason || payload.status,
          ...budget,
          nextPollMs: 300000,
        },
        liveCors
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

    let endedRow = null;
    if (!found) {
      const nowMs = Date.now();
      endedRow =
        rows
          .filter((m) => isIndiaMatch(m) && m.matchEnded)
          .map((m) => ({ m, t: Date.parse(m.dateTimeGMT || "") }))
          .filter((x) => Number.isFinite(x.t) && nowMs - x.t < 12 * 60 * 60 * 1000 && nowMs - x.t > -60 * 60 * 1000)
          .sort((a, b) => b.t - a.t)[0]?.m || null;
    }

    const state = found ? toState(found) : null;
    const finalState = !state && endedRow ? toState(endedRow) : null;
    let body = {
      live: !!state,
      match: state,
      updatedAt: new Date().toISOString(),
      hitsToday: q.hits + upstreamHits,
      hitsLimit: (payload.info && payload.info.hitsLimit) || DAILY_BUDGET,
    };
    let changedAt = now;
    if (state) {
      if (found.hasSquad) {
        const squadBody = await squadFor(env, found.id, {
          allowFetch: q.hits + upstreamHits < SAFE_LIMIT - RESERVE,
        });
        if (squadBody && squadBody.squads && squadBody.squads.length) body.squads = squadBody.squads;
      }
      const prev = cached && cached.data && cached.data.match ? cached.data.match : null;
      if (prev && sameState(prev, state)) changedAt = Number(cached.changedAt) || Number(cached.at) || now;
      body.stateChangedAt = new Date(changedAt).toISOString();
      body.staleSeconds = Math.round((now - changedAt) / 1000);
      body.staleAfterSeconds = staleAfter(refreshWindow(body.match, q.hits + upstreamHits, upstreamHits || cost));
      await writeLast(env, body);
    } else if (finalState) {
      // the feed still lists the finished match: show its result, not the last
      // in-play snapshot
      body = { ...body, live: false, match: finalState, ended: true, endedAt: new Date().toISOString() };
      await writeLast(env, { ...body, live: true });
    } else {
      body = await withLastMatch(env, body);
    }
    const spent = q.hits + upstreamHits;
    const nextWindow = refreshWindow(body.live && body.match ? body.match : null, spent, upstreamHits || cost);
    const entry = { at: now, changedAt, data: body };
    await writeCache(env, "live", entry);
    await edgePut(request, entry, nextWindow === null ? MAX_WINDOW_S : nextWindow);
    return json(
      {
        ...body,
        cached: false,
        ageSeconds: 0,
        hitsToday: spent,
        hitsLimit: DAILY_BUDGET,
        refreshSeconds: nextWindow,
        nextPollMs: nextPollMs(nextWindow, !!(body.live && body.match)),
      },
      liveCors
    );
  },
};
