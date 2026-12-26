#!/usr/bin/env python3
"""Build a first-innings dataset: state after each ball plus the final total.

The chase model only covers innings 2. To score a first innings we need the
distribution of final totals from the current state, so this dataset records,
for every ball of innings 1: score, wickets, balls remaining, the final total
that innings reached, and whether the side batting first won the match.

Same Cricsheet source and the same exclusions as src/ingest.py.
"""
import argparse
import json
from pathlib import Path

import pandas as pd

import zipfile

from ingest import DATASETS, download

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
PROCESSED = ROOT / "data" / "processed"


def first_innings_rows(match, match_key):
    info = match.get("info", {})
    outcome = info.get("outcome", {}) or {}
    if info.get("method") or not outcome or "winner" not in outcome:
        return [], "no_clean_result"
    innings = match.get("innings", [])
    if len(innings) != 2 or any(i.get("super_over") for i in innings):
        return [], "structure"
    first, second = innings
    tgt = second.get("target") or {}
    if isinstance(tgt, dict) and tgt.get("overs") and int(tgt["overs"]) != int(info.get("overs") or 0):
        return [], "revised_target"

    total_balls = int(info.get("overs", 0) or 0) * int(info.get("balls_per_over", 6) or 6)
    if total_balls <= 0:
        return [], "overs"

    batting_first = first.get("team")
    final_total = sum(d.get("runs", {}).get("total", 0)
                      for o in first.get("overs", []) for d in o.get("deliveries", []))
    won = 1 if outcome.get("winner") == batting_first else 0
    meta = {"match_key": match_key, "match_type": info.get("match_type"),
            "date": (info.get("dates") or [None])[0], "batting_team": batting_first,
            "final_total": final_total, "won": won, "total_balls": total_balls}

    rows, score, wickets, legal = [], 0, 0, 0
    for over in first.get("overs", []):
        for d in over.get("deliveries", []):
            extras = d.get("extras", {}) or {}
            legal_ball = not ("wides" in extras or "noballs" in extras)
            rows.append({**meta, "ball": legal, "score": score, "wickets": wickets,
                         "balls_remaining": total_balls - legal})
            score += d.get("runs", {}).get("total", 0)
            wickets += len(d.get("wickets", []) or [])
            if legal_ball:
                legal += 1
    return rows, None


def build(datasets, skip_extract=False, offset=0, limit=None):
    """Read matches straight out of the Cricsheet zip.

    Reading from the zip avoids extracting thousands of small files onto a slow
    network filesystem, which is what made the earlier version crawl.
    """
    all_rows, stats = [], {}
    for name in datasets:
        zpath = download(name, DATASETS[name], RAW)
        kept, reasons = 0, {}
        with zipfile.ZipFile(zpath) as z:
            names = sorted(n for n in z.namelist() if n.endswith(".json"))
            if limit:
                names = names[offset:offset + limit]
            for entry in names:
                match = json.loads(z.read(entry))
                rows, why = first_innings_rows(match, Path(entry).stem)
                if why:
                    reasons[why] = reasons.get(why, 0) + 1
                    continue
                kept += 1
                all_rows.extend(rows)
        stats[name] = {"matches": len(names), "kept": kept, "skipped": reasons}
        print(f"{name}: {len(names)} matches, kept {kept}", flush=True)

    df = pd.DataFrame(all_rows)
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    PROCESSED.mkdir(parents=True, exist_ok=True)
    suffix = f"_{offset}_{offset + (limit or 0)}" if limit else ""
    out_path = PROCESSED / f"first_innings_{'_'.join(datasets)}{suffix}.parquet"
    df.to_parquet(out_path, index=False)
    print(f"{len(df):,} first-innings balls from {df['match_key'].nunique():,} matches -> {out_path.name}")
    return df


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--datasets", default="odis,t20s,ipl,bbl")
    ap.add_argument("--skip-extract", action="store_true")
    ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--limit", type=int, default=None)
    args = ap.parse_args()
    build([d.strip() for d in args.datasets.split(",") if d.strip()],
          args.skip_extract, args.offset, args.limit)
