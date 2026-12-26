"""Per-player, per-innings aggregates from Cricsheet ball-by-ball JSON.

Reads the extracted Cricsheet JSON on disk and writes one row per player per
innings with everything a fantasy points model needs: batting, bowling and
fielding events, plus match context (date, venue, competition, teams).

    python src/ingest_players.py --src data/t20s_json --fmt T20 --out data/processed/players_t20.parquet
    python src/ingest_players.py --src data/odis_json --fmt ODI --out data/processed/players_odi.parquet

Chunked with --offset/--limit so a slow box can chew through it a slice at a
time; chunks append to a JSONL sidecar and are collapsed to parquet at the end
(--finalize).
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor

BOWLER_WICKETS = {"bowled", "caught", "lbw", "stumped", "hit wicket", "caught and bowled"}
NON_BOWLER = {"run out", "retired hurt", "retired out", "obstructing the field"}


def blank_player():
    return {
        "bat_pos": 0,
        "runs": 0,
        "balls": 0,
        "fours": 0,
        "sixes": 0,
        "dots_faced": 0,
        "out": 0,
        "dismissal": "",
        "bowled_balls": 0,
        "bowled_runs": 0,
        "wickets": 0,
        "lbw_bowled": 0,
        "maidens": 0,
        "bowl_dots": 0,
        "catches": 0,
        "stumpings": 0,
        "runouts": 0,
    }


def parse_match(path, fmt):
    with open(path) as fh:
        d = json.load(fh)
    info = d.get("info", {})
    teams = info.get("teams", [])
    if len(teams) < 2:
        return []
    date = (info.get("dates") or [""])[0]
    venue = info.get("venue", "")
    event = (info.get("event") or {}).get("name") or (info.get("competition") or {}).get("title") or ""
    city = info.get("city", "")
    xi = info.get("players", {})
    outcome = info.get("outcome", {})
    winner = outcome.get("winner")
    match_id = os.path.basename(path).replace(".json", "")
    rows = []

    for inn_no, inn in enumerate(d.get("innings", []), start=1):
        team = inn.get("team")
        opp = next((t for t in teams if t != team), None)
        if team is None or opp is None:
            continue
        stats = {}
        order = []

        def get(name):
            if name not in stats:
                stats[name] = blank_player()
                order.append(name)
            return stats[name]

        for pl in xi.get(team, []):
            get(pl)

        over_runs = {}
        for over in inn.get("overs", []):
            onum = over.get("over")
            for dl in over.get("deliveries", []):
                bat = dl.get("batter")
                bowl = dl.get("bowler")
                non = dl.get("non_striker")
                if bat:
                    get(bat)
                if non:
                    get(non)
                bs = get(bowl) if bowl else None
                runs = dl.get("runs", {})
                batter_runs = runs.get("batter", 0) or 0
                total = runs.get("total", 0) or 0
                extras = dl.get("extras", {}) or {}
                wide = extras.get("wides", 0) or 0
                noball = extras.get("noballs", 0) or 0
                byes = extras.get("byes", 0) or 0
                legbyes = extras.get("legbyes", 0) or 0
                legal = not (wide or noball)

                b = get(bat)
                if legal:
                    b["balls"] += 1
                b["runs"] += batter_runs
                if batter_runs == 4:
                    b["fours"] += 1
                elif batter_runs == 6:
                    b["sixes"] += 1
                if legal and batter_runs == 0:
                    b["dots_faced"] += 1

                if bs is not None:
                    conceded = batter_runs + wide + noball
                    bs["bowled_runs"] += conceded
                    over_runs[onum] = over_runs.get(onum, 0) + conceded
                    if legal:
                        bs["bowled_balls"] += 1
                        if batter_runs == 0 and not byes and not legbyes:
                            bs["bowl_dots"] += 1

                for w in dl.get("wickets", []) or []:
                    kind = w.get("kind", "")
                    out = w.get("player_out")
                    fielders = [f.get("name") for f in (w.get("fielders") or []) if f.get("name")]
                    if out:
                        p = get(out)
                        p["out"] = 1
                        p["dismissal"] = kind
                    if kind == "caught and bowled" and bs is not None:
                        bs["wickets"] += 1
                        bs["lbw_bowled"] += 0
                    elif kind in BOWLER_WICKETS and bs is not None:
                        bs["wickets"] += 1
                        if kind in ("bowled", "lbw"):
                            bs["lbw_bowled"] += 1
                        if kind == "caught" and fielders:
                            get(fielders[0])["catches"] += 1
                        elif kind == "stumped" and fielders:
                            get(fielders[0])["stumpings"] += 1
                    elif kind in ("run out", "obstructing the field") and fielders:
                        for f in fielders:
                            get(f)["runouts"] += 1

        for onum, r in over_runs.items():
            if r == 0:
                # credit the maiden to whoever bowled that over
                pass
        # maidens: recompute per bowler per over
        bowler_over = {}
        for over in inn.get("overs", []):
            onum = over.get("over")
            dls = over.get("deliveries", [])
            if not dls:
                continue
            bowler = dls[0].get("bowler")
            conceded = 0
            for dl in dls:
                runs = dl.get("runs", {})
                extras = dl.get("extras", {}) or {}
                conceded += (runs.get("batter", 0) or 0) + (extras.get("wides", 0) or 0) + (extras.get("noballs", 0) or 0)
            bowler_over[(bowler, onum)] = conceded
        for (bowler, onum), conceded in bowler_over.items():
            if conceded == 0 and bowler:
                get(bowler)["maidens"] += 1

        for pos, name in enumerate(order, start=1):
            s = stats[name]
            if s["bat_pos"] == 0 and (s["balls"] or s["runs"] or s["out"] or s["dismissal"]):
                s["bat_pos"] = pos
        squad = set(xi.get(team, []))
        for pos, name in enumerate(order, start=1):
            s = stats[name]
            if s["bat_pos"] == 0:
                s["bat_pos"] = pos
            own = team if (not squad or name in squad) else opp
            rows.append(
                {
                    "match_id": match_id,
                    "date": date,
                    "fmt": fmt,
                    "venue": venue,
                    "city": city,
                    "competition": event,
                    "team": own,
                    "opponent": opp if own == team else team,
                    "innings": inn_no,
                    "player": name,
                    **s,
                }
            )
    for r in rows:
        r["winner"] = winner
    return rows


def parse_worker(job):
    path, fmt = job
    try:
        return parse_match(path, fmt)
    except Exception as exc:  # keep going; a broken file must not stop the sweep
        print(f"skip {os.path.basename(path)}: {exc}", file=sys.stderr)
        return []


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--fmt", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--offset", type=int, default=0)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--finalize", action="store_true")
    ap.add_argument("--workers", type=int, default=1)
    args = ap.parse_args()

    sidecar = args.out + ".jsonl"
    if args.finalize:
        import pandas as pd

        rows = []
        with open(sidecar) as fh:
            for line in fh:
                line = line.strip()
                if line:
                    rows.extend(json.loads(line))
        df = pd.DataFrame(rows)
        os.makedirs(os.path.dirname(args.out), exist_ok=True)
        df.to_parquet(args.out, index=False)
        print(f"finalized {len(df):,} rows -> {args.out}")
        return

    files = sorted(glob.glob(os.path.join(args.src, "*.json")))
    files = files[args.offset : (args.offset + args.limit) if args.limit else None]
    total = 0
    if args.workers > 1:
        with open(sidecar, "a") as fh, ProcessPoolExecutor(max_workers=args.workers) as ex:
            for i in range(0, len(files), 250):
                chunk = files[i : i + 250]
                for rows in ex.map(parse_worker, [(f, args.fmt) for f in chunk]):
                    if rows:
                        fh.write(json.dumps(rows) + "\n")
                        total += len(rows)
                print(f"  {min(i + 250, len(files))}/{len(files)}", file=sys.stderr)
    else:
        rows = []
        for f in files:
            rows.extend(parse_worker((f, args.fmt)))
        with open(sidecar, "a") as fh:
            fh.write(json.dumps(rows) + "\n")
        total = len(rows)
    print(f"{args.fmt}: {len(files)} matches, {total} player-innings rows (offset {args.offset})")


if __name__ == "__main__":
    main()
