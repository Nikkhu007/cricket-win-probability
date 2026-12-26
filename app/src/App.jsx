import React, { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { loadModels, lookup, lookupProjection, projectedRange } from "./wp.js";
import { fetchLive, postCall } from "./live.js";
import { useDebouncedValue } from "./useDebouncedValue.js";
import { CardSkeleton } from "./Skeleton.jsx";
import { Toast } from "./Toast.jsx";
import { FLAGS } from "./flags.js";

const Fantasy = lazy(() => import("./Fantasy.jsx"));
const Record = lazy(() => import("./Record.jsx"));

const PAR_TARGET = { T20: 160, ODI: 280 };
const RECORD_LIVE = FLAGS.RECORD_LIVE;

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
  const [format, setFormat] = useState(QS.get("f") === "ODI" ? "ODI" : "T20");
  const [tab, setTab] = useState(
    ["set", "fantasy", "record"].includes(QS.get("tab")) &&
      (QS.get("tab") !== "record" || RECORD_LIVE) &&
      (QS.get("tab") !== "fantasy" || FLAGS.FANTASY_LIVE)
      ? QS.get("tab")
      : "match"
  );
  const [matchId, setMatchId] = useState(QS.get("m"));
  const [ball, setBall] = useState(qNum("b", 0));
  const [q, setQ] = useState("");
  const [copied, setCopied] = useState("");
  const [toast, setToast] = useState(null);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem("wp-theme") || "dark"; } catch { return "dark"; }
  });
  const [prevHandState, setPrevHandState] = useState(null);

  const [runs, setRuns] = useState(qNum("r", 60));
  const [balls, setBalls] = useState(qNum("bl", 60));
  const [wickets, setWickets] = useState(qNum("w", 3));
  const [target, setTarget] = useState(qNum("t", QS.get("f") === "ODI" ? PAR_TARGET.ODI : PAR_TARGET.T20));

  const ballFromLink = useRef(QS.get("b") !== null);
  const toastTimer = useRef(null);
  const showToast = (message, tone = "info") => {
    setToast({ message, tone });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2200);
  };
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem("wp-theme", theme); } catch { /* ignore */ }
  }, [theme]);
  const lastPost = useRef("");
  const firstFormatRun = useRef(true);

  useEffect(() => { fetchLive().then((r) => setLive(r)); }, []);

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

  // Picker list: search-filtered (debounced), grouped by series, and always
  // keeping the current selection visible so the select never goes blank.
  const debouncedQ = useDebouncedValue(q, 200);
  const groups = useMemo(() => {
    const s = debouncedQ.trim().toLowerCase();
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
  }, [pool, debouncedQ, selected]);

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
      showToast("Link copied to clipboard", "ok");
    } catch {
      try {
        const t = document.createElement("textarea");
        t.value = url;
        document.body.appendChild(t);
        t.select();
        document.execCommand("copy");
        document.body.removeChild(t);
        setCopied("Link copied");
        showToast("Link copied to clipboard", "ok");
      } catch {
        setCopied("Copy failed");
        showToast("Could not copy link", "err");
      }
    }
    setTimeout(() => setCopied(""), 1800);
  }

  if (error) return <Shell><p className="err">Could not load: {error}</p></Shell>;
  if (!ready || !selected) return <Shell><CardSkeleton rows={4} /></Shell>;
  if (!detail || detail.id !== selected.id) return <Shell><CardSkeleton rows={4} /></Shell>;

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
        <div className="head-actions">
          <button
            className="icon-btn"
            type="button"
            aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            onClick={() => {
              const next = theme === "dark" ? "light" : "dark";
              setTheme(next);
              showToast(next === "dark" ? "Dark mode" : "Light mode");
            }}
          >
            {theme === "dark" ? "☀" : "☾"}
          </button>
          <div className="seg">
            {["T20", "ODI"].map((f) => (
              <button key={f} className={format === f ? "on" : ""} onClick={() => setFormat(f)}>{f}</button>
            ))}
          </div>
        </div>
      </div>

      {FLAGS.LIVE_CARD && live && live.ok && live.live && live.match && (
        <LiveCard match={live.match} />
      )}

      <div className="tabs">
        <button className={tab === "match" ? "on" : ""} onClick={() => setTab("match")}>Match</button>
        <button className={tab === "set" ? "on" : ""} onClick={() => setTab("set")}>Set state</button>
        {FLAGS.FANTASY_LIVE && (
          <button className={tab === "fantasy" ? "on" : ""} onClick={() => setTab("fantasy")}>Fantasy XI</button>
        )}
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

      {FLAGS.FANTASY_LIVE && tab === "fantasy" && (
        <div className="tab-panel">
          <Suspense fallback={<CardSkeleton rows={5} />}>
            <Fantasy />
          </Suspense>
        </div>
      )}

      {RECORD_LIVE && tab === "record" && (
        <div className="tab-panel">
          <Suspense fallback={<CardSkeleton rows={3} />}>
            <Record />
          </Suspense>
        </div>
      )}

      {tab === "set" && (
        <div className="tab-panel">
          <Prob p={handP} />
          <div className="set-actions">
            {prevHandState && (
              <button
                className="link-btn"
                type="button"
                onClick={() => {
                  setRuns(prevHandState.runs);
                  setBalls(prevHandState.balls);
                  setWickets(prevHandState.wickets);
                  setTarget(prevHandState.target);
                  setPrevHandState(null);
                  showToast("Previous state restored", "ok");
                }}
              >
                Undo reset
              </button>
            )}
            <button
              className="link-btn"
              type="button"
              onClick={() => {
                setPrevHandState({ runs, balls, wickets, target });
                setRuns(60);
                setBalls(60);
                setWickets(3);
                setTarget(PAR_TARGET[format]);
                showToast("State reset (click Undo reset to revert)");
              }}
            >
              Reset
            </button>
          </div>
          <Slider label="Runs needed" value={runs} min={0} max={format === "T20" ? 200 : 350} onChange={setRuns} />
          <Slider label="Balls left" value={balls} min={1} max={format === "T20" ? 120 : 300} onChange={setBalls} />
          <Slider label="Wickets lost" value={wickets} min={0} max={9} onChange={setWickets} />
          <Slider label="Target" value={target} min={format === "T20" ? 100 : 150} max={format === "T20" ? 240 : 420} onChange={setTarget} />
          {runs > target && (
            <p className="field-hint">Runs needed ({runs}) is higher than the target ({target}).</p>
          )}
          {runs === 0 && (
            <p className="field-hint">Target already reached — chasing side wins.</p>
          )}
          <p className="muted small">Required rate {((runs * 6) / balls).toFixed(2)} · {balls} balls left</p>
        </div>
      )}
      <Toast message={toast?.message} tone={toast?.tone} />
    </Shell>
  );
}

function Shell({ children }) { return <main className="app">{children}</main>; }

// The live card covers both innings. In the first innings there is no target
// yet, so it shows the same projection and likely-total band as replay, and
// says plainly that the target is not set.
function LiveCard({ match }) {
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
      <div className="live-head"><span className="dot" /> LIVE · {match.format}</div>
      <div className="live-name">{match.name}</div>
      <div className={`tag ${first ? "tag-proj" : "tag-chase"}`}>
        {first
          ? `PROJECTION · ${match.battingTeam ? `${match.battingTeam} to win` : "batting side wins"}`
          : "CHASE · chasing side wins"}
      </div>
      <div className="live-prob">{pct == null ? "—" : pct}<span>%</span></div>
      <div className="bar"><div style={{ width: `${pct ?? 0}%` }} /></div>
      <div className="live-state">
        {match.score}/{match.wickets} after {match.overs} ov
        {first ? (
          <> · likely <b>{band ? `${band[0]}–${band[1]}` : "—"}</b> · target not yet set</>
        ) : (
          <> · need {match.runsRequired} off {ballsRemaining}</>
        )}
      </div>
      <div className="live-status">
        {match.status}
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

function oversToBalls(o) {
  const v = Number(o);
  if (!Number.isFinite(v) || v < 0) return 0;
  const whole = Math.floor(v);
  return whole * 6 + Math.min(Math.round((v - whole) * 10), 5);
}

function Prob({ p }) {
  const pct = p == null ? null : Math.round(p * 1000) / 10;
  const opp = pct == null ? null : Math.round((100 - pct) * 10) / 10;
  return (
    <>
      <div className="prob">{pct == null ? "—" : pct}<span>%</span></div>
      <div className="bar" role="img" aria-label={pct == null ? "Win probability" : `Win ${pct}%, defend ${opp}%`}>
        <div style={{ width: `${pct ?? 0}%` }}>{pct != null && pct >= 18 ? `${pct}%` : ""}</div>
        {opp != null && opp >= 18 && <span className="bar-opp">{opp}%</span>}
      </div>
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
  const lastX = Math.max(values.length - 1, 1);
  const pts = values.map((v, k) => `${(k / lastX) * w},${(1 - v) * h}`).join(" ");
  const area = `0,${h} ${pts} ${w},${h}`;
  const mx = (index / lastX) * w;
  const my = (1 - (values[index] ?? 0)) * h;
  return (
    <svg className="curve" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <line x1="0" y1={h / 2} x2={w} y2={h / 2} stroke="var(--line-strong)" strokeWidth="1" strokeDasharray="3 3" />
      <polygon points={area} fill="var(--accent)" opacity="0.09" />
      <polyline points={pts} fill="none" stroke="var(--accent)" strokeWidth="2.2" strokeLinejoin="round" />
      <line x1={mx} y1="0" x2={mx} y2={h} stroke="var(--subtle)" strokeWidth="1" strokeDasharray="2 3" />
      <circle cx={mx} cy={my} r="4" fill="var(--accent)" stroke="var(--card)" strokeWidth="1.5" />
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
