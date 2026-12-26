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
