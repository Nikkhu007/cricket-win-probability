#!/usr/bin/env python3
"""Load the Cricsheet chase dataset into Supabase Postgres.

    export DATABASE_URL="postgresql://postgres:PASSWORD@db.<ref>.supabase.co:5432/postgres"
    psql "$DATABASE_URL" -f db/schema.sql      # once
    python src/load_supabase.py

The connection string is read from the environment and never written to disk.
Use the direct Postgres connection string (Project settings -> Database), not
the anon key: this needs table write access.
"""
import argparse
import os
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
PROCESSED = ROOT / "data" / "processed"

MATCH_COLS = ["match_key", "match_type", "gender", "date", "venue", "city",
              "competition", "chasing_team", "target", "total_balls", "won"]
DELIVERY_COLS = ["match_key", "seq", "ball", "score", "wickets",
                 "runs_required", "balls_remaining"]


def database_url():
    url = os.environ.get("DATABASE_URL") or os.environ.get("SUPABASE_DB_URL")
    if not url:
        sys.exit("set DATABASE_URL to your Supabase Postgres connection string")
    return url


def build_frames(df: pd.DataFrame):
    """Split the parquet into the matches and deliveries tables."""
    df = df.copy()
    df["seq"] = df.groupby("match_key", observed=True).cumcount()
    matches = (df.groupby("match_key", observed=True)
                 .agg(match_type=("match_type", "first"),
                      gender=("gender", "first"),
                      match_date=("date", "first"),
                      venue=("venue", "first"),
                      city=("city", "first"),
                      competition=("competition", "first"),
                      chasing_team=("chasing_team", "first"),
                      target=("target", "first"),
                      total_balls=("total_balls", "first"),
                      chase_won=("won", "first"))
                 .reset_index())
    matches["source"] = "cricsheet"
    deliveries = df[DELIVERY_COLS]
    return matches, deliveries


def load(df, url, batch=200_000):
    import psycopg

    matches, deliveries = build_frames(df)
    with psycopg.connect(url) as conn:
        with conn.cursor() as cur:
            cur.execute("truncate table deliveries, matches")
            with cur.copy(
                "copy matches (match_key, match_type, gender, match_date, venue, city, "
                "competition, chasing_team, target, total_balls, chase_won, source) from stdin"
            ) as copy:
                for row in matches[["match_key", "match_type", "gender", "match_date", "venue",
                                    "city", "competition", "chasing_team", "target",
                                    "total_balls", "chase_won", "source"]].itertuples(index=False):
                    copy.write_row(row)
            total = 0
            for start in range(0, len(deliveries), batch):
                chunk = deliveries.iloc[start:start + batch]
                with cur.copy(
                    "copy deliveries (match_key, seq, ball, score, wickets, runs_required, "
                    "balls_remaining) from stdin"
                ) as copy:
                    for row in chunk.itertuples(index=False):
                        copy.write_row(row)
                total += len(chunk)
                print(f"  deliveries: {total:,}/{len(deliveries):,}", flush=True)
        conn.commit()
    print(f"loaded {len(matches):,} matches and {total:,} deliveries")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--parquet", default=str(PROCESSED / "chase_states.parquet"))
    args = ap.parse_args()
    url = database_url()
    df = pd.read_parquet(args.parquet)
    print(f"{len(df):,} rows from {df['match_key'].nunique():,} matches")
    load(df, url)


if __name__ == "__main__":
    main()
