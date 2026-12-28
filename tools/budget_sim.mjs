// Simulates the Worker's upstream spend over a full match day.
//
// The refresh-window functions are read out of worker/index.js between the
// "refresh budget" markers, so this runs the shipped code rather than a copy of
// it. Only the client's polling and the upstream's answer are modelled.
//
//   node tools/budget_sim.mjs
//
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const worker = readFileSync(join(here, "..", "worker", "index.js"), "utf8");
const start = worker.indexOf("// --- refresh budget");
const end = worker.indexOf("// --- end refresh budget ---");
if (start < 0 || end < 0) throw new Error("refresh budget markers not found in worker/index.js");
const block = worker.slice(start, end);

// copied verbatim from worker/index.js
function oversToBalls(o) {
  const whole = Math.floor(o || 0);
  return whole * 6 + Math.round(((o || 0) - whole) * 10);
}

const api = new Function("oversToBalls", `${block}; return { refreshWindow, nextPollMs, minutesLeft, DAILY_BUDGET, SAFE_LIMIT, RESERVE, MIN_WINDOW_S, MAX_WINDOW_S };`)(oversToBalls);

const MIN = 60 * 1000;
const clampClient = (ms) => Math.min(Math.max(ms, 30 * 1000), 15 * MIN);

// The old worker: a fixed table, no budget arithmetic, up to 6 paged calls a poll.
const OLD_TTL = { first: 900, middle: 1200, death: 240, idle: 1800 };

function matchState(elapsedMin, innings1Min) {
  if (elapsedMin < 0) return null; // no match yet
  const inFirst = elapsedMin < innings1Min;
  const ballsPerInnings = 120;
  const ballsLeft = inFirst
    ? Math.max(ballsPerInnings - Math.round((elapsedMin / innings1Min) * ballsPerInnings), 0)
    : Math.max(ballsPerInnings - Math.round(((elapsedMin - innings1Min) / (210 - innings1Min)) * ballsPerInnings), 0);
  return {
    format: "T20",
    phase: inFirst ? "first_innings" : "chase",
    overs: inFirst ? (120 - ballsLeft) / 6 : 20,
    ballsRemaining: inFirst ? undefined : ballsLeft,
  };
}

function simulate({ label, openFrom, openTo, matchStart, matchEnd, innings1Min, clients = 1, pagesPerPoll = 1, model, opens = [] }) {
  let hits = 0;
  let cacheAt = -Infinity;
  let cachedMatch = null;
  let nextPoll = 0;
  const perHour = new Array(24).fill(0);
  let liveRefreshes = 0;

  let forced = 0;
  let idleCalls = 0;
  let matchCalls = 0;
  for (let t = openFrom; t <= openTo; t += 0.25) {
    // opening the app asks for one real refresh, even inside the window
    if (model === "new" && opens.includes(t) && (t - cacheAt) * 60 > 60 && hits < api.SAFE_LIMIT) {
      hits += 1;
      cacheAt = t;
      forced += 1;
      if (t >= matchStart && t < matchEnd) matchCalls += 1; else idleCalls += 1;
    }
    const inMatch = t >= matchStart && t < matchEnd;
    const state = inMatch ? matchState(t - matchStart, innings1Min) : null;
    if (t >= nextPoll) {
      let windowS;
      if (model === "old") {
        windowS = !cachedMatch ? OLD_TTL.idle : cachedMatch.phase === "first_innings" ? OLD_TTL.first : (cachedMatch.ballsRemaining <= 30 ? OLD_TTL.death : OLD_TTL.middle);
      } else {
        windowS = api.refreshWindow(cachedMatch, hits);
      }
      const age = (t - cacheAt) * 60;
      const fresh = windowS !== null && age < windowS;
      if (!fresh && windowS !== null) {
        const cost = model === "old" ? pagesPerPoll : 1;
        if (hits + cost <= (model === "old" ? 90 : api.SAFE_LIMIT)) {
          hits += cost;
          cacheAt = t;
          if (inMatch) matchCalls += cost; else idleCalls += cost;
          cachedMatch = state;
          if (state) liveRefreshes += 1;
          perHour[Math.floor(t) % 24] += cost;
        }
      }
      if (!cachedMatch && state) cachedMatch = state; // the cache learns a match is on at the next refresh
      const waitMs = model === "old"
        ? (cachedMatch ? 60 * 1000 : 300 * 1000)
        : clampClient(api.nextPollMs(windowS, !!cachedMatch));
      nextPoll = t + waitMs / MIN / clients;
    }
  }
  const peak = Math.max(...perHour);
  return { label, hits, peak, liveRefreshes, forced, idleCalls, matchCalls };
}

const day = { openFrom: 9 * 60, openTo: 23 * 60, matchStart: 19 * 60, matchEnd: 22 * 60 + 30, innings1Min: 90 };

const rows = [
  simulate({ ...day, label: "before: fixed TTL, 1 call per poll", model: "old", pagesPerPoll: 1 }),
  simulate({ ...day, label: "before: fixed TTL, paging (2 calls/poll)", model: "old", pagesPerPoll: 2 }),
  simulate({ ...day, label: "before: fixed TTL, full paging (6 calls/poll)", model: "old", pagesPerPoll: 6 }),
  simulate({ ...day, label: "after: budget-planned window, 1 call per window", model: "new" }),
  simulate({ ...day, label: "after: same, two devices open", model: "new", clients: 2 }),
  simulate({ ...day, label: "after: match runs 30 min long (rain)", model: "new", matchEnd: 23 * 60, openTo: 23 * 60 + 59 }),
  simulate({ ...day, label: "after: app opened only for the match", model: "new", openFrom: 19 * 60, openTo: 22 * 60 + 45 }),
  simulate({ ...day, label: "after: plus 6 app opens through the day", model: "new", opens: [9 * 60, 12 * 60, 17 * 60, 18 * 60 + 45, 19 * 60 + 30, 21 * 60] }),
];

console.log(`budget ${api.DAILY_BUDGET}/day, stop at ${api.SAFE_LIMIT}, reserve ${api.RESERVE}, window ${api.MIN_WINDOW_S}-${api.MAX_WINDOW_S}s\n`);
for (const r of rows) {
  console.log(`${String(r.hits).padStart(4)} calls (${String(r.idleCalls).padStart(2)} outside the match, ${String(r.matchCalls).padStart(2)} during)  peak ${String(r.peak).padStart(3)}/h   ${r.label}`);
}

// the refresh cadence the planner settles on during a T20, budget untouched
console.log("\nplanned window through a T20 with the budget untouched:");
for (const [min, label] of [[0, "start of the first innings"], [45, "middle of the first innings"], [95, "start of the chase"], [150, "middle of the chase"], [185, "death overs"]]) {
  const st = matchState(min, 90);
  const w = api.refreshWindow(st, Math.round((api.SAFE_LIMIT - api.RESERVE) * (min / 210)));
  console.log(`  ${label.padEnd(30)} ${Math.round(w / 60)} min between upstream calls`);
}
