#!/usr/bin/env python3
"""Train and calibrate chase win-probability models for T20 and ODI.

Evaluation is by match, never by ball: matches are split by date into
train / calibration / test, so no ball from a test match is ever seen in
training. Isotonic calibration is fitted on the calibration window only.

The box this runs on has 2 GB RAM, so training works on float32 numpy arrays
rather than wide pandas frames.
"""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import accuracy_score, brier_score_loss, log_loss, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import PolynomialFeatures, StandardScaler

from features import CORE_FEATURES, FEATURES, state_features

ROOT = Path(__file__).resolve().parent.parent
PROCESSED = ROOT / "data" / "processed"
MODELS = ROOT / "models"
REPORTS = ROOT / "reports"

TRAIN_END = "2021-01-01"   # matches before this date train the model
CALIB_END = "2023-01-01"   # 2021-2022 calibrates; everything from 2023 is test

COLS = ["match_key", "match_type", "date", "score", "wickets", "runs_required",
        "balls_remaining", "won", "target", "total_balls"]

CORE_IDX = [FEATURES.index(f) for f in CORE_FEATURES]


class PlattCalibrator:
    """Smooth monotone logistic calibration on logit(p)."""

    def __init__(self):
        self.lr = LogisticRegression(C=1e6, max_iter=1000)

    @staticmethod
    def _logit(p):
        p = np.clip(np.asarray(p, dtype=np.float64), 1e-6, 1.0 - 1e-6)
        return np.log(p / (1.0 - p)).reshape(-1, 1)

    def fit(self, p, y):
        self.lr.fit(self._logit(p), np.asarray(y, dtype=int))
        return self

    def predict(self, p):
        return self.lr.predict_proba(self._logit(p))[:, 1]


def load_data():
    df = pd.read_parquet(PROCESSED / "chase_states.parquet", columns=COLS)
    df = df[(df["balls_remaining"] > 0) & (df["runs_required"] > 0)].copy()
    df["date"] = pd.to_datetime(df["date"])
    df["match_key"] = df["match_key"].astype("category")
    return df


def feature_matrix(df):
    total = df["total_balls"].to_numpy(np.float32)
    br = df["balls_remaining"].to_numpy(np.float32)
    rr = df["runs_required"].to_numpy(np.float32)
    wk = df["wickets"].to_numpy(np.float32)
    score = df["score"].to_numpy(np.float32)
    tgt = df["target"].to_numpy(np.float32)
    wrem = 10.0 - wk
    bowled = np.maximum(total - br, 1.0)
    rrr = rr * 6.0 / np.maximum(br, 1.0)
    crr = score * 6.0 / bowled
    is_t20 = (df["match_type"].to_numpy() == "T20").astype(np.float32)
    X = np.column_stack([
        rr, br, wrem, rrr, crr, rrr - crr,
        br / total, wrem / 10.0,
        np.log1p(rr), np.log1p(br),
        rr / np.maximum(wrem, 1.0), br / np.maximum(wrem, 1.0),
        tgt, is_t20,
    ]).astype(np.float32)
    return X


def metrics(y, p):
    p = np.clip(np.asarray(p, dtype=float), 1e-6, 1 - 1e-6)
    y = np.asarray(y, dtype=int)
    bins = np.linspace(0, 1, 11)
    idx = np.clip(np.digitize(p, bins) - 1, 0, 9)
    ece = 0.0
    for b in range(10):
        m = idx == b
        if m.sum():
            ece += m.mean() * abs(y[m].mean() - p[m].mean())
    return {
        "n": int(len(y)),
        "accuracy": float(accuracy_score(y, p >= 0.5)),
        "log_loss": float(log_loss(y, p)),
        "brier": float(brier_score_loss(y, p)),
        "auc": float(roc_auc_score(y, p)),
        "ece": float(ece),
        "base_rate": float(y.mean()),
    }


def calibration_table(y, p, n_bins=10):
    bins = np.linspace(0, 1, n_bins + 1)
    idx = np.clip(np.digitize(p, bins) - 1, 0, n_bins - 1)
    rows = []
    for b in range(n_bins):
        m = idx == b
        if not m.sum():
            continue
        rows.append({"bin_lower": round(float(bins[b]), 2), "bin_upper": round(float(bins[b + 1]), 2),
                     "n": int(m.sum()), "mean_predicted": round(float(p[m].mean()), 4),
                     "observed": round(float(np.mean(y[m])), 4)})
    return pd.DataFrame(rows)


def phase_breakdown(df, y, p):
    frac = 1 - df["balls_remaining"].to_numpy(np.float32) / df["total_balls"].to_numpy(np.float32)
    out = {}
    for name, lo, hi in [("first_third", 0.0, 1 / 3), ("middle_third", 1 / 3, 2 / 3),
                         ("last_third", 2 / 3, 1.01)]:
        m = (frac >= lo) & (frac < hi)
        if m.sum():
            out[name] = metrics(y[m], p[m])
    return out


def make_models():
    """Candidate models. The shipped one is chosen on the calibration window."""
    models = {}
    for C in (0.1, 0.5, 2.0):
        models[f"logistic_poly2_C{C}"] = make_pipeline(
            PolynomialFeatures(2, include_bias=False),
            StandardScaler(),
            LogisticRegression(C=C, max_iter=4000))
    models["logistic_linear"] = make_pipeline(
        StandardScaler(), LogisticRegression(C=1.0, max_iter=2000))
    models["hist_gbm"] = HistGradientBoostingClassifier(
        max_iter=350, learning_rate=0.07, max_leaf_nodes=31,
        min_samples_leaf=40, l2_regularization=1.0,
        early_stopping=False, random_state=0)
    return models


def train_format(df, fmt, write_reports=True):
    tr = df[df["date"] < TRAIN_END]
    ca = df[(df["date"] >= TRAIN_END) & (df["date"] < CALIB_END)]
    te = df[df["date"] >= CALIB_END]

    Xtr, ytr = feature_matrix(tr), tr["won"].to_numpy(np.int8)
    Xca, yca = feature_matrix(ca), ca["won"].to_numpy(np.int8)
    Xte, yte = feature_matrix(te), te["won"].to_numpy(np.int8)

    results = {
        "format": fmt,
        "matches": {"train": int(tr["match_key"].nunique()),
                    "calibration": int(ca["match_key"].nunique()),
                    "test": int(te["match_key"].nunique())},
        "rows": {"train": int(len(tr)), "calibration": int(len(ca)), "test": int(len(te))},
        "date_range": {"train": [str(tr["date"].min().date()), str(tr["date"].max().date())],
                       "test": [str(te["date"].min().date()), str(te["date"].max().date())]},
    }

    # naive reference: runs required + balls remaining only
    naive = make_pipeline(StandardScaler(), LogisticRegression(max_iter=1000)).fit(
        tr[["runs_required", "balls_remaining"]].to_numpy(np.float32), ytr)
    results["baseline_naive_logistic"] = metrics(
        yte, naive.predict_proba(te[["runs_required", "balls_remaining"]].to_numpy(np.float32))[:, 1])
    results["baseline_base_rate"] = metrics(yte, np.full(len(yte), float(ytr.mean())))

    models = make_models()
    fitted, calib_scores = {}, {}
    for name, m in models.items():
        cols = CORE_IDX if name.startswith("logistic_poly2") else slice(None)
        m.fit(Xtr[:, cols], ytr)
        fitted[name] = m
        calib_scores[name] = metrics(yca, m.predict_proba(Xca[:, cols])[:, 1])
        results[f"candidate_{name}_calibration"] = calib_scores[name]
    # every candidate also scored on the untouched test window, for transparency
    for name, m in fitted.items():
        cols = CORE_IDX if name.startswith("logistic_poly2") else slice(None)
        results[f"candidate_{name}_test"] = metrics(yte, m.predict_proba(Xte[:, cols])[:, 1])

    best = min(calib_scores, key=lambda k: calib_scores[k]["log_loss"])
    model = fitted[best]
    results["selected_model"] = best

    cols = CORE_IDX if best.startswith("logistic_poly2") else slice(None)
    p_ca_raw = model.predict_proba(Xca[:, cols])[:, 1]
    iso = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0).fit(p_ca_raw, yca)
    platt = PlattCalibrator().fit(p_ca_raw, yca)
    ll_raw = float(log_loss(yca, p_ca_raw))
    ll_iso = float(log_loss(yca, iso.predict(p_ca_raw)))
    ll_platt = float(log_loss(yca, platt.predict(p_ca_raw)))
    cal_candidates = {
        "none": (None, ll_raw),
        "platt": (platt, ll_platt),
        "isotonic": (iso, ll_iso),
    }
    cal_method = min(cal_candidates, key=lambda k: cal_candidates[k][1])
    calibrator = cal_candidates[cal_method][0]
    results["calibration"] = {
        "method": cal_method,
        "used": cal_method != "none",
        "calib_log_loss_raw": ll_raw,
        "calib_log_loss_platt": ll_platt,
        "calib_log_loss_isotonic": ll_iso,
    }

    p_raw = model.predict_proba(Xte[:, cols])[:, 1]
    p_cal = calibrator.predict(p_raw) if calibrator is not None else p_raw
    results["test_uncalibrated"] = metrics(yte, p_raw)
    results["test_calibrated"] = metrics(yte, p_cal)
    results["test_phases"] = phase_breakdown(te, yte, p_cal)
    close = (p_cal > 0.3) & (p_cal < 0.7)
    results["test_close_states"] = metrics(yte[close], p_cal[close])
    calib = calibration_table(yte, p_cal)
    results["calibration_table_test"] = calib.to_dict(orient="records")

    spot = []
    total = 120 if fmt == "T20" else 300
    marks = ([6, 2], [10, 3], [15, 4], [17, 5]) if fmt == "T20" else ([10, 2], [25, 3], [35, 4], [42, 5])
    for overs_done, wickets in marks:
        for runs in (int(total * 0.45), int(total * 0.55)):
            row = state_features(fmt, runs, wickets, overs_done * 6, int(total * 0.8), total)
            X = np.array([[row[f] for f in FEATURES]], dtype=np.float32)
            raw_s = model.predict_proba(X[:, cols])[:, 1]
            cal_s = calibrator.predict(raw_s) if calibrator is not None else raw_s
            p = float(np.clip(cal_s[0], 0.01, 0.99))
            spot.append({"overs": overs_done, "wickets": wickets, "score": runs,
                         "target": int(total * 0.8), "win_probability": round(p, 4)})
    results["spot_states"] = spot

    if write_reports:
        MODELS.mkdir(exist_ok=True)
        REPORTS.mkdir(exist_ok=True)
        bundle = {"model": model, "calibrator": calibrator, "calibration_method": cal_method,
                  "format": fmt,
                  "input_features": CORE_FEATURES if best.startswith("logistic_poly2") else FEATURES,
                  "trained_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                  "train_window": results["date_range"]["train"],
                  "test_metrics": results["test_calibrated"]}
        joblib.dump(bundle, MODELS / f"wp_{fmt.lower()}.joblib")
        calib.to_csv(REPORTS / f"calibration_{fmt.lower()}_test.csv", index=False)
    return results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(REPORTS / "metrics.json"))
    ap.add_argument("--format", default="all")
    args = ap.parse_args()

    df = load_data()
    print(f"{len(df):,} chase balls, {df['match_key'].nunique():,} matches", flush=True)

    out_path = Path(args.out)
    report = {"generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "train_end": TRAIN_END, "calib_end": CALIB_END,
              "features": FEATURES, "formats": {}}
    if out_path.exists():
        report = json.loads(out_path.read_text())

    formats = ["T20", "ODI"] if args.format == "all" else [args.format]
    for fmt in formats:
        sub = df[df["match_type"] == fmt]
        print(f"\n=== {fmt}: {len(sub):,} rows, {sub['match_key'].nunique():,} matches", flush=True)
        res = train_format(sub, fmt)
        report["formats"][fmt] = res
        t = res["test_calibrated"]
        print(f"selected={res['selected_model']}  test n={t['n']:,} acc={t['accuracy']:.4f} "
              f"logloss={t['log_loss']:.4f} brier={t['brier']:.4f} auc={t['auc']:.4f} "
              f"ece={t['ece']:.4f}", flush=True)
        del sub
    out_path.write_text(json.dumps(report, indent=2))
    print(f"\nwrote {out_path}")


if __name__ == "__main__":
    main()
