#!/usr/bin/env python3
"""Export recent chases for the static app as one JSON file per match.

public/data/matches/index.json   -> the picker list (id, format, date, team, target)
public/data/matches/<id>.json    -> that match's per-ball states

The browser loads the index once and a single match file on demand, so the
first paint stays light on mobile data.
"""
import json
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "public" / "data" / "matches"
PER_FORMAT = 30

df = pd.read_parquet(ROOT / "data" / "processed" / "chase_states.parquet",
                     columns=["match_key", "match_type", "date", "chasing_team", "target",
                              "total_balls", "competition", "ball", "score", "wickets",
                              "runs_required", "balls_remaining", "won"])
fi = pd.concat([pd.read_parquet(f) for f in sorted((ROOT / "data" / "processed").glob("first_innings_*.parquet"))],
               ignore_index=True)[["match_key", "ball", "score", "wickets", "balls_remaining", "final_total"]]
df["date"] = pd.to_datetime(df["date"])

OUT.mkdir(parents=True, exist_ok=True)
for old in OUT.glob("*.json"):
    old.unlink()

index = []
for fmt in ("T20", "ODI"):
    sub = df[df["match_type"] == fmt]
    recent = (sub.drop_duplicates("match_key").sort_values("date", ascending=False)
                 .head(PER_FORMAT * 3))
    kept = 0
    for _, m in recent.iterrows():
        rows = sub[sub["match_key"] == m["match_key"]].drop_duplicates("ball").sort_values("ball")
        if len(rows) < 30:
            continue
        first = fi[fi["match_key"] == m["match_key"]].drop_duplicates("ball").sort_values("ball")
        match = {
            "id": m["match_key"], "format": fmt, "date": str(m["date"].date()),
            "team": m["chasing_team"], "competition": (m["competition"] or "")[:48],
            "target": int(m["target"]), "totalBalls": int(m["total_balls"]),
            "won": bool(m["won"]),
            "firstInnings": {
                "score": first["score"].astype(int).tolist(),
                "wickets": first["wickets"].astype(int).tolist(),
                "ballsRemaining": first["balls_remaining"].astype(int).tolist(),
                "finalTotal": int(first["final_total"].iloc[0]) if len(first) else None,
            },
            "chase": {
                "score": rows["score"].astype(int).tolist(),
                "wickets": rows["wickets"].astype(int).tolist(),
                "ballsRemaining": rows["balls_remaining"].astype(int).tolist(),
            },
        }
        (OUT / f"{m['match_key']}.json").write_text(json.dumps(match, separators=(",", ":")))
        index.append({k: match[k] for k in ("id", "format", "date", "team", "target", "competition", "won")})
        kept += 1
        if kept >= PER_FORMAT:
            break

(OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")))
sizes = [p.stat().st_size for p in OUT.glob("*.json")]
print(len(index), "matches; index", (OUT / "index.json").stat().st_size,
      "bytes; per-match median", sorted(sizes)[len(sizes) // 2], "max", max(sizes))
