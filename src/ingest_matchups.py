"""Batter vs bowler head-to-head aggregates from Cricsheet ball-by-ball JSON.

One row per (batter, bowler) pair: balls faced, runs scored off him, times the
bowler dismissed the batter, and how many matches they have met in.

    python src/ingest_matchups.py --src data/t20s_json --out data/processed/h2h_t20.jsonl --workers 4
    python src/ingest_matchups.py --finalize --out data/processed/h2h_t20.jsonl
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor

import pandas as pd

BOWLER_CREDIT = {"bowled", "lbw", "stumped", "hit wicket", "caught and bowled"}


def parse_match(path):
    with open(path) as fh:
        d = json.load(fh)
    mid = os.path.basename(path).replace(".json", "")
    date = ((d.get("info") or {}).get("dates") or [""])[0]
    acc = defaultdict(lambda: [0, 0, 0])
    rows = []
    for inn in d.get("innings", []):
        for over in inn.get("overs", []):
            for dl in over.get("deliveries", []):
                bat, bowl = dl.get("batter"), dl.get("bowler")
                if not bat or not bowl:
                    continue
                runs = dl.get("runs", {}) or {}
                extras = dl.get("extras", {}) or {}
                wide = extras.get("wides", 0) or 0
                noball = extras.get("noballs", 0) or 0
                legal = not (wide or noball)
                dismissed = 0
                for w in dl.get("wickets", []) or []:
                    kind = w.get("kind", "")
                    out = w.get("player_out")
                    if out == bat and (kind in BOWLER_CREDIT or kind in ("caught", "run out")):
                        # credit a dismissal to the pair either way: it is still
                        # the matchup outcome the batter lost
                        dismissed = 1
                a = acc[(bat, bowl)]
                a[0] += 1 if legal else 0
                a[1] += runs.get("batter", 0) or 0
                a[2] += dismissed
    return [[b, w, v[0], v[1], v[2], mid, date] for (b, w), v in acc.items()]


def worker(path):
    try:
        return parse_match(path)
    except Exception as exc:  # a broken file must not stop the sweep
        print(f"skip {os.path.basename(path)}: {exc}", file=sys.stderr)
        return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="")
    ap.add_argument("--out", required=True)
    ap.add_argument("--workers", type=int, default=1)
    ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--finalize", action="store_true")
    args = ap.parse_args()

    if args.finalize:
        rows = []
        for path in glob.glob(args.out + ".parts/*.json"):
            with open(path) as fh:
                for bat, bowl, balls, runs, out, mid, date in json.load(fh):
                    rows.append(
                        {"batter": bat, "bowler": bowl, "balls": balls, "runs": runs,
                         "outs": out, "match_id": mid, "date": date}
                    )
        df = pd.DataFrame(rows)
        out_path = args.out.replace(".jsonl", ".parquet")
        df.to_parquet(out_path, index=False)
        print(f"finalized {len(df):,} pairs -> {out_path}")
        return

    files = sorted(glob.glob(os.path.join(args.src, "*.json")))
    files = files[args.offset : (args.offset + args.limit) if args.limit else None]
    parts = os.path.join(args.out + ".parts")
    os.makedirs(parts, exist_ok=True)
    rows = []
    if args.workers > 1:
        with ProcessPoolExecutor(max_workers=args.workers) as ex:
            for res in ex.map(worker, files, chunksize=40):
                rows.extend(res)
    else:
        for f in files:
            rows.extend(worker(f))
    tag = f"{args.offset:06d}-{len(files)}"
    with open(os.path.join(parts, f"part-{tag}.json"), "w") as fh:
        json.dump(rows, fh)
    print(f"{len(files)} matches -> {len(rows):,} deliveries ({tag})")


if __name__ == "__main__":
    main()
