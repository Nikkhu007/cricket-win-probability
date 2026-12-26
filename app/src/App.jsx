import React, { useEffect, useMemo, useState } from "react";
import { loadModels, lookup, lookupProjection, projectedRange } from "./wp.js";
import { fetchLive } from "./live.js";

const PAR_TARGET = { T20: 160, ODI: 280 };

export default function App() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const [matches, setMatches] = useState([]);
  const [detail, setDetail] = useState(null);
  const [live, setLive] = useState(null);
  const [format, setFormat] = useState("T20");
  const [tab, setTab] = useState("match");
  const [matchId, setMatchId] = useState(null);
  const [ball, setBall] = useState(0);

  const [runs, setRuns] = useState(60);
  const [balls, setBalls] = useState(60);
  const [wickets, setWickets] = useState(3);
  const [target, setTarget] = useState(PAR_TARGET.T20);

  useEffect(() => { fetchLive().then((r) => setLive(r)); }, []);

  useEffect(() => {
    loadModels("./")
      .then(() => fetch("./data/matches/index.json").then((r) => r.json()))
      .then((ms) => { setMatches(ms); setReady(true); })
      .catch((e) => setError(e.message));
  }, []);

  const pool = useMemo(() => matches.filter((m) => m.format === format), [matches, format]);
  const selected = useMemo(() => pool.find((m) => m.id === matchId) || pool[0] || null, [pool, matchId]);

  useEffect(() => {
    if (!selected) return;
    let alive = true;
    fetch(`./data/matches/${selected.id}.json`)
      .then((r) => r.json())
      .then((m) => {
        if (!alive) return;
        setDetail(m);
        setBall(m.firstInnings.score.length + m.chase.score.length - 1);
      })
      .catch((e) => setError(e.message));
    return () => { alive = false; };
  }, [selected?.id, format]);

  useEffect(() => {
    if (format === "T20") { setTarget(PAR_TARGET.T20); setBalls((b) => Math.min(b, 120)); }
    else { setTarget(PAR_TARGET.ODI); setBalls((b) => Math.min(b, 300)); }
  }, [format]);

  if (error) return <Shell><p className="err">Could not load: {error}</p></Shell>;
  if (!ready || !selected) return <Shell><p className="muted">Loading model…</p></Shell>;
  if (!detail || detail.id !== selected.id) return <Shell><p className="muted">Loading match…</p></Shell>;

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
        <div className="seg">
          {["T20", "ODI"].map((f) => (
            <button key={f} className={format === f ? "on" : ""} onClick={() => setFormat(f)}>{f}</button>
          ))}
        </div>
      </div>

      {live && live.ok && live.live && live.match && (
        <LiveCard match={live.match} />
      )}

      <div className="tabs">
        <button className={tab === "match" ? "on" : ""} onClick={() => setTab("match")}>Match</button>
        <button className={tab === "set" ? "on" : ""} onClick={() => setTab("set")}>Set state</button>
      </div>

      {tab === "match" && (
        <>
          <select className="picker" value={match.id} onChange={(e) => setMatchId(e.target.value)}>
            {pool.map((m) => (
              <option key={m.id} value={m.id}>
                {m.date} · {m.team} chase {m.target} · {m.competition || m.format}
              </option>
            ))}
          </select>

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
          <p className="muted small">
            {inFirst
              ? `Final total was ${match.firstInnings.finalTotal} · target ${match.target}`
              : `Chase result: ${match.won ? "won" : "lost"} · target ${match.target}`}
          </p>
        </>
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
      <div className="live-status">{match.status}</div>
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
  return (
    <>
      <div className="prob">{pct == null ? "—" : pct}<span>%</span></div>
      <div className="bar"><div style={{ width: `${pct ?? 0}%` }} /></div>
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
      <polyline points={pts} fill="none" stroke="#3b82f6" strokeWidth="2" />
      <line x1={mx} y1="0" x2={mx} y2={h} stroke="#64748b" strokeWidth="1" strokeDasharray="3 3" />
      <circle cx={mx} cy={my} r="3.5" fill="#22c55e" />
    </svg>
  );
}

function oversLabel(ballsBowled) { return `${Math.floor(ballsBowled / 6)}.${ballsBowled % 6}`; }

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
