#!/usr/bin/env python3
"""First-innings win probability, built on top of the chase model.

For every state (wickets lost, balls remaining) the historical data gives a
distribution of runs added from that point to the end of the innings. Then

    P(batting side wins | score, wickets, balls) =
        sum_a P(added = a | wickets, balls) * (1 - chaseWP_at_start(score + a + 1))

The same distribution gives the projected final-total range (20th-80th
percentile of score + added).

Splits match the chase model: train before 2021, calibrate 2021-2022 (isotonic,
to fix the tails), test 2023+ untouched. Everything is split by match.
"""
import argparse
import gzip
import json
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.isotonic import IsotonicRegression
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss, roc_auc_score

ROOT = Path(__file__).resolve().parent.parent
PROCESSED = ROOT / "data" / "processed"
MODELS = ROOT / "models"
REPORTS = ROOT / "reports"
OUT = ROOT / "public" / "data"

TRAIN_END = "2021-01-01"
CALIB_END = "2023-01-01"
FORMATS = {"T20": {"balls": 120, "max_added": 180, "max_score": 240, "par_rr": 8.0},
           "ODI": {"balls": 300, "max_added": 260, "max_score": 400, "par_rr": 5.5}}
RR_BINS = 3   # slow / par / fast relative to the format's par scoring rate
SCORE_STEP = 2


def load_first_innings():
    files = sorted(PROCESSED.glob("first_innings_*.parquet"))
    if not files:
        raise SystemExit("no first_innings parquet files; run src/ingest_first_innings.py")
    df = pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    return df


def chase_start_prob(fmt, max_target):
    bundle = joblib.load(MODELS / f"wp_{fmt.lower()}.joblib")
    model = bundle["model"]
    calibrator = bundle.get("calibrator")
    total = FORMATS[fmt]["balls"]
    targets = np.arange(1, max_target + 1, dtype=np.float32)
    rr = targets.astype(np.float32)
    br = np.full_like(rr, total)
    wk = np.zeros_like(rr)
    rrr = rr * 6.0 / br
    crr = np.zeros_like(rr)
    X = np.column_stack([rr, br, 10.0 - wk, rrr, crr, rrr - crr]).astype(np.float32)
    raw = model.predict_proba(X)[:, 1]
    cal = calibrator.predict(raw) if calibrator is not None else raw
    return np.clip(cal, 0.01, 0.99)


def rr_bin(fmt, score, balls_remaining):
    """0 = scoring below par, 1 = around par, 2 = above par."""
    cfg = FORMATS[fmt]
    total = cfg["balls"]
    bowled = np.maximum(total - np.asarray(balls_remaining, dtype=np.float32), 1.0)
    rr = np.asarray(score, dtype=np.float32) * 6.0 / bowled
    par = cfg["par_rr"]
    return np.clip(np.digitize(rr / par, [0.85, 1.15]), 0, RR_BINS - 1)


def added_distributions(df, fmt):
    """P(runs added = a | run-rate bin, wickets, balls remaining)."""
    cfg = FORMATS[fmt]
    total, max_added = cfg["balls"], cfg["max_added"]
    added = (df["final_total"] - df["score"]).to_numpy()
    wk = df["wickets"].to_numpy()
    br = df["balls_remaining"].to_numpy()
    bins = rr_bin(fmt, df["score"].to_numpy(), br)
    ok = (added >= 0) & (added <= max_added) & (wk <= 9) & (br >= 1) & (br <= total)
    counts = np.zeros((RR_BINS, 10, total + 1, max_added + 1), dtype=np.float32)
    np.add.at(counts, (bins[ok], wk[ok], br[ok], added[ok]), 1.0)
    k = np.array([0.25, 0.5, 0.25], dtype=np.float32)
    for r in range(RR_BINS):
        for w in range(10):
            for a in range(max_added + 1):
                counts[r, w, :, a] = np.convolve(counts[r, w, :, a], k, mode="same")
    totals = counts.sum(axis=3)
    dist = np.divide(counts, np.maximum(totals[:, :, :, None], 1e-9))
    fallback = counts.sum(axis=2)
    fallback = fallback / np.maximum(fallback.sum(axis=2, keepdims=True), 1e-9)
    empty = totals < 5
    r_idx, w_idx, b_idx = np.where(empty)
    dist[r_idx, w_idx, b_idx] = fallback[r_idx, w_idx]
    return dist


def raw_prob(dist, chase_p, fmt, score, wickets, balls_remaining):
    total = FORMATS[fmt]["balls"]
    bins = rr_bin(fmt, score, balls_remaining)
    out = np.empty(len(score), dtype=np.float32)
    for i, (s, w, b, r) in enumerate(zip(score, wickets, balls_remaining, bins)):
        s = int(min(max(s, 0), 999))
        w = int(min(max(w, 0), 9))
        b = int(min(max(b, 1), total))
        p_add = dist[int(r), w, b]
        targets = np.clip(np.arange(len(p_add)) + s + 1, 1, len(chase_p) - 1)
        out[i] = float(np.dot(p_add, 1.0 - chase_p[targets]))
    return np.clip(out, 0.001, 0.999)


def metrics(y, p):
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    y = np.asarray(y, dtype=int)
    idx = np.clip((p * 10).astype(int), 0, 9)
    ece = sum((idx == b).mean() * abs(y[idx == b].mean() - p[idx == b].mean())
              for b in range(10) if (idx == b).any())
    return {"n": int(len(y)), "accuracy": float(accuracy_score(y, p >= 0.5)),
            "log_loss": float(log_loss(y, p)), "brier": float(brier_score_loss(y, p)),
            "auc": float(roc_auc_score(y, p)), "ece": float(ece),
            "base_rate": float(y.mean())}


def calibration_rows(y, p):
    rows = []
    for b in range(10):
        m = (p >= b / 10) & (p < (b + 1) / 10)
        if m.any():
            rows.append({"bin": f"{b/10:.1f}-{(b+1)/10:.1f}", "n": int(m.sum()),
                         "predicted": round(float(p[m].mean()), 3),
                         "observed": round(float(y[m].mean()), 3)})
    return rows


def range_table(dist, fmt):
    """p20 / p50 / p80 of runs added, by (run-rate bin, wickets, balls remaining)."""
    total = FORMATS[fmt]["balls"]
    q = np.zeros((RR_BINS, 10, total + 1, 3), dtype=np.int16)
    for r in range(RR_BINS):
        for w in range(10):
            for b in range(1, total + 1):
                cdf = np.cumsum(dist[r, w, b])
                for j, qq in enumerate((0.2, 0.5, 0.8)):
                    q[r, w, b, j] = int(np.searchsorted(cdf, qq))
    return q


def widen(q, k):
    """Widen the 20-80 band around the median by factor k."""
    p20, p50, p80 = q[..., 0], q[..., 1], q[..., 2]
    return (np.round(p50 - k * (p50 - p20)).astype(np.int16),
            np.round(p50 + k * (p80 - p50)).astype(np.int16))


def fit_widen(q, fmt, score, wickets, balls_remaining, final_total, target=0.60):
    """Pick the widening factor whose band covers `target` of calibration balls."""
    bins = rr_bin(fmt, score, balls_remaining)
    wk = np.clip(wickets, 0, 9)
    br = np.clip(balls_remaining, 1, FORMATS[fmt]["balls"])
    actual = final_total - score
    best, best_err = 1.0, 9e9
    for k in np.arange(1.0, 2.05, 0.05):
        lo, hi = widen(q[bins, wk, br], k)
        cov = ((actual >= lo) & (actual <= hi)).mean()
        err = abs(cov - target)
        if err < best_err:
            best, best_err = float(k), err
    return best


def export_web_tables(dist, iso, chase_p, fmt, q, k):
    cfg = FORMATS[fmt]
    total = cfg["balls"]
    scores = np.arange(0, cfg["max_score"] + 1, SCORE_STEP, dtype=np.float32)
    wk = np.arange(0, 10, dtype=np.float32)
    br = np.arange(1, total + 1, dtype=np.float32)
    S, W, B = np.meshgrid(scores, wk, br, indexing="ij")
    p = raw_prob(dist, chase_p, fmt, S.ravel(), W.ravel(), B.ravel())
    p = np.clip(iso.predict(p), 0.01, 0.99)
    table = np.rint(p.reshape(len(scores), 10, total) * 255).astype(np.uint8)
    OUT.mkdir(parents=True, exist_ok=True)
    path = OUT / f"innings1_{fmt.lower()}.bin.gz"
    path.write_bytes(gzip.compress(table.tobytes(), 9))
    meta = {"format": fmt, "max_score": cfg["max_score"], "score_step": SCORE_STEP,
            "balls": total, "cells": int(table.size), "gz_bytes": path.stat().st_size,
            "par_rr": cfg["par_rr"], "rr_bins": RR_BINS,
            "layout": "(score_idx*10 + wickets)*balls + (balls_remaining-1)",
            "note": "value already includes the run-rate bin implied by score and balls"}
    lo, hi = widen(q, k)
    band = np.stack([lo, hi], axis=-1).astype(np.int16)
    qpath = OUT / f"innings1_range_{fmt.lower()}.bin.gz"
    qpath.write_bytes(gzip.compress(band.tobytes(), 9))
    meta["range_gz_bytes"] = qpath.stat().st_size
    meta["range_layout"] = "((rr_bin*10 + wickets)*(balls+1) + balls_remaining)*2 + [low, high]"
    meta["range_widen_factor"] = float(k)
    # keep the browser manifest in sync so the app knows the table geometry
    mpath = OUT / "manifest.json"
    manifest = json.loads(mpath.read_text()) if mpath.exists() else {"tables": []}
    manifest.setdefault("innings1", {})[fmt] = meta
    manifest["build"] = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    mpath.write_text(json.dumps(manifest, indent=2))
    return meta


def run(fmt, df):
    cfg = FORMATS[fmt]
    sub = df[df["match_type"] == fmt]
    train = sub[sub["date"] < TRAIN_END]
    calib = sub[(sub["date"] >= TRAIN_END) & (sub["date"] < CALIB_END)]
    test = sub[sub["date"] >= CALIB_END]
    print(f"{fmt}: train {train['match_key'].nunique():,} matches/{len(train):,} balls, "
          f"calib {calib['match_key'].nunique():,}/{len(calib):,}, "
          f"test {test['match_key'].nunique():,}/{len(test):,}", flush=True)

    dist = added_distributions(train, fmt)
    chase_p = chase_start_prob(fmt, cfg["max_added"] + 400)
    q = range_table(dist, fmt)
    k = fit_widen(q, fmt, calib["score"].to_numpy(), calib["wickets"].to_numpy(),
                  calib["balls_remaining"].to_numpy(),
                  calib["final_total"].to_numpy())

    p_cal_raw = raw_prob(dist, chase_p, fmt, calib["score"].to_numpy(),
                         calib["wickets"].to_numpy(), calib["balls_remaining"].to_numpy())
    iso = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
    iso.fit(p_cal_raw, calib["won"].to_numpy())

    p_raw = raw_prob(dist, chase_p, fmt, test["score"].to_numpy(),
                     test["wickets"].to_numpy(), test["balls_remaining"].to_numpy())
    p_cal = np.clip(iso.predict(p_raw), 0.01, 0.99)
    y = test["won"].to_numpy()

    res = {"train_matches": int(train["match_key"].nunique()),
           "calib_matches": int(calib["match_key"].nunique()),
           "test_matches": int(test["match_key"].nunique()),
           "test_balls": int(len(test)),
           "raw": metrics(y, p_raw), "calibrated": metrics(y, p_cal),
           "calibration_raw": calibration_rows(y, p_raw),
           "calibration_calibrated": calibration_rows(y, p_cal)}

    frac = 1 - test["balls_remaining"].to_numpy() / cfg["balls"]
    res["phases_calibrated"] = {}
    for name, lo, hi in [("first_third", 0, 1 / 3), ("middle_third", 1 / 3, 2 / 3), ("last_third", 2 / 3, 1.01)]:
        m = (frac >= lo) & (frac < hi)
        if m.any():
            res["phases_calibrated"][name] = metrics(y[m], p_cal[m])

    wk_test = np.clip(test["wickets"].to_numpy(), 0, 9)
    br_test = np.clip(test["balls_remaining"].to_numpy(), 1, cfg["balls"])
    rr_test = rr_bin(fmt, test["score"].to_numpy(), test["balls_remaining"].to_numpy())
    lo_add, hi_add = widen(q[rr_test, wk_test, br_test], k)
    actual_add = (test["final_total"] - test["score"]).to_numpy()
    res["range_coverage_20_80"] = float(((actual_add >= lo_add) & (actual_add <= hi_add)).mean())
    res["range_widen_factor"] = float(k)
    res["range_median_width"] = float(np.median(hi_add - lo_add))

    res["web"] = export_web_tables(dist, iso, chase_p, fmt, q, k)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(REPORTS / "first_innings_metrics.json"))
    args = ap.parse_args()
    df = load_first_innings()
    print(f"{len(df):,} first-innings balls from {df['match_key'].nunique():,} matches")
    report = {"generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "train_end": TRAIN_END, "calib_end": CALIB_END, "formats": {}}
    for fmt in FORMATS:
        res = run(fmt, df)
        report["formats"][fmt] = res
        c = res["calibrated"]
        print(f"{fmt}: calibrated acc={c['accuracy']:.4f} logloss={c['log_loss']:.4f} "
              f"brier={c['brier']:.4f} auc={c['auc']:.4f} ece={c['ece']:.4f} | "
              f"range coverage={res['range_coverage_20_80']:.3f}", flush=True)
    Path(args.out).write_text(json.dumps(report, indent=2))
    print("wrote", args.out)


if __name__ == "__main__":
    main()
