import React, { useEffect, useMemo, useState } from "react";

// Fantasy XI: the optimizer's picks for a recent match, with the reason each
// player is in, the credit cost and, in replay, what they actually scored.
export default function Fantasy() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [id, setId] = useState(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    fetch("./data/fantasy.json")
      .then((r) => r.json())
      .then((d) => {
        setData(d.matches || []);
        if (d.matches && d.matches.length) setId(d.matches[d.matches.length - 1].id);
      })
      .catch((e) => setErr(e.message));
  }, []);

  const pool = useMemo(() => {
    if (!data) return [];
    const s = q.trim().toLowerCase();
    return data.filter(
      (m) => !s || `${m.teams.join(" ")} ${m.competition} ${m.venue} ${m.date}`.toLowerCase().includes(s)
    );
  }, [data, q]);

  if (err) return <p className="err">Could not load fantasy data: {err}</p>;
  if (!data) return <p className="muted">Loading the XI…</p>;
  if (!data.length) return <p className="muted">No fantasy XIs yet.</p>;

  const match = data.find((m) => m.id === id) || pool[0] || data[data.length - 1];
  const beaten = match.actual_total != null;

  return (
    <>
      <input
        className="search"
        type="search"
        placeholder="Search team, series or venue"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <select className="picker" value={match.id} onChange={(e) => setId(e.target.value)}>
        {pool.map((m) => (
          <option key={m.id} value={m.id}>
            {m.date} · {m.teams.join(" v ")}
          </option>
        ))}
      </select>

      <div className="result-row">
        <span className="result win">XI · {match.credits} credits</span>
        <span className="muted small" style={{ margin: 0 }}>
          projected {match.proj_total}
        </span>
      </div>
      <p className="muted small" style={{ marginTop: 4 }}>
        {match.competition || "T20"} · {match.venue}
      </p>

      <div className="xi">
        {match.picks.map((p) => (
          <div key={p.player} className={`pick ${p.captain ? "cap" : p.vice ? "vc" : ""}`}>
            <div className="pick-head">
              <span className="pick-name">{p.player}</span>
              <span className={`chip chip-${p.role.toLowerCase()}`}>{p.role}</span>
              {p.captain && <span className="chip chip-c">C</span>}
              {p.vice && <span className="chip chip-vc">VC</span>}
              <span className="pick-price">{p.price}</span>
            </div>
            <div className="pick-meta">
              <span>{p.team}</span>
              <span className="pick-proj">{p.proj} proj</span>
              {beaten && <span className="pick-actual">{p.actual} actual</span>}
            </div>
            <div className="pick-why">{p.why}</div>
          </div>
        ))}
      </div>

      {beaten && (
        <p className="muted small">
          This XI actually scored <b>{match.actual_total}</b> ({match.picks.filter((p) => p.captain)[0]?.player} as captain,
          2x). The projection said {match.proj_total}.
        </p>
      )}
      <p className="muted small">
        Dream11 T20 scoring, wickets 30, no lbw bonus, highest milestone only. Prices are a proxy from projected points, not
        real Dream11 prices, so treat the credit total as indicative.
      </p>
    </>
  );
}
