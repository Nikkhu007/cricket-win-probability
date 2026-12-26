"""Win-probability API for T20 and ODI run chases.

POST /predict with a live scoreboard state returns the chasing side's win
probability. The model is a calibrated logistic regression trained on
Cricsheet ball-by-ball data (see ../src/train.py).

No secrets are needed to run this service; configuration comes from the
environment (MODELS_DIR, PORT).
"""
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import joblib
import numpy as np
from fastapi import FastAPI, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from api import cache, db

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from features import CORE_FEATURES, state_features  # noqa: E402

MODELS_DIR = Path(os.environ.get("MODELS_DIR", ROOT / "models"))

# Default feature list for legacy bundles without an explicit input_features key.
INPUT_FEATURES = CORE_FEATURES

_MODELS = {}


def load_models():
    for fmt in ("t20", "odi"):
        path = MODELS_DIR / f"wp_{fmt}.joblib"
        if path.exists():
            _MODELS[fmt] = joblib.load(path)
    if not _MODELS:
        raise RuntimeError(f"no model artifacts found in {MODELS_DIR}")
    return _MODELS


@asynccontextmanager
async def lifespan(_app):
    load_models()
    yield


app = FastAPI(
    title="Cricket win probability",
    version="0.1.0",
    description="Chase win probability for T20 and ODI, from Cricsheet ball-by-ball data.",
    lifespan=lifespan,
)


class MatchState(BaseModel):
    format: Literal["T20", "ODI"] = Field(..., description="Match format")
    innings: int = Field(2, description="Only the chase (2nd innings) is supported")
    score: int = Field(..., ge=0, description="Runs scored by the chasing side")
    wickets: int = Field(..., ge=0, le=9, description="Wickets lost by the chasing side")
    overs: float = Field(..., ge=0, description="Overs bowled, e.g. 14.3 for 14 overs 3 balls")
    target: int = Field(..., ge=1, description="Runs needed to win (first innings total + 1)")
    balls_per_over: int = Field(6, ge=1, le=6)

    @field_validator("overs")
    @classmethod
    def _overs_ok(cls, v):
        balls = round((v - int(v)) * 10)
        if balls > 5:
            raise ValueError("overs must be overs.balls with 0-5 balls, e.g. 14.3")
        return v

    @field_validator("innings")
    @classmethod
    def _innings_ok(cls, v):
        if v != 2:
            raise ValueError("only the second innings (a chase) is supported")
        return v

    @model_validator(mode="after")
    def _overs_within_format(self):
        max_overs = 20 if self.format == "T20" else 50
        if self.balls_bowled() > self.total_balls():
            raise ValueError(f"overs cannot exceed {max_overs}.0 for {self.format}")
        return self

    def balls_bowled(self) -> int:
        whole = int(self.overs)
        return whole * self.balls_per_over + round((self.overs - whole) * 10)

    def total_balls(self) -> int:
        return (20 if self.format == "T20" else 50) * self.balls_per_over


class Prediction(BaseModel):
    win_probability: float = Field(..., description="Probability the chasing side wins")
    lose_probability: float
    runs_required: int
    balls_remaining: int
    wickets_remaining: int
    required_run_rate: float
    current_run_rate: float
    format: str
    model: dict


def features_from_state(state: MatchState, input_features: list[str] | None = None):
    names = input_features or INPUT_FEATURES
    row = state_features(
        state.format,
        state.score,
        state.wickets,
        min(state.balls_bowled(), state.total_balls()),
        state.target,
        state.total_balls(),
    )
    X = np.array([[row[f] for f in names]], dtype=np.float32)
    return X, {
        "runs_required": row["runs_required"],
        "balls_remaining": row["balls_remaining"],
        "wickets_remaining": row["wickets_remaining"],
        "required_run_rate": row["required_run_rate"],
        "current_run_rate": row["current_run_rate"],
    }


def predict(state: MatchState) -> Prediction:
    ck = cache.predict_key(state)
    cached = cache.get_json(ck)
    if cached is not None:
        return Prediction(**cached)
    if not _MODELS:
        load_models()
    bundle = _MODELS.get(state.format.lower())
    if bundle is None:
        raise HTTPException(503, f"no model loaded for {state.format}")
    X, info = features_from_state(state, bundle.get("input_features"))
    raw = bundle["model"].predict_proba(X)[:, 1]
    calibrator = bundle.get("calibrator")
    calibrated = calibrator.predict(raw) if calibrator is not None else raw
    p = float(np.clip(calibrated[0], 0.01, 0.99))
    result = Prediction(
        win_probability=round(p, 4),
        lose_probability=round(1 - p, 4),
        runs_required=int(info["runs_required"]),
        balls_remaining=int(info["balls_remaining"]),
        wickets_remaining=int(info["wickets_remaining"]),
        required_run_rate=round(info["required_run_rate"], 2),
        current_run_rate=round(info["current_run_rate"], 2),
        format=state.format,
        model={"name": type(bundle["model"]).__name__,
               "trained_at": bundle.get("trained_at", "unknown"),
               "train_window": bundle.get("train_window", [])},
    )
    cache.set_json(ck, result.model_dump())
    return result


@app.get("/health")
def health():
    if not _MODELS:
        load_models()
    return {"status": "ok", "models": sorted(_MODELS), "cache": cache.health_info()}


@app.get("/model-info")
def model_info():
    if not _MODELS:
        load_models()
    return {fmt: {"trained_at": b.get("trained_at"),
                  "train_window": b.get("train_window"),
                  "test_metrics": b.get("test_metrics")}
            for fmt, b in _MODELS.items()}


@app.post("/predict", response_model=Prediction)
def predict_endpoint(state: MatchState):
    return predict(state)


@app.post("/predict/batch", response_model=list[Prediction])
def predict_batch(states: list[MatchState]):
    if len(states) > 500:
        raise HTTPException(400, "at most 500 states per request")
    return [predict(s) for s in states]


def _require_db():
    if not db.available():
        raise HTTPException(503, "database not configured: set DATABASE_URL")


@app.get("/matches")
def matches(format: Literal["T20", "ODI"] | None = None, limit: int = 20, offset: int = 0):
    """Recent matches from Postgres (Supabase), paginated."""
    _require_db()
    if limit < 1 or limit > 200:
        raise HTTPException(400, "limit must be between 1 and 200")
    if offset < 0:
        raise HTTPException(400, "offset must be >= 0")
    ck = f"wp:matches:v1:{format or 'all'}:{limit}:{offset}"
    cached = cache.get_json(ck)
    if cached is not None:
        return cached
    rows, total = db.list_matches(format, limit, offset)
    body = {
        "matches": rows,
        "limit": limit,
        "offset": offset,
        "total": total,
        "has_more": offset + len(rows) < total,
    }
    cache.set_json(ck, body, ttl=cache.DB_TTL)
    return body


@app.get("/matches/{match_key}")
def match(match_key: str):
    _require_db()
    ck = f"wp:match:v1:{match_key}"
    cached = cache.get_json(ck)
    if cached is not None:
        return cached
    row = db.get_match(match_key)
    if row is None:
        raise HTTPException(404, f"no match {match_key}")
    cache.set_json(ck, row, ttl=cache.DB_TTL)
    return row


@app.get("/matches/{match_key}/states")
def match_states(match_key: str, limit: int = 500, offset: int = 0):
    """The ball-by-ball chase states for one match, paginated."""
    _require_db()
    if limit < 1 or limit > 1000:
        raise HTTPException(400, "limit must be between 1 and 1000")
    if offset < 0:
        raise HTTPException(400, "offset must be >= 0")
    ck = f"wp:states:v1:{match_key}:{limit}:{offset}"
    cached = cache.get_json(ck)
    if cached is not None:
        return cached
    rows, total = db.chase_states(match_key, limit, offset)
    body = {
        "match_key": match_key,
        "states": rows,
        "limit": limit,
        "offset": offset,
        "total": total,
        "has_more": offset + len(rows) < total,
    }
    cache.set_json(ck, body, ttl=cache.DB_TTL)
    return body


@app.get("/matches/{match_key}/predict")
def match_predict(match_key: str, seq: int):
    """Win probability for a stored delivery: the database row feeds the model."""
    _require_db()
    row = db.state_at(match_key, seq)
    if row is None:
        raise HTTPException(404, f"no state {seq} for match {match_key}")
    balls_bowled = row["total_balls"] - row["balls_remaining"]
    state = MatchState(
        format=row["match_type"], innings=2, score=row["score"], wickets=row["wickets"],
        overs=balls_bowled // 6 + (balls_bowled % 6) / 10, target=row["target"])
    return {"match_key": match_key, "seq": seq, "chasing_team": row["chasing_team"],
            **predict(state).model_dump()}


@app.get("/", response_class=HTMLResponse)
def demo():
    page = Path(__file__).resolve().parent / "static" / "index.html"
    if page.exists():
        return HTMLResponse(page.read_text(encoding="utf-8"))
    return HTMLResponse("<h1>Cricket win probability API</h1><p>See <a href='/docs'>/docs</a>.</p>")
