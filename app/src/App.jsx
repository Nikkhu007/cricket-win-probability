import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { loadModels, lookup, lookupProjection, projectedRange } from "./wp.js";
import { fetchLive, postCall, fetchSquad, fetchScorecard } from "./live.js";
import { Empty, ErrorBoundary, ProbBar, SkeletonTab, ThemeToggle, useDebounced, useToast } from "./ui.jsx";

// Each tab is its own chunk, so opening the app never pays for a tab you do not visit.
const Fantasy = lazy(() => import("./Fantasy.jsx"));
const Record = lazy(() => import("./Record.jsx"));

const PAR_TARGET = { T20: 160, ODI: 280 };

// A status that reads like a result means the match is over, whatever the feed's
// own flag says. The upstream feed can keep matchEnded false after the last ball,
// and a payload held in a cache can be hours old, so the card never trusts the
// live flag on its own.
const FINAL_STATUS = /\b(won by|won the match|tied|tie\b|no result|abandoned|drawn)\b/i;
const isFinalStatus = (s) => FINAL_STATUS.test(String(s || ""));

// How old the score on screen is, in words. Reads from the payload's own
// updatedAt, so a frozen card says so instead of looking live.
function ageLabel(iso) {
  if (!iso) return null;
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const min = Math.round(ms / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  return `${Math.round(min / 60)} h ago`;
}
// The record tab needs the Worker's /record endpoint; flip this when it deploys.
const RECORD_LIVE = true;

// The whole screen is addressable: format, tab, match and ball, or the hand-set
// state. Opening a copied link cold restores exactly what the sender saw.
const QS = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
const qNum = (key, fallback) => {
  const v = Number(QS.get(key));
  return Number.isFinite(v) && QS.get(key) !== null && QS.get(key) !== "" ? v : fallback;
};
const HAS_SET_STATE = ["r", "bl", "w", "t"].some((k) => QS.get(k) !== null);

export default function App() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [matches, setMatches] = useState([]);
  const [detail, setDetail] = useState(null);
  const [live, setLive] = useState(null);
  const [ended, setEnded] = useState(false);
  const [degraded, setDegraded] = useState(false);
  const [newBuild, setNewBuild] = useState(false);
  const [format, setFormat] = useState(QS.get("f") === "ODI" ? "ODI" : "T20");
  const [tab, setTab] = useState(
    ["set", "fantasy", "record"].includes(QS.get("tab")) && (QS.get("tab") !== "record" || RECORD_LIVE)
      ? QS.get("tab")
      : "match"
  );
  const [matchId, setMatchId] = useState(QS.get("m"));
  const [ball, setBall] = useState(qNum("b", 0));
  const [q, setQ] = useState("");
  const [copied, setCopied] = useState("");
  const toast = useToast();
  const dq = useDebounced(q, 180);

  const [runs, setRuns] = useState(qNum("r", 60));
  const [balls, setBalls] = useState(qNum("bl", 60));
  const [wickets, setWickets] = useState(qNum("w", 3));
  const [target, setTarget] = useState(qNum("t", QS.get("f") === "ODI" ? PAR_TARGET.ODI : PAR_TARGET.T20));

  const ballFromLink = useRef(QS.get("b") !== null);
  const lastPost = useRef("");
  const firstFormatRun = useRef(true);

  // Keep the live state fresh while the page is open, so the card appears when
  // the match starts and the number moves with the game instead of only on a
  // reload. The Worker caches upstream, so these polls cost no API calls; a
  // failed poll keeps the last good state rather than blanking the card.
  useEffect(() => {
    let alive = true;
    let timer = null;
    let lastMatch = null;
    let stopped = false;
    let running = false;

    let fails = 0;

    const schedule = (ms) => {
      clearTimeout(timer);
      if (alive && !stopped) timer = setTimeout(tick, ms);
    };

    // The Worker says how long its cache stays fresh, so the app asks exactly
    // that often: a poll inside the window is answered from cache and costs no
    // upstream call. Never faster than 30s, never slower than 15 minutes.
    const waitFor = (r) => {
      const next = Number(r && r.nextPollMs);
      if (!Number.isFinite(next) || next <= 0) return 60000;
      return Math.min(Math.max(next, 30000), 15 * 60000);
    };

    const tick = async (opts = {}) => {
      if (running) return;
      if (document.hidden) {
        schedule(60000);
        return;
      }
      running = true;
      const r = await fetchLive({ refresh: !!opts.refresh });
      running = false;
      if (!alive) return;

      if (r && r.ok) {
        const m = r.match || lastMatch || null;
        if (r.match) lastMatch = r.match;
        // The payload decides what the card says. A match whose own status
        // already reads like a result is over even if the flag still says live,
        // so a lagging or cached payload cannot leave a LIVE badge on a
        // finished match.
        const final = !!r.ended || !r.live || isFinalStatus(m && m.status);
        setLive({ ...r, match: m });
        setEnded(final);
        setDegraded(false);
        fails = 0;
        if (final) {
          // the match is over: stop polling until the tab is opened again
          stopped = true;
          clearTimeout(timer);
          return;
        }
        schedule(waitFor(r));
        return;
      }

      // A failed poll keeps the last good score on screen, but the card says it
      // is not updating instead of showing a stale score under a LIVE badge.
      // Back off 30s, 60s, 2 min, 4 min, then every 5 min while it stays down.
      fails += 1;
      setDegraded(true);
      if (!lastMatch) setLive(r);
      schedule(Math.min(30000 * 2 ** (fails - 1), 5 * 60000));
    };

    // Coming back to the app is the one moment worth a fresh poll after the
    // match is over: it picks up the result, or a new match, without polling
    // all day on a phone.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      stopped = false;
      tick({ refresh: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    // opening the app is worth one real look, even inside the cache window
    tick({ refresh: true });
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // A deploy only reaches a page that reloads: an open tab keeps running the
  // bundle it loaded with, which is how a finished match can sit on screen under
  // a LIVE badge hours after a fix shipped. Compare the live index.html with the
  // script this page is running and offer a reload when they differ.
  useEffect(() => {
    let alive = true;
    let timer = null;
    const runningScripts = () =>
      [...document.querySelectorAll('script[type="module"][src]')]
        .map((s) => s.getAttribute("src") || "")
        .join(" ");
    const check = async () => {
      try {
        const res = await fetch("./index.html", { cache: "no-store" });
        if (res.ok) {
          const html = await res.text();
          const hit = html.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
          if (alive && hit && !runningScripts().includes(hit[0])) {
            // Nobody is looking: take the new build now instead of asking.
            if (document.hidden) window.location.reload();
            else setNewBuild(true);
          }
        }
      } catch {
        /* offline: the next check tries again */
      }
      if (alive) timer = setTimeout(check, 15 * 60000);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    timer = setTimeout(check, 20000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // The number the live card shows, at the top level, so it can be logged.
  const liveProb = useMemo(() => {
    const m = live && live.ok && live.live ? live.match : null;
    if (!m || !ready) return null;
    const totalBalls = m.format === "T20" ? 120 : 300;
    const br = m.phase === "first_innings" ? Math.max(totalBalls - oversToBalls(m.overs), 1) : m.ballsRemaining;
    return m.phase === "first_innings"
      ? lookupProjection(m.format, { score: m.score, wickets: m.wickets, ballsRemaining: br })
      : lookup(m.format, { runsRequired: m.runsRequired, ballsRemaining: br, wickets: m.wickets, target: m.target });
  }, [live, ready]);

  // Log the live call at most once a minute, so the record shows what the app
  // actually displayed rather than every render.
  useEffect(() => {
    if (!live || !live.ok || !live.live || !live.match) return;
    const m = live.match;
    const key = `${m.id}:${Math.floor(Date.now() / 60000)}`;
    if (lastPost.current === key) return;
    const p = liveProb;
    if (typeof p !== "number") return;
    lastPost.current = key;
    postCall({
      matchId: m.id,
      name: m.name,
      format: m.format,
      team: m.battingTeam,
      phase: m.phase,
      score: m.score,
      wickets: m.wickets,
      overs: m.overs,
      prob: p,
    });
  }, [live, liveProb]);

  useEffect(() => {
    loadModels("./")
      .then(() => fetch("./data/matches/index.json").then((r) => r.json()))
      .then((ms) => {
        setMatches(ms);
        setReady(true);
        const linked = QS.get("m");
        if (linked) {
          const hit = ms.find((m) => m.id === linked);
          if (hit) { setFormat(hit.format); setMatchId(hit.id); }
        }
      })
      .catch((e) => setError(e.message));
  }, []);

  const pool = useMemo(() => matches.filter((m) => m.format === format), [matches, format]);
  const selected = useMemo(() => pool.find((m) => m.id === matchId) || pool[0] || null, [pool, matchId]);

  // Picker list: search-filtered, grouped by series, and always keeping the
  // current selection visible so the select never goes blank.
  const groups = useMemo(() => {
    const s = dq.trim().toLowerCase();
    const hit = (m) =>
      !s || `${m.team} ${m.competition || ""} ${m.date} ${m.target}`.toLowerCase().includes(s);
    let list = pool.filter(hit);
    if (selected && !list.some((m) => m.id === selected.id)) list = [selected, ...list];
    const by = new Map();
    for (const m of list) {
      const k = m.competition || m.format;
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(m);
    }
    return [...by.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [pool, dq, selected]);

  const hitCount = useMemo(() => {
    const s = dq.trim().toLowerCase();
    if (!s) return pool.length;
    return pool.filter((m) => `${m.team} ${m.competition || ""} ${m.date} ${m.target}`.toLowerCase().includes(s)).length;
  }, [pool, dq]);

  useEffect(() => {
    if (!selected) return;
    let alive = true;
    fetch(`./data/matches/${selected.id}.json`)
      .then((r) => r.json())
      .then((m) => {
        if (!alive) return;
        const last = m.firstInnings.score.length + m.chase.score.length - 1;
        setDetail(m);
        if (ballFromLink.current) {
          setBall((b) => Math.min(Math.max(b, 0), last));
          ballFromLink.current = false;
        } else {
          setBall(last);
        }
      })
      .catch((e) => setError(e.message));
    return () => { alive = false; };
  }, [selected?.id, format]);

  useEffect(() => {
    if (firstFormatRun.current) {
      firstFormatRun.current = false;
      if (HAS_SET_STATE) return;
    }
    if (format === "T20") { setTarget(PAR_TARGET.T20); setBalls((b) => Math.min(b, 120)); }
    else { setTarget(PAR_TARGET.ODI); setBalls((b) => Math.min(b, 300)); }
  }, [format]);

  // Keep the address bar in step with what is on screen, without adding history.
  useEffect(() => {
    if (!ready || typeof window === "undefined") return;
    const p = new URLSearchParams();
    p.set("f", format);
    p.set("tab", tab);
    if (tab === "match" && detail) {
      p.set("m", detail.id);
      p.set("b", String(ball));
    } else if (tab === "set") {
      p.set("r", String(runs));
      p.set("bl", String(balls));
      p.set("w", String(wickets));
      p.set("t", String(target));
    }
    const next = `${window.location.pathname}?${p.toString()}`;
    if (next !== window.location.pathname + window.location.search) {
      window.history.replaceState(null, "", next);
    }
  }, [ready, format, tab, detail?.id, ball, runs, balls, wickets, target]);

  async function copyLink() {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      setCopied("Link copied");
    } catch {
      try {
        const t = document.createElement("textarea");
        t.value = url;
        document.body.appendChild(t);
        t.select();
        document.execCommand("copy");
        document.body.removeChild(t);
        setCopied("Link copied");
      } catch {
        setCopied("Copy failed");
        toast("Could not copy the link", { action: () => copyLink(), label: "Retry" });
      }
    }
    setTimeout(() => setCopied(""), 1800);
    toast("Link copied");
  }

  if (error) return <Shell><p className="err">Could not load: {error}</p></Shell>;
  if (!ready || !selected) return <Shell><SkeletonTab rows={4} /></Shell>;
  if (!detail || detail.id !== selected.id) return <Shell><SkeletonTab rows={2} /></Shell>;

  const match = detail;
  const n1 = match.firstInnings.score.length;
  const n2 = match.chase.score.length;
  const idx = Math.min(Math.max(ball, 0), n1 + n2 - 1);
  const inFirst = idx < n1;
  const phase = inFirst ? match.firstInnings : match.chase;
  const i = inFirst ? idx : idx - n1;
  const score = phase.score[i];
  const wkts = phase.wickets[i];
  const ballsLeft = phase.ballsRemaining[i];

  const p = inFirst
    ? lookupProjection(format, { score, wickets: wkts, ballsRemaining: ballsLeft })
    : lookup(format, { runsRequired: match.target - score, ballsRemaining: ballsLeft, wickets: wkts, target: match.target });
  const band = inFirst ? projectedRange(format, { score, wickets: wkts, ballsRemaining: ballsLeft }) : null;

  const curve = phase.score.map((s, k) =>
    inFirst
      ? lookupProjection(format, { score: s, wickets: phase.wickets[k], ballsRemaining: phase.ballsRemaining[k] })
      : lookup(format, { runsRequired: match.target - s, ballsRemaining: phase.ballsRemaining[k], wickets: phase.wickets[k], target: match.target })
  );
  const momentum = oversStrip(phase, i);
  const handP = lookup(format, { runsRequired: runs, ballsRemaining: balls, wickets, target });

  return (
    <Shell>
      <div className="row-head">
        <h1>Chase win probability</h1>
        <div className="head-right">
          {newBuild && (
            <button className="newbuild" onClick={() => window.location.reload()}>
              New version · Reload
            </button>
          )}
          <a
            className="watch-head"
            href="https://www.jiohotstar.com/in/sports/cricket"
            target="_blank"
            rel="noreferrer noopener"
          >
            Watch
          </a>
          <div className="seg">
            {["T20", "ODI"].map((f) => (
              <button key={f} className={format === f ? "on" : ""} onClick={() => setFormat(f)}>{f}</button>
            ))}
          </div>
          <ThemeToggle />
        </div>
      </div>

      {live && live.ok && live.match && (
        <LiveCard
          match={live.match}
          ended={ended}
          degraded={degraded}
          updatedAt={live.updatedAt}
          stale={{
            seconds: live.staleSeconds,
            after: live.staleAfterSeconds,
            changedAt: live.stateChangedAt,
          }}
        />
      )}

      <div className="tabs">
        <button className={tab === "match" ? "on" : ""} onClick={() => setTab("match")}>Match</button>
        <button className={tab === "set" ? "on" : ""} onClick={() => setTab("set")}>Set state</button>
        <button className={tab === "fantasy" ? "on" : ""} onClick={() => setTab("fantasy")}>Fantasy XI</button>
        {RECORD_LIVE && (
          <button className={tab === "record" ? "on" : ""} onClick={() => setTab("record")}>Record</button>
        )}
      </div>

      {tab === "match" && (
        <>
          <input
            className="search"
            type="search"
            placeholder="Search team, series or date"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <select className="picker" value={match.id} onChange={(e) => setMatchId(e.target.value)}>
            {groups.map(([comp, ms]) => (
              <optgroup key={comp} label={comp}>
                {ms.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.date} · {m.team} chase {m.target}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          {hitCount === 0 && (
            <Empty title="No match for that search">
              Try a team, a series or a date, for example “India” or “2026-12-21”.
            </Empty>
          )}

          <div className="result-row">
            <span className={`result ${match.won ? "win" : "loss"}`}>{resultLabel(match)}</span>
            <button className="link-btn" onClick={copyLink}>{copied || "Copy link"}</button>
          </div>

          <div className={`tag ${inFirst ? "tag-proj" : "tag-chase"}`}>
            {inFirst ? "PROJECTION · batting side wins" : "CHASE · chasing side wins"}
          </div>
          <Prob p={p} />

          <div className="state">
            <span><b>{score}/{wkts}</b></span>
            <span>{oversLabel(match.totalBalls - ballsLeft)} ov</span>
            {inFirst ? (
              <span className="need">likely <b>{band[0]}–{band[1]}</b></span>
            ) : (
              <span className="need"><b>{Math.max(match.target - score, 0)}</b> off {ballsLeft} {ballsLeft === 1 ? "ball" : "balls"}</span>
            )}
          </div>

          <input className="range" type="range" min={0} max={n1 + n2 - 1} value={idx}
                 onChange={(e) => setBall(Number(e.target.value))} />

          <Section title={inFirst ? "Momentum · first innings" : "Momentum · last 5 overs"}>
            <Momentum rows={momentum} />
          </Section>
          <Section title={inFirst ? "Projection across the first innings" : "Win probability across the chase"}>
            <Curve values={curve} index={i} />
          </Section>
          <Section title="Moments">
            <Moments phase={phase} curve={curve} inFirst={inFirst} />
          </Section>
          <p className="muted small">
            {inFirst
              ? `Final total was ${match.firstInnings.finalTotal} · target ${match.target} · ${resultLabel(match).toLowerCase()}`
              : `Target ${match.target} · ${resultLabel(match).toLowerCase()}`}
          </p>
          {!inFirst && i === n2 - 1 && p != null && (
            <p className="muted small">
              Model at the last ball: {Math.round(p * 100)}% to the chasing side · they {match.won ? "won" : "lost"} ·{" "}
              <b className={(p >= 0.5) === match.won ? "ok" : "bad"}>{(p >= 0.5) === match.won ? "right" : "wrong"}</b>
            </p>
          )}
        </>
      )}

      {tab === "fantasy" && (
        <ErrorBoundary label="Fantasy XI could not load">
          <Suspense fallback={<SkeletonTab rows={5} />}>
            <Fantasy />
          </Suspense>
        </ErrorBoundary>
      )}

      {RECORD_LIVE && tab === "record" && (
        <ErrorBoundary label="Record could not load">
          <Suspense fallback={<SkeletonTab rows={4} />}>
            <Record />
          </Suspense>
        </ErrorBoundary>
      )}

      {tab === "set" && (
        <>
          <Prob p={handP} />
          <Slider label="Runs needed" value={runs} min={0} max={format === "T20" ? 200 : 350} onChange={setRuns} />
          <Slider label="Balls left" value={balls} min={1} max={format === "T20" ? 120 : 300} onChange={setBalls} />
          <Slider label="Wickets lost" value={wickets} min={0} max={9} onChange={setWickets} />
          <Slider label="Target" value={target} min={format === "T20" ? 100 : 150} max={format === "T20" ? 240 : 420} onChange={setTarget} />
          <p className="muted small">Required rate {((runs * 6) / balls).toFixed(2)} · {balls} balls left</p>
        </>
      )}
    </Shell>
  );
}

function Shell({ children }) { return <main className="app">{children}</main>; }

// The live card covers both innings. In the first innings there is no target
// yet, so it shows the same projection and likely-total band as replay, and
// says plainly that the target is not set.
function LiveCard({ match, ended = false, degraded = false, updatedAt = null, stale = null }) {
  const [squad, setSquad] = useState(null);
  const [showSquad, setShowSquad] = useState(false);
  const [card, setCard] = useState(null);
  useEffect(() => {
    if (!match.id) return undefined;
    let alive = true;
    fetchScorecard(match.id).then((r) => {
      if (alive && r && r.ok && r.url) setCard(r);
    });
    return () => { alive = false; };
  }, [match.id]);
  const delayed = !ended && stale && typeof stale.seconds === "number" && stale.seconds > (stale.after || 720);
  const orderTeam = match.battingTeam;
  const orderSquad = (match.squads || []).find((t) => t.team === orderTeam) || (match.squads || [])[0];
  const order =
    orderSquad && Array.isArray(orderSquad.players)
      ? orderSquad.players.slice(0, Math.min(orderSquad.players.length, (match.wickets || 0) + 1))
      : [];
  const lastMoved = stale && stale.changedAt
    ? new Date(stale.changedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  const updated = updatedAt
    ? new Date(updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : null;
  const updatedAge = ageLabel(updatedAt);
  const first = match.phase === "first_innings";
  const totalBalls = match.format === "T20" ? 120 : 300;
  const ballsRemaining = first
    ? Math.max(totalBalls - oversToBalls(match.overs), 1)
    : match.ballsRemaining;
  const p = first
    ? lookupProjection(match.format, { score: match.score, wickets: match.wickets, ballsRemaining })
    : lookup(match.format, {
        runsRequired: match.runsRequired,
        ballsRemaining,
        wickets: match.wickets,
        target: match.target,
      });
  const band = first
    ? projectedRange(match.format, { score: match.score, wickets: match.wickets, ballsRemaining })
    : null;
  const pct = p == null ? null : Math.round(p * 1000) / 10;
  return (
    <section className="live">
      <div className={`live-head${ended ? " ended" : degraded ? " stale" : delayed ? " delayed" : ""}`}>
        <span className="dot" />{" "}
        {ended ? "MATCH ENDED" : degraded ? "NOT UPDATING" : delayed ? "FEED DELAYED" : "LIVE"} · {match.format}
      </div>
      {degraded && !ended && (
        <div className="live-delayed">
          Not updating{updated ? ` · last score ${updated}` : ""}
          {updatedAge ? ` (${updatedAge})` : ""}. What is below may be old.
        </div>
      )}
      {delayed && !degraded && (
        <div className="live-delayed">
          The feed is behind{lastMoved ? ` · last score update ${lastMoved}` : ""}
          {updatedAge ? ` (${updatedAge})` : ""}. The score below may be old.
        </div>
      )}
      <div className="live-name">{match.name}</div>
      {ended ? (
        <div className="live-result">
          <div className="live-result-line">{resultLine(match)}</div>
          <div className="live-innings">
            {(match.innings || []).map((i, k) => (
              <span key={k} className="live-innings-row">
                <b>{i.team}</b> {i.r}/{i.w} <span className="live-overs">({i.o} ov)</span>
              </span>
            ))}
          </div>
          <div className="live-updated">{updated ? `Final · feed updated ${updated}` : "Final"}</div>
        </div>
      ) : (
        <>
          <div className={`tag ${first ? "tag-proj" : "tag-chase"}`}>
            {first
              ? `PROJECTION · ${match.battingTeam ? `${match.battingTeam} to win` : "batting side wins"}`
              : "CHASE · chasing side wins"}
          </div>
          <div className="live-prob">{pct == null ? "—" : pct}<span>%</span></div>
          <ProbBar
            p={p}
            chaseLabel={first ? "Batting side" : "Chasing side"}
            otherLabel="Bowling side"
          />
          <div className="live-state">
            {match.score}/{match.wickets} after {match.overs} ov
            {first ? (
              <> · likely <b>{band ? `${band[0]}–${band[1]}` : "—"}</b> · target not yet set</>
            ) : (
              <> · need {match.runsRequired} off {ballsRemaining}</>
            )}
          </div>
          {updatedAge && updatedAge !== "just now" && (
            <div className="live-updated">Updated {updatedAge}</div>
          )}
        </>
      )}
      <div className="live-meta">
        {match.teams && <div className="live-teams">{match.teams.join(" vs ")}</div>}
        {match.venue && <div className="live-venue">{match.venue}</div>}
        {match.toss && (
          <div className="live-toss">
            {match.toss.winner} won the toss and chose to {match.toss.choice || "bat"}
          </div>
        )}
        {!ended && match.innings && match.innings.length > 0 && (
          <div className="live-innings">
            {match.innings.map((i, k) => (
              <span key={k}>
                {i.team} {i.r}/{i.w} ({i.o})
              </span>
            ))}
          </div>
        )}
        <button
          className="live-squad-btn"
          onClick={() => {
            setShowSquad((v) => !v);
            if (!squad) fetchSquad(match.id).then((r) => setSquad(r.ok ? r : { squads: [] }));
          }}
        >
          {showSquad ? "Hide squads" : "Squads"}
        </button>
        {showSquad && squad && (
          <div className="live-squad">
            {(squad.squads || []).map((t) => (
              <div key={t.team}>
                <b>{t.team}</b>: {t.players.join(", ")}
              </div>
            ))}
            {(!squad.squads || !squad.squads.length) && <div>Squads not published for this match.</div>}
          </div>
        )}
        <div className="live-note">
          The free feed has squads, not the playing XI, and no striker, non-striker or current bowler.
        </div>
        {order.length > 0 && (
          <div className="live-order">
            <div className="live-order-head">Batting order · {orderTeam}</div>
            <ol className="live-order-list">
              {order.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ol>
            <div className="live-order-note">
              Derived from the squad list and wickets fallen, not the official scorecard. Who is on
              strike is not in the free feed.
            </div>
          </div>
        )}
      </div>
      {!ended && <div className="live-status">{match.status}</div>}
      <div className="live-actions">
        {card && card.url && (
          <a
            className="scorecard"
            href={card.url}
            target="_blank"
            rel="noreferrer noopener"
          >
            Full scorecard
          </a>
        )}
        <a
          className="watch"
          href="https://www.jiohotstar.com/in/sports/cricket"
          target="_blank"
          rel="noreferrer noopener"
        >
          Watch on JioHotstar
        </a>
      </div>
    </section>
  );
}

// The result in words, for the ended card. The feed's own status is the truth
// when it says what happened; otherwise it is read off the two innings.
function resultLine(match) {
  const status = String((match && match.status) || "").trim();
  if (isFinalStatus(status)) return status;
  const inn = (match && match.innings) || [];
  if (inn.length >= 2) {
    const a = inn[0];
    const b = inn[1];
    if (a.r > b.r) return `${a.team} won by ${a.r - b.r} run${a.r - b.r === 1 ? "" : "s"}`;
    if (b.r > a.r) return `${b.team} won by ${10 - b.w} wicket${10 - b.w === 1 ? "" : "s"}`;
    return "Match tied";
  }
  return "Match ended";
}

function oversToBalls(o) {
  const v = Number(o);
  if (!Number.isFinite(v) || v < 0) return 0;
  const whole = Math.floor(v);
  return whole * 6 + Math.min(Math.round((v - whole) * 10), 5);
}

function Prob({ p }) {
  const pct = p == null ? null : Math.round(p * 1000) / 10;
  return (
    <>
      <div className="prob">{pct == null ? "—" : pct}<span>%</span></div>
      <ProbBar p={p} chaseLabel="Chasing side" otherLabel="Bowling side" />
    </>
  );
}

function Slider({ label, value, min, max, onChange }) {
  return (
    <label className="slider">
      <span>{label} <b>{value}</b></span>
      <input type="range" min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function Section({ title, children }) {
  return <section className="section"><h2>{title}</h2>{children}</section>;
}

function Momentum({ rows }) {
  const max = Math.max(12, ...rows.map((r) => r.runs));
  return (
    <div className="momentum">
      {rows.map((r, k) => (
        <div key={k} className="mo">
          <div className="mo-bar" style={{ height: `${(r.runs / max) * 100}%` }} />
          <span>{r.runs}</span>
          <em>{r.label}</em>
        </div>
      ))}
    </div>
  );
}

function Curve({ values, index }) {
  const w = 300, h = 90;
  const pts = values.map((v, k) => `${(k / Math.max(values.length - 1, 1)) * w},${(1 - v) * h}`).join(" ");
  const mx = (index / Math.max(values.length - 1, 1)) * w;
  const my = (1 - (values[index] ?? 0)) * h;
  return (
    <svg className="curve" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <polyline points={pts} fill="none" stroke="var(--forest)" strokeWidth="2" />
      <line x1={mx} y1="0" x2={mx} y2={h} stroke="var(--slate)" strokeWidth="1" strokeDasharray="3 3" />
      <circle cx={mx} cy={my} r="3.5" fill="var(--forest)" />
    </svg>
  );
}

// Highlights from the ball-by-ball we already have: the over that swung the
// match, wicket clusters and the biggest scoring over. Text, not video.
function Moments({ phase, curve, inFirst }) {
  const overs = [];
  const n = phase.score.length;
  for (let o = 0; o * 6 < n; o++) {
    const start = o * 6;
    const end = Math.min(start + 6, n) - 1;
    if (end < start) continue;
    const runs = phase.score[end] - (start === 0 ? 0 : phase.score[start - 1]);
    const wkts = phase.wickets[end] - (start === 0 ? 0 : phase.wickets[start - 1]);
    const swing = Math.abs((curve[end] ?? 0) - (curve[start] ?? 0));
    overs.push({ over: o + 1, runs, wkts, swing });
  }
  if (!overs.length) return <p className="muted small">No overs yet.</p>;
  const biggestSwing = overs.reduce((a, b) => (b.swing > a.swing ? b : a));
  const bestOver = overs.reduce((a, b) => (b.runs > a.runs ? b : a));
  const clusters = overs.filter((o) => o.wkts >= 2).slice(0, 2);
  const lines = [
    `Over ${biggestSwing.over} moved the number most: ${(biggestSwing.swing * 100).toFixed(0)} points in six balls.`,
    `Over ${bestOver.over} was the biggest: ${bestOver.runs} runs.`,
  ];
  if (clusters.length) {
    lines.push(
      clusters.map((c) => `Over ${c.over} took ${c.wkts} wickets.`).join(" ")
    );
  }
  return (
    <ul className="moments">
      {lines.map((l, k) => (
        <li key={k}>{l}</li>
      ))}
      <li className="muted">
        Built from the ball-by-ball, so it is text and numbers only, no video.
      </li>
    </ul>
  );
}

function oversLabel(ballsBowled) { return `${Math.floor(ballsBowled / 6)}.${ballsBowled % 6}`; }

// How the chase ended, in cricket's own words, for the selected match.
function resultLabel(m) {
  const cs = m.chase.score;
  const cw = m.chase.wickets;
  const fin = cs[cs.length - 1];
  const fw = cw[cw.length - 1];
  if (m.won) {
    const left = 10 - fw;
    return left > 0 ? `Won by ${left} wicket${left === 1 ? "" : "s"}` : "Won";
  }
  const margin = Math.max(m.target - 1 - fin, 1);
  return `Lost by ${margin} run${margin === 1 ? "" : "s"}`;
}

function oversStrip(phase, idx) {
  const rows = [];
  const per = 6;
  for (let o = Math.max(0, Math.floor(idx / per) - 4); o <= Math.floor(idx / per); o++) {
    const start = o * per;
    const end = Math.min(start + per, idx + 1);
    if (end <= start) continue;
    const runs = phase.score[end - 1] - (start === 0 ? 0 : phase.score[start - 1]);
    const wickets = phase.wickets[end - 1] - (start === 0 ? 0 : phase.wickets[start - 1]);
    rows.push({ runs, wickets, label: `ov ${o + 1}` });
  }
  return rows;
}
