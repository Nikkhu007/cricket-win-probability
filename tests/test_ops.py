"""Integration tests for tracing, metrics, rate limiting, compression, and cache invalidation."""
import sys
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from api import cache, main  # noqa: E402

client = TestClient(main.app)


def test_request_id_tracing_header():
    r = client.get("/health", headers={"X-Request-ID": "trace-abc-123"})
    assert r.status_code == 200
    assert r.headers.get("X-Request-ID") == "trace-abc-123"

    r2 = client.get("/health")
    assert r2.status_code == 200
    assert r2.headers.get("X-Request-ID")


def test_metrics_endpoint_reports_percentiles():
    client.post("/predict", json={"format": "T20", "innings": 2, "score": 90,
                                  "wickets": 3, "overs": 10.0, "target": 180})
    r = client.get("/metrics")
    assert r.status_code == 200
    body = r.json()
    assert body["requests_total"] >= 1
    assert set(body["latency_ms"].keys()) == {"p50", "p95", "p99"}
    assert body["latency_ms"]["p95"] >= body["latency_ms"]["p50"]


def test_rate_limiting_returns_429(monkeypatch):
    monkeypatch.setattr(main, "RATE_LIMIT_PER_MINUTE", 2)
    monkeypatch.setattr(main, "_MEM_RATE", {})
    monkeypatch.setattr(cache, "REDIS_URL", "")
    monkeypatch.setattr(cache, "_client", None)

    body = {"format": "T20", "innings": 2, "score": 90, "wickets": 3, "overs": 10.0, "target": 180}
    assert client.post("/predict", json=body).status_code == 200
    assert client.post("/predict", json=body).status_code == 200
    r3 = client.post("/predict", json=body)
    assert r3.status_code == 429
    assert r3.headers.get("Retry-After") == "60"
    # /health stays exempt
    assert client.get("/health").status_code == 200


def test_cache_delete_prefix_uses_scan():
    class FakeScanRedis:
        def __init__(self):
            self.keys = {"wp:matches:1": "a", "wp:matches:2": "b", "wp:pred:1": "c"}

        def scan_iter(self, match=None, count=None):
            prefix = match.rstrip("*")
            return [k for k in list(self.keys) if k.startswith(prefix)]

        def delete(self, *keys):
            n = 0
            for k in keys:
                if self.keys.pop(k, None) is not None:
                    n += 1
            return n

    fake = FakeScanRedis()
    orig_url, orig_client, orig_failed = cache.REDIS_URL, cache._client, cache._client_failed
    try:
        cache.REDIS_URL = "redis://fake"
        cache._client = fake
        cache._client_failed = False
        removed = cache.delete_prefix("wp:matches:")
        assert removed == 2
        assert list(fake.keys.keys()) == ["wp:pred:1"]
    finally:
        cache.REDIS_URL, cache._client, cache._client_failed = orig_url, orig_client, orig_failed


def test_gzip_compression_on_batch_response():
    states = [
        {"format": "T20", "innings": 2, "score": 50 + i, "wickets": 2, "overs": 10.0, "target": 180}
        for i in range(10)
    ]
    r = client.post("/predict/batch", json=states, headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    assert r.headers.get("content-encoding") == "gzip"
    assert len(r.json()) == 10


def test_security_headers_present():
    r = client.get("/health")
    assert r.status_code == 200
    assert r.headers.get("x-content-type-options") == "nosniff"
    assert r.headers.get("x-frame-options") == "DENY"
    assert "strict-transport-security" in r.headers
    assert "content-security-policy" in r.headers


def test_backpressure_returns_503(monkeypatch):
    monkeypatch.setattr(main, "MAX_CONCURRENT_REQUESTS", 1)
    monkeypatch.setattr(main, "_IN_FLIGHT", 1)
    r = client.post("/predict", json={"format": "T20", "innings": 2, "score": 90,
                                      "wickets": 3, "overs": 10.0, "target": 180})
    assert r.status_code == 503
    assert r.headers.get("retry-after") == "5"
