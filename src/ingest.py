#!/usr/bin/env python3
"""Download Cricsheet ball-by-ball data and build a chase-state dataset.

Cricsheet (https://cricsheet.org) publishes ball-by-ball JSON for men's and
women's internationals and major T20 leagues, under the Open Data Commons
Attribution License (ODC-By). Attribution is in the README.

Only the *chasing* innings is used: one row per delivery, describing the state
of the chase before that ball, with a match-level label (did the chasing team
win). Matches with no result, ties, DLS-revised targets and super overs are
dropped, so the label is always a clean win/loss for the side batting second.
"""
import argparse
import json
import urllib.request
import zipfile
from pathlib import Path

import pandas as pd

DATASETS = {
    "odis": "https://cricsheet.org/downloads/odis_json.zip",
    "t20s": "https://cricsheet.org/downloads/t20s_json.zip",
    "ipl": "https://cricsheet.org/downloads/ipl_json.zip",
    "bbl": "https://cricsheet.org/downloads/bbl_json.zip",
}

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
PROCESSED = ROOT / "data" / "processed"


def download(name, url, dest_dir):
    dest_dir.mkdir(parents=True, exist_ok=True)
    zpath = dest_dir / f"{name}.zip"
    if zpath.exists() and zpath.stat().st_size > 0:
        return zpath
    print(f"downloading {url}", flush=True)
    with urllib.request.urlopen(url, timeout=300) as r:
        data = r.read()
    zpath.write_bytes(data)
    return zpath


def unzip(zpath, out_dir):
    if out_dir.exists() and any(out_dir.glob("*.json")):
        return out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zpath) as z:
        z.extractall(out_dir)
    return out_dir


def chase_rows(match, match_key):
    """Return (rows, skip_reason). rows describe the chase before each ball."""
    info = match.get("info", {})
    outcome = info.get("outcome", {}) or {}
    if info.get("method"):            # DLS / revised target
        return [], "method"
    if not outcome or "winner" not in outcome:
        return [], "no_winner"        # tie, no result, abandoned
    innings = match.get("innings", [])
    if len(innings) != 2:
        return [], "innings_count"
    if any(i.get("super_over") for i in innings):
        return [], "super_over"
    second = innings[1]

    batting_first = innings[0].get("team")
    chasing = second.get("team")
    if not chasing or not batting_first or chasing == batting_first:
        return [], "teams"

    first_total = 0
    for over in innings[0].get("overs", []):
        for d in over.get("deliveries", []):
            first_total += d.get("runs", {}).get("total", 0)
    # Cricsheet writes `target` on the second innings as {"overs": n, "runs": r}.
    # A target whose overs differ from the match's overs means the innings was
    # revised (DLS or otherwise), so the chase is not a clean fixed-length one.
    tgt = second.get("target") or {}
    if isinstance(tgt, dict):
        if tgt.get("overs") and int(tgt["overs"]) != int(info.get("overs") or 0):
            return [], "revised_target"
        target = int(tgt.get("runs") or (first_total + 1))
    else:
        target = int(tgt or (first_total + 1))

    total_balls = int(info.get("overs", 0) or 0) * int(info.get("balls_per_over", 6) or 6)
    if total_balls <= 0:
        return [], "overs"

    won = 1 if outcome.get("winner") == chasing else 0
    meta = {
        "match_key": match_key,
        "match_type": info.get("match_type"),
        "gender": info.get("gender"),
        "date": (info.get("dates") or [None])[0],
        "venue": info.get("venue"),
        "city": info.get("city"),
        "competition": (info.get("event") or {}).get("name"),
        "chasing_team": chasing,
        "target": target,
        "total_balls": total_balls,
    }

    rows = []
    score = 0
    wickets = 0
    legal_balls = 0
    for over in second.get("overs", []):
        for d in over.get("deliveries", []):
            extras = d.get("extras", {}) or {}
            legal = not ("wides" in extras or "noballs" in extras)
            rows.append({
                **meta,
                "ball": legal_balls,          # legal balls bowled so far
                "score": score,
                "wickets": wickets,
                "runs_required": target - score,
                "balls_remaining": total_balls - legal_balls,
                "won": won,
            })
            score += d.get("runs", {}).get("total", 0)
            wickets += len(d.get("wickets", []) or [])
            if legal:
                legal_balls += 1
            if score >= target:
                break
        if score >= target:
            break
    return rows, None


def build(datasets):
    all_rows = []
    stats = {}
    for name in datasets:
        zpath = download(name, DATASETS[name], RAW)
        out = unzip(zpath, RAW / name)
        files = sorted(out.glob("*.json"))
        reasons = {}
        kept = 0
        for f in files:
            with open(f, "r", encoding="utf-8") as fh:
                match = json.load(fh)
            rows, why = chase_rows(match, f.stem)
            if why:
                reasons[why] = reasons.get(why, 0) + 1
                continue
            kept += 1
            all_rows.extend(rows)
        stats[name] = {"matches_on_disk": len(files), "matches_kept": kept,
                       "skipped": reasons}
        print(f"{name}: {len(files)} matches, kept {kept}, skipped {reasons}", flush=True)

    df = pd.DataFrame(all_rows)
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    PROCESSED.mkdir(parents=True, exist_ok=True)
    df.to_parquet(PROCESSED / "chase_states.parquet", index=False)
    with open(PROCESSED / "ingest_stats.json", "w") as fh:
        json.dump({"datasets": stats, "rows": int(len(df)),
                   "matches": int(df["match_key"].nunique())}, fh, indent=2)
    print(f"\n{len(df):,} delivery rows from {df['match_key'].nunique():,} matches")
    print(df.groupby("match_type").agg(matches=("match_key", "nunique"), rows=("won", "size")))
    return df


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--datasets", default="odis,t20s,ipl,bbl",
                    help="comma-separated subset of " + ",".join(DATASETS))
    args = ap.parse_args()
    build([d.strip() for d in args.datasets.split(",") if d.strip()])
