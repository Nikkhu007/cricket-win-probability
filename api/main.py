"""Win-probability API for T20 and ODI run chases.

POST /predict with a live scoreboard state returns the chasing side's win
probability. The model is a calibrated logistic regression trained on
Cricsheet ball-by-ball data (see ../src/train.py).

No secrets are needed to run this service; configuration comes from the
environment (MODELS_DIR, PORT).
"""
import json
import logging
import os
import sys
import threading
import time
import uuid
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import joblib
import numpy as np
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from api import cache, db

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from features import CORE_FEATURES, state_features  # noqa: E402

log = logging.getLogger("cricket_wp.api")
if not log.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(message)s"))
    log.addHandler(handler)
    log.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())

MODELS_DIR = Path(os.environ.get("MODELS_DIR", ROOT / "models"))
RATE_LIMIT_PER_MINUTE = int(os.environ.get("RATE_LIMIT_PER_MINUTE", "120"))
SLOW_REQUEST_MS = float(os.environ.get("SLOW_REQUEST_MS", "500"))

# Default feature list for legacy bundles without an explicit input_features key.
INPUT_FEATURES = CORE_FEATURES

_MODELS = {}
_LATENCY_LOCK = threading.Lock()
_LATENCIES_MS: deque[float] = deque(maxlen=2000)
_REQUEST_COUNT = 0
_ERROR_COUNT = 0
_MEM_RATE_LOCK = threading.Lock()
_MEM_RATE: dict[str, tuple[int, int]] = {}


def load_models():
    for fmt in ("t20", "odi"):
        path = MODELS_DIR / f"wp_{fmt}.joblib"
        if path.exists():
            _MODELS[fmt] = joblib.load(path)
    if not _MODELS:
        raise RuntimeError(f"no model artifacts found in {MODELS_DIR}")
    return _MODELS


MAX_CONCURRENT_REQUESTS = int(os.environ.get("MAX_CONCURRENT_REQUESTS", "64"))
_IN_FLIGHT = 0
_IN_FLIGHT_LOCK = threading.Lock()


@asynccontextmanager
async def lifespan(_app):
    load_models()
    try:
        yield
    finally:
        db.close_pool()
        cache.close()


app = FastAPI(
    title="Cricket win probability",
    version="0.1.0",
    description="Chase win probability for T20 and ODI, from Cricsheet ball-by-ball data.",
    lifespan=lifespan,
)
app.add_middleware(GZipMiddleware, minimum_size=500)


def _check_rate_limit(client_ip: str) -> bool:
    if RATE_LIMIT_PER_MINUTE <= 0:
        return True
    bucket = int(time.time() // 60)
    redis_count = cache.incr_window(f"wp:rl:{client_ip}:{bucket}", 65)
    if redis_count is not None:
        return redis_count <= RATE_LIMIT_PER_MINUTE
    with _MEM_RATE_LOCK:
        # Keep in-memory fallback bounded
        if len(_MEM_RATE) > 5000:
            _MEM_RATE.clear()
        prev_bucket, count = _MEM_RATE.get(client_ip, (bucket, 0))
        if prev_bucket != bucket:
            prev_bucket, count = bucket, 0
        count += 1
        _MEM_RATE[client_ip] = (prev_bucket, count)
        return count <= RATE_LIMIT_PER_MINUTE


def _apply_security_headers(headers) -> None:
    headers["X-Content-Type-Options"] = "nosniff"
    headers["X-Frame-Options"] = "DENY"
    headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' 'unsafe-inline'; "
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "object-src 'none'; frame-ancestors 'none'"
    )


@app.middleware("http")
async def observability_and_rate_limit(request: Request, call_next):
    global _REQUEST_COUNT, _ERROR_COUNT, _IN_FLIGHT
    req_id = request.headers.get("X-Request-ID") or uuid.uuid4().hex
    path = request.url.path
    start = time.perf_counter()

    if path not in ("/health", "/metrics"):
        # Backpressure: shed load cleanly when saturated
        with _IN_FLIGHT_LOCK:
            if _IN_FLIGHT >= MAX_CONCURRENT_REQUESTS:
                resp = JSONResponse(
                    {"detail": "server busy, please retry"},
                    status_code=503,
                    headers={"X-Request-ID": req_id, "Retry-After": "5"},
                )
                _apply_security_headers(resp.headers)
                return resp
            _IN_FLIGHT += 1

        client_ip = (
            request.headers.get("X-Forwarded-For", "").split(",")[0].strip()
            or (request.client.host if request.client else "unknown")
        )
        if not _check_rate_limit(client_ip):
            with _IN_FLIGHT_LOCK:
                _IN_FLIGHT = max(0, _IN_FLIGHT - 1)
            resp = JSONResponse(
                {"detail": "rate limit exceeded, try again shortly"},
                status_code=429,
                headers={"X-Request-ID": req_id, "Retry-After": "60"},
            )
            _apply_security_headers(resp.headers)
            log.warning(json.dumps({
                "event": "rate_limited",
                "request_id": req_id,
                "method": request.method,
                "path": path,
                "status": 429,
            }))
            return resp
        counted_flight = True
    else:
        counted_flight = False

    try:
        response = await call_next(request)
        status = response.status_code
    except Exception as exc:
        duration_ms = round((time.perf_counter() - start) * 1000, 2)
        with _LATENCY_LOCK:
            _REQUEST_COUNT += 1
            _ERROR_COUNT += 1
            _LATENCIES_MS.append(duration_ms)
        log.error(json.dumps({
            "event": "request_error",
            "request_id": req_id,
            "method": request.method,
            "path": path,
            "duration_ms": duration_ms,
            "error": str(exc),
        }))
        raise
    finally:
        if counted_flight:
            with _IN_FLIGHT_LOCK:
                _IN_FLIGHT = max(0, _IN_FLIGHT - 1)

    duration_ms = round((time.perf_counter() - start) * 1000, 2)
    with _LATENCY_LOCK:
        _REQUEST_COUNT += 1
        if status >= 500:
            _ERROR_COUNT += 1
        _LATENCIES_MS.append(duration_ms)
    response.headers["X-Request-ID"] = req_id
    _apply_security_headers(response.headers)
    entry = {
        "event": "slow_request" if duration_ms >= SLOW_REQUEST_MS else "request",
        "request_id": req_id,
        "method": request.method,
        "path": path,
        "status": status,
        "duration_ms": duration_ms,
    }
    if duration_ms >= SLOW_REQUEST_MS:
        log.warning(json.dumps(entry))
    else:
        log.info(json.dumps(entry))
    return response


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


@app.get("/metrics")
def metrics():
    """Lightweight operational metrics including p50/p95/p99 latency."""
    with _LATENCY_LOCK:
        samples = sorted(_LATENCIES_MS)
        total = _REQUEST_COUNT
        errors = _ERROR_COUNT

    def pct(p: float) -> float:
        if not samples:
            return 0.0
        idx = min(len(samples) - 1, int(round((p / 100.0) * (len(samples) - 1))))
        return round(samples[idx], 2)

    return {
        "requests_total": total,
        "errors_total": errors,
        "latency_window": len(samples),
        "latency_ms": {"p50": pct(50), "p95": pct(95), "p99": pct(99)},
        "slow_request_threshold_ms": SLOW_REQUEST_MS,
        "rate_limit_per_minute": RATE_LIMIT_PER_MINUTE,
        "cache": cache.health_info(),
    }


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
