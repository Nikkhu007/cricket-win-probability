"""Feature engineering for chase win probability.

A "state" is everything a live scoreboard shows: runs scored by the chasing
side, wickets lost, balls bowled and the target. Everything the model sees is
derived from that, so the same code builds training rows and API requests.
"""
import numpy as np
import pandas as pd

FEATURES = [
    "runs_required",
    "balls_remaining",
    "wickets_remaining",
    "required_run_rate",
    "current_run_rate",
    "rate_gap",
    "balls_remaining_frac",
    "wickets_remaining_frac",
    "log_runs_required",
    "log_balls_remaining",
    "runs_required_per_wicket",
    "balls_per_wicket_left",
    "target",
    "is_t20",
]

# The six core scoreboard features used by the shipped degree-2 logistic model.
CORE_FEATURES = [
    "runs_required",
    "balls_remaining",
    "wickets_remaining",
    "required_run_rate",
    "current_run_rate",
    "rate_gap",
]


def state_features(match_type, score, wickets, balls_bowled, target, total_balls):
    """Build one feature row from a live scoreboard state."""
    score = float(score)
    wickets = float(min(max(wickets, 0), 10))
    balls_bowled = float(balls_bowled)
    balls_remaining = max(total_balls - balls_bowled, 1.0)
    runs_required = max(target - score, 0.0)
    wickets_remaining = 10.0 - wickets
    required_run_rate = runs_required * 6.0 / balls_remaining
    current_run_rate = score * 6.0 / max(balls_bowled, 1.0)
    row = {
        "runs_required": runs_required,
        "balls_remaining": balls_remaining,
        "wickets_remaining": wickets_remaining,
        "required_run_rate": required_run_rate,
        "current_run_rate": current_run_rate,
        "rate_gap": required_run_rate - current_run_rate,
        "balls_remaining_frac": balls_remaining / total_balls,
        "wickets_remaining_frac": wickets_remaining / 10.0,
        "log_runs_required": np.log1p(runs_required),
        "log_balls_remaining": np.log1p(balls_remaining),
        "runs_required_per_wicket": runs_required / max(wickets_remaining, 1.0),
        "balls_per_wicket_left": balls_remaining / max(wickets_remaining, 1.0),
        "target": float(target),
        "is_t20": 1.0 if match_type == "T20" else 0.0,
    }
    return row


def add_features(df):
    """Vectorised version of state_features over a DataFrame of chase rows."""
    out = df.copy()
    out["wickets_remaining"] = 10 - out["wickets"].clip(0, 10)
    balls_bowled = (out["total_balls"] - out["balls_remaining"]).clip(lower=1)
    out["required_run_rate"] = out["runs_required"] * 6 / out["balls_remaining"].clip(lower=1)
    out["current_run_rate"] = out["score"] * 6 / balls_bowled
    out["rate_gap"] = out["required_run_rate"] - out["current_run_rate"]
    out["balls_remaining_frac"] = out["balls_remaining"] / out["total_balls"]
    out["wickets_remaining_frac"] = out["wickets_remaining"] / 10
    out["log_runs_required"] = np.log1p(out["runs_required"].clip(lower=0))
    out["log_balls_remaining"] = np.log1p(out["balls_remaining"])
    out["runs_required_per_wicket"] = out["runs_required"] / out["wickets_remaining"].clip(lower=1)
    out["balls_per_wicket_left"] = out["balls_remaining"] / out["wickets_remaining"].clip(lower=1)
    out["is_t20"] = (out["match_type"] == "T20").astype(float)
    return out
