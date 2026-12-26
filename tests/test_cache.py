"""Tests for Redis caching layer and /matches pagination."""
import sys
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from api import cache, db, main  # noqa: E402

client = TestClient(main.app)


class FakeRedis:
    def __init__(self):
        self.store = {}
        self.gets = 0
        self.sets = 0

    def get(self, key):
        self.gets += 1
        return self.store.get(key)

    def setex(self, key, ttl, value):
        self.sets += 1
        self.store[key] = value

    def ping(self):
        return True


def test_predict_uses_redis_cache(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(cache, "REDIS_URL", "redis://fake")
    monkeypatch.setattr(cache, "_client", fake)
    monkeypatch.setattr(cache, "_client_failed", False)

    payload = {"format": "T20", "innings": 2, "score": 90, "wickets": 3, "overs": 10.0, "target": 180}
    r1 = client.post("/predict", json=payload)
    r2 = client.post("/predict", json=payload)
    assert r1.status_code == 200 and r2.status_code == 200
    assert r1.json() == r2.json()
    assert fake.sets == 1
    assert fake.gets == 2


def test_cache_fails_soft_on_error(monkeypatch):
    class BrokenRedis:
        def get(self, key):
            raise ConnectionError("down")

        def setex(self, key, ttl, value):
            raise ConnectionError("down")

        def ping(self):
            raise ConnectionError("down")

    monkeypatch.setattr(cache, "REDIS_URL", "redis://broken")
    monkeypatch.setattr(cache, "_client", BrokenRedis())
    monkeypatch.setattr(cache, "_client_failed", False)

    r = client.post("/predict", json={"format": "T20", "innings": 2, "score": 90,
                                      "wickets": 3, "overs": 10.0, "target": 180})
    assert r.status_code == 200
    assert client.get("/health").json()["cache"] == {"enabled": True, "ok": False}


def test_matches_pagination(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(cache, "REDIS_URL", "redis://fake")
    monkeypatch.setattr(cache, "_client", fake)
    monkeypatch.setattr(cache, "_client_failed", False)
    monkeypatch.setattr(db, "available", lambda: True)
    monkeypatch.setattr(
        db,
        "list_matches",
        lambda fmt, limit, offset: ([{"match_key": "m1"}, {"match_key": "m2"}], 5),
    )

    r = client.get("/matches?format=T20&limit=2&offset=0")
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 5
    assert body["limit"] == 2
    assert body["offset"] == 0
    assert body["has_more"] is True
    assert len(body["matches"]) == 2

    # Invalid offset rejected
    assert client.get("/matches?offset=-1").status_code == 400
    assert client.get("/matches/m1/states?offset=-1").status_code == 400
