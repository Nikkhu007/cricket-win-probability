#!/usr/bin/env python3
"""Export the Python win-probability models as browser-loadable lookup tables.

The model's current-run-rate feature needs the target (score = target - runs
required), so the table carries a coarse target axis too: without it the table
drifts badly on unusual targets.

Axes (nearest-neighbour lookup in the browser):
  target          T20 100..240 step 20, ODI 150..420 step 20
  runs required   0..max step 4
  balls remaining 1..total_balls, every ball
  wickets         0..9

Probabilities are clipped to [0.01, 0.99] and stored as uint8 (p*255), then
gzipped; the browser inflates with DecompressionStream.

Layout: index = (((t_idx * n_runs) + r_idx) * n_balls + (balls_remaining-1)) * 10 + wickets
"""
import gzip
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from features import CORE_FEATURES  # noqa: E402

MODELS = ROOT / "models"
OUT = ROOT / "public" / "data"

RUN_STEP = 4
WICKETS = 10
FORMATS = {
    "T20": {"max_runs": 220, "balls": 120, "targets": list(range(100, 301, 20))},
    "ODI": {"max_runs": 400, "balls": 300, "targets": list(range(150, 421, 20))},
}


def build(fmt, cfg):
    bundle = joblib.load(MODELS / f"wp_{fmt.lower()}.joblib")
    model = bundle["model"]
    calibrator = bundle.get("calibrator")
    input_features = bundle.get("input_features", CORE_FEATURES)
    total_balls, max_runs = cfg["balls"], cfg["max_runs"]
    runs = np.arange(0, max_runs + 1, RUN_STEP, dtype=np.float32)
    balls = np.arange(1, total_balls + 1, dtype=np.float32)
    wickets = np.arange(0, WICKETS, dtype=np.float32)

    out = np.empty((len(cfg["targets"]), len(runs), len(balls), WICKETS), dtype=np.uint8)
    for ti, target in enumerate(cfg["targets"]):
        R, B, W = np.meshgrid(runs, balls, wickets, indexing="ij")
        rr, br, wk = R.ravel(), B.ravel(), W.ravel()
        score = np.maximum(target - rr, 0.0)
        bowled = np.maximum(total_balls - br, 1.0)
        wrem = 10.0 - wk
        rrr = rr * 6.0 / np.maximum(br, 1.0)
        crr = score * 6.0 / bowled
        cols = {
            "runs_required": rr,
            "balls_remaining": br,
            "wickets_remaining": wrem,
            "required_run_rate": rrr,
            "current_run_rate": crr,
            "rate_gap": rrr - crr,
            "balls_remaining_frac": br / total_balls,
            "wickets_remaining_frac": wrem / 10.0,
            "log_runs_required": np.log1p(rr),
            "log_balls_remaining": np.log1p(br),
            "runs_required_per_wicket": rr / np.maximum(wrem, 1.0),
            "balls_per_wicket_left": br / np.maximum(wrem, 1.0),
            "target": np.full_like(rr, target),
            "is_t20": np.full_like(rr, 1.0 if fmt == "T20" else 0.0),
        }
        X = np.column_stack([cols[f] for f in input_features]).astype(np.float32)
        raw_p = model.predict_proba(X)[:, 1]
        cal_p = calibrator.predict(raw_p) if calibrator is not None else raw_p
        p = np.clip(cal_p, 0.01, 0.99)
        out[ti] = np.rint(p.reshape(len(runs), len(balls), WICKETS) * 255).astype(np.uint8)

    raw = out.tobytes()
    gz = gzip.compress(raw, 9)
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / f"wp_{fmt.lower()}.bin.gz").write_bytes(gz)
    meta = {
        "format": fmt, "balls": total_balls, "max_runs": max_runs, "run_step": RUN_STEP,
        "targets": cfg["targets"], "wickets": WICKETS,
        "shape": list(out.shape), "cells": int(out.size),
        "raw_bytes": len(raw), "gz_bytes": len(gz),
        "layout": "(((t_idx*n_runs)+r_idx)*n_balls+(balls_remaining-1))*10+wickets",
    }
    print(fmt, {k: meta[k] for k in ("cells", "raw_bytes", "gz_bytes")})
    return meta


if __name__ == "__main__":
    # Optional format arguments let one table be rebuilt without the other.
    wanted = [a for a in sys.argv[1:] if a in FORMATS] or list(FORMATS)
    mpath = OUT / "manifest.json"
    manifest = json.loads(mpath.read_text()) if mpath.exists() else {}
    prev = {t["format"]: t for t in manifest.get("tables", [])}
    for fmt in wanted:
        prev[fmt] = build(fmt, FORMATS[fmt])
    metas = [prev[f] for f in FORMATS if f in prev]
    manifest["tables"] = metas
    manifest["build"] = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    mpath.write_text(json.dumps(manifest, indent=2))
    print("total gz bytes:", sum(m["gz_bytes"] for m in metas))
