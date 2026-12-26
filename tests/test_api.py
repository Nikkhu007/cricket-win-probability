"""Tests for the win-probability API.  Run from the repo root: pytest -q"""
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "src"))

from api.main import app, features_from_state, MatchState  # noqa: E402
from features import FEATURES, state_features  # noqa: E402

client = TestClient(app)


def post(**kw):
    body = {"format": "T20", "innings": 2, "score": 90, "wickets": 3, "overs": 10.0, "target": 180}
    body.update(kw)
    r = client.post("/predict", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_health():
    r = client.get("/health")
    assert r.status_code == 200
    assert set(r.json()["models"]) == {"t20", "odi"}


def test_probability_in_range():
    d = post()
    assert 0.0 <= d["win_probability"] <= 1.0
    assert abs(d["win_probability"] + d["lose_probability"] - 1) < 1e-6


def test_monotonic_in_score():
    assert post(score=140)["win_probability"] > post(score=80)["win_probability"]


def test_monotonic_in_wickets():
    assert post(wickets=1)["win_probability"] > post(wickets=7)["win_probability"]


def test_monotonic_in_balls_remaining():
    assert post(overs=6.0)["win_probability"] > post(overs=16.0)["win_probability"]


def test_odi_supported():
    d = post(format="ODI", overs=30.0, score=180, target=300, wickets=4)
    assert 0.0 <= d["win_probability"] <= 1.0


def test_rejects_first_innings():
    r = client.post("/predict", json={"format": "T20", "innings": 1, "score": 90,
                                      "wickets": 3, "overs": 10.0, "target": 180})
    assert r.status_code == 422


def test_rejects_bad_overs():
    r = client.post("/predict", json={"format": "T20", "innings": 2, "score": 90,
                                      "wickets": 3, "overs": 10.7, "target": 180})
    assert r.status_code == 422


def test_rejects_overs_exceeding_format():
    r_t20 = client.post("/predict", json={"format": "T20", "innings": 2, "score": 90,
                                          "wickets": 3, "overs": 21.0, "target": 180})
    assert r_t20.status_code == 422
    r_odi = client.post("/predict", json={"format": "ODI", "innings": 2, "score": 180,
                                          "wickets": 4, "overs": 51.0, "target": 300})
    assert r_odi.status_code == 422


def test_predict_handles_none_calibrator(monkeypatch):
    import api.main as api_main
    api_main.load_models()
    orig = api_main._MODELS["t20"]
    monkeypatch.setitem(api_main._MODELS, "t20", {**orig, "calibrator": None})
    d = post()
    assert 0.01 <= d["win_probability"] <= 0.99


def test_api_features_match_training_features():
    """The API must build exactly the features the model was trained on."""
    st = MatchState(format="T20", innings=2, score=97, wickets=4, overs=12.3, target=176)
    X, _ = features_from_state(st)
    ref = state_features("T20", 97, 4, st.balls_bowled(), 176, st.total_balls())
    expected = [ref[f] for f in FEATURES][:6]
    assert X.shape == (1, 6)
    for got, want in zip(X[0], expected):
        assert got == pytest.approx(want, rel=1e-5)
