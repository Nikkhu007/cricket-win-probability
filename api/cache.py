"""Optional Redis caching layer for the win-probability API.

Controlled by REDIS_URL (e.g. redis://localhost:6379/0). If unset or if Redis
is unreachable, every operation fails soft so the API keeps serving normally.
"""
import json
import logging
import os
from typing import Any

log = logging.getLogger(__name__)

REDIS_URL = os.environ.get("REDIS_URL", "").strip()
DEFAULT_TTL = int(os.environ.get("CACHE_TTL_SECONDS", "300"))
DB_TTL = int(os.environ.get("DB_CACHE_TTL_SECONDS", "60"))

_client = None
_client_failed = False


def available() -> bool:
    return bool(REDIS_URL) and not _client_failed


def _get_client():
    global _client, _client_failed
    if _client is not None:
        return _client
    if not REDIS_URL or _client_failed:
        return None
    try:
        import redis

        _client = redis.Redis.from_url(
            REDIS_URL,
            decode_responses=True,
            socket_connect_timeout=1.0,
            socket_timeout=1.0,
        )
        return _client
    except Exception as exc:
        log.warning("Redis unavailable (%s); caching disabled", exc)
        _client_failed = True
        return None


def get_json(key: str) -> Any | None:
    client = _get_client()
    if client is None:
        return None
    try:
        raw = client.get(key)
        return json.loads(raw) if raw is not None else None
    except Exception as exc:
        log.debug("Redis GET %s failed: %s", key, exc)
        return None


def set_json(key: str, value: Any, ttl: int | None = None) -> bool:
    client = _get_client()
    if client is None:
        return False
    try:
        client.setex(key, ttl if ttl is not None else DEFAULT_TTL, json.dumps(value, default=str))
        return True
    except Exception as exc:
        log.debug("Redis SETEX %s failed: %s", key, exc)
        return False


def delete(key: str) -> bool:
    client = _get_client()
    if client is None:
        return False
    try:
        client.delete(key)
        return True
    except Exception as exc:
        log.debug("Redis DELETE %s failed: %s", key, exc)
        return False


def delete_prefix(prefix: str) -> int:
    """Invalidate all keys matching prefix using non-blocking SCAN."""
    client = _get_client()
    if client is None:
        return 0
    removed = 0
    try:
        batch = []
        for key in client.scan_iter(match=f"{prefix}*", count=200):
            batch.append(key)
            if len(batch) >= 200:
                removed += int(client.delete(*batch))
                batch.clear()
        if batch:
            removed += int(client.delete(*batch))
    except Exception as exc:
        log.debug("Redis SCAN/DELETE %s* failed: %s", prefix, exc)
    return removed


def incr_window(key: str, window_seconds: int) -> int | None:
    """Increment a rate-limit counter for the current window. Returns None if Redis unavailable."""
    client = _get_client()
    if client is None:
        return None
    try:
        pipe = client.pipeline()
        pipe.incr(key)
        pipe.expire(key, window_seconds, nx=True)
        count, _ = pipe.execute()
        return int(count)
    except Exception as exc:
        log.debug("Redis rate-limit %s failed: %s", key, exc)
        return None


def predict_key(state) -> str:
    return (
        f"wp:pred:v1:{state.format}:{state.score}:{state.wickets}:"
        f"{state.overs}:{state.target}:{state.balls_per_over}"
    )


def health_info() -> dict[str, Any]:
    if not REDIS_URL:
        return {"enabled": False}
    client = _get_client()
    if client is None:
        return {"enabled": True, "ok": False}
    try:
        return {"enabled": True, "ok": bool(client.ping())}
    except Exception:
        return {"enabled": True, "ok": False}


def close() -> None:
    global _client
    if _client is not None:
        try:
            _client.close()
        except Exception:
            pass
        _client = None
