import React, { useEffect, useMemo, useState } from "react";
import { useDebouncedValue } from "./useDebouncedValue.js";
import { CardSkeleton } from "./Skeleton.jsx";

// Fantasy XI: the optimizer's picks for a recent match, with the reason each
// player is in, the credit cost and, in replay, what they actually scored.
// Render the XI to a PNG so it can be posted or sent. Drawn by hand on a canvas
// rather than a screenshot, so it works from any browser and stays legible.
function shareCard(match) {
  const W = 720;
  const rowH = 42;
  const H = 210 + match.picks.length * rowH;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = "#0b1220";
  g.fillRect(0, 0, W, H);
  g.fillStyle = "#1d4ed8";
  g.fillRect(0, 0, W, 8);
  g.fillStyle = "#e6edf7";
  g.font = "bold 30px system-ui, sans-serif";
  g.fillText("Fantasy XI", 36, 62);
  g.font = "20px system-ui, sans-serif";
  g.fillStyle = "#8fa3c0";
  g.fillText(`${match.teams.join(" v ")} · ${match.date}`, 36, 96);
  g.fillText(`${match.competition || "T20"} · ${match.venue}`, 36, 124);
  g.fillStyle = "#fbbf24";
  g.font = "bold 22px system-ui, sans-serif";
  g.fillText(`${match.credits} credits · projected ${match.proj_total}`, 36, 160);
  let y = 196;
  match.picks.forEach((p) => {
    g.fillStyle = p.captain ? "#b45309" : p.vice ? "#14532d" : "#111a2c";
    g.fillRect(28, y - 24, W - 56, rowH - 8);
    g.fillStyle = "#e6edf7";
    g.font = "bold 19px system-ui, sans-serif";
    g.fillText(p.player.slice(0, 24), 44, y);
    g.fillStyle = "#8fa3c0";
    g.font = "17px system-ui, sans-serif";
    g.fillText(`${p.role}${p.captain ? " · C" : p.vice ? " · VC" : ""}`, 360, y);
    g.fillText(`${p.price}`, 500, y);
    g.fillText(`${p.proj} proj`, 560, y);
    y += rowH;
  });
  g.fillStyle = "#6b7f9c";
  g.font = "16px system-ui, sans-serif";
  g.fillText("cricket-win-probability-dyk.pages.dev", 36, H - 18);
  c.toBlob((blob) => {
    if (!blob) return;
    const file = new File([blob], `fantasy-xi-${match.id}.png`, { type: "image/png" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: "Fantasy XI" }).catch(() => {});
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }, "image/png");
}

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

  const debouncedQ = useDebouncedValue(q, 200);
  const pool = useMemo(() => {
    if (!data) return [];
    const s = debouncedQ.trim().toLowerCase();
    return data.filter(
      (m) => !s || `${m.teams.join(" ")} ${m.competition} ${m.venue} ${m.date}`.toLowerCase().includes(s)
    );
  }, [data, debouncedQ]);

  if (err) return <p className="err">Could not load fantasy data: {err}</p>;
  if (!data) return <CardSkeleton rows={5} />;
  if (!data.length) return <div className="empty">No fantasy XIs available yet.</div>;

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
        <button className="link-btn" onClick={() => shareCard(match)}>Share card</button>
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        projected {match.proj_total}
      </p>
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
