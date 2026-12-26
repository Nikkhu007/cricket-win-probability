"""Export fantasy XIs for the app: one JSON with the picked XI per recent match.

    python tools/export_fantasy.py --matches 40
"""
from __future__ import annotations

import argparse
import json
import os
import random
import sys

import pandas as pd

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from src import fantasy as F  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--matches", type=int, default=40)
    ap.add_argument("--out", default="public/data/fantasy.json")
    args = ap.parse_args()

    df = F.load(
        [
            "data/processed/players_t20.parquet",
            "data/processed/players_ipl.parquet",
            "data/processed/players_bbl.parquet",
        ]
    )
    stats = F.player_stats(df)
    roles = F.infer_roles(df)
    idx = F.index_players(df)
    vfac = F.venue_factors(df)
    pre = df[df["date"] < pd.Timestamp("2023-01-01")]
    role_base = {
        r: g[["bat_pts", "bowl_pts", "field_pts"]].mean().to_numpy()
        for r, g in pre.assign(role=pre["player"].map(roles)).groupby("role")
    }

    recent = (
        df[df["date"] >= pd.Timestamp("2023-01-01")]
        .groupby("match_id")
        .agg(date=("date", "first"), venue=("venue", "first"), comp=("competition", "first"))
        .sort_values("date")
        .tail(args.matches)
    )

    out = []
    rng = random.Random(11)
    for mid, meta in recent.iterrows():
        sub = df[df["match_id"] == mid]
        per = sub.groupby(["player", "team"], as_index=False).agg(
            points=("points", "sum"), bat_pos=("bat_pos", "min"), balls=("balls", "sum"),
            runs=("runs", "sum"), bowled_balls=("bowled_balls", "sum"),
            wickets=("wickets", "sum"), bowled_runs=("bowled_runs", "sum"),
        )
        if per["player"].nunique() < 22:
            continue
        actual = dict(zip(per["player"], per["points"]))
        teams = dict(zip(per["player"], per["team"]))
        venue = meta["venue"]
        proj = F.project_fast(idx, role_base, meta["date"], list(actual), roles, venue=venue, vfac=vfac)
        mroles = F.match_roles(list(actual), stats)
        prices = F.price_map(proj)
        xi = F.optimize(proj, teams, mroles, rng=rng, tries=60, prices=prices, budget=100.0)
        if not xi:
            continue
        by_proj = sorted(xi, key=lambda p: -proj[p])
        capt, vc = by_proj[0], by_proj[1]

        picks = []
        for p in sorted(xi, key=lambda p: -proj[p]):
            st = stats.get(p, {})
            hist = per[per["player"] == p].iloc[0]
            bat_avg = df[(df["player"] == p) & (df["date"] < meta["date"])].tail(10)
            bits = []
            role = mroles.get(p, "BAT")
            bits.append({"WK": "keeper", "BAT": "batter", "AR": "all-rounder", "BOWL": "bowler"}[role])
            if len(bat_avg):
                bits.append(f"{bat_avg['points'].mean():.0f} pts/innings in his last {len(bat_avg)}")
            if st.get("bowl_share", 0) > 0.3:
                bits.append(f"bowls in {st['bowl_share']*100:.0f}% of matches")
            if (p, venue) in vfac and vfac[(p, venue)] != 1.0:
                bits.append(f"venue factor {vfac[(p, venue)]:.2f}")
            if p == capt:
                bits.append("captain, 2x")
            elif p == vc:
                bits.append("vice-captain, 1.5x")
            picks.append(
                {
                    "player": p,
                    "team": teams[p],
                    "role": role,
                    "price": prices.get(p, 9.0),
                    "proj": round(proj[p], 1),
                    "actual": round(float(actual[p]), 1),
                    "captain": p == capt,
                    "vice": p == vc,
                    "why": ", ".join(bits),
                }
            )
        out.append(
            {
                "id": mid,
                "date": str(meta["date"])[:10],
                "venue": venue,
                "competition": meta["comp"],
                "teams": sorted(set(teams.values())),
                "picks": picks,
                "credits": round(sum(prices.get(p, 9.0) for p in xi), 1),
                "proj_total": round(sum(proj[p] for p in xi), 1),
                "actual_total": round(sum(actual[p] for p in xi), 1),
                "captain": capt,
                "vice_captain": vc,
            }
        )

    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w") as fh:
        json.dump({"generated": pd.Timestamp.utcnow().isoformat(), "matches": out}, fh)
    print(f"wrote {len(out)} fantasy matches -> {args.out} ({os.path.getsize(args.out)/1024:.0f} KB)")


if __name__ == "__main__":
    main()
