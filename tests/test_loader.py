"""Shaping tests for the Postgres loader (no database needed)."""
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from load_supabase import build_frames  # noqa: E402


def sample():
    rows = []
    for seq, (score, wickets) in enumerate([(0, 0), (6, 0), (12, 1)]):
        rows.append({"match_key": "m1", "match_type": "T20", "gender": "male",
                     "date": pd.Timestamp("2026-01-01"), "venue": "V", "city": "C",
                     "competition": "Comp", "chasing_team": "A", "target": 180,
                     "total_balls": 120, "ball": seq, "score": score, "wickets": wickets,
                     "runs_required": 180 - score, "balls_remaining": 120 - seq, "won": 1})
    return pd.DataFrame(rows)


def test_build_frames_splits_tables():
    matches, deliveries = build_frames(sample())
    assert len(matches) == 1 and len(deliveries) == 3
    m = matches.iloc[0]
    assert m["match_key"] == "m1" and m["chase_won"] == 1 and m["target"] == 180
    assert list(deliveries["seq"]) == [0, 1, 2]
    assert deliveries["runs_required"].tolist() == [180, 174, 168]
    assert set(deliveries.columns) == {"match_key", "seq", "ball", "score", "wickets",
                                       "runs_required", "balls_remaining"}
