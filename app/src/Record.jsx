import React, { useEffect, useState } from "react";
import { fetchRecord } from "./live.js";

// The public record: every live call the app made, against what happened.
export default function Record() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    fetchRecord().then((r) => (r.ok ? setData(r) : setErr(r.reason)));
  }, []);

  if (err) return <p className="err">Could not load the record: {err}</p>;
  if (!data) return <p className="muted">Loading the record…</p>;

  const s = data.summary || {};
  const entries = data.entries || [];
  return (
    <>
      <div className="result-row">
        <span className="result win">
          {s.correct || 0} of {s.judged || 0} called right
        </span>
        <span className="muted small" style={{ margin: 0 }}>
          {s.pending || 0} pending
        </span>
      </div>
      {entries.length === 0 && (
        <p className="muted small">
          No calls recorded yet. The app writes one every time it shows a live India match, and the match is
          checked against the result afterwards.
        </p>
      )}
      <div className="xi">
        {entries.map((e) => (
          <div key={e.matchId} className="pick">
            <div className="pick-head">
              <span className="pick-name">{e.name}</span>
              {e.status === "resolved" ? (
                <span className={`chip ${e.correct ? "chip-c" : "chip-vc"}`}>
                  {e.correct === null ? "no result" : e.correct ? "right" : "wrong"}
                </span>
              ) : (
                <span className="chip">{e.status}</span>
              )}
            </div>
            <div className="pick-meta">
              <span>
                {e.lastTeam} {Math.round((e.lastProb || 0) * 100)}%
              </span>
              <span>{e.lastScore}/{e.lastWickets} ({e.lastOvers} ov)</span>
              {e.winner && <span className="pick-actual">winner: {e.winner}</span>}
            </div>
            <div className="pick-why">
              {e.samples} call{e.samples === 1 ? "" : "s"} during the match
              {e.firstProb != null ? ` · opened at ${Math.round(e.firstProb * 100)}%` : ""}
            </div>
          </div>
        ))}
      </div>
      <p className="muted small">
        A call counts as right when the side the app favoured at its last update won. Washed-out matches are
        listed but not judged.
      </p>
    </>
  );
}
