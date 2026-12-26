"""Optional Postgres (Supabase) access for match and delivery history.

The win-probability model stays a local artifact; the database holds the
historical ball-by-ball states the app reads from. If DATABASE_URL is not set
the API still serves /predict and returns 503 from the /matches endpoints.
"""
import os
from contextlib import contextmanager
from typing import Any

DATABASE_URL = os.environ.get("DATABASE_URL") or os.environ.get("SUPABASE_DB_URL")

_pool = None


def available() -> bool:
    return bool(DATABASE_URL)


def _get_pool():
    global _pool
    if _pool is None:
        if not DATABASE_URL:
            raise RuntimeError("DATABASE_URL is not set")
        from psycopg_pool import ConnectionPool

        _pool = ConnectionPool(DATABASE_URL, min_size=1, max_size=4, open=True)
    return _pool


def close_pool() -> None:
    global _pool
    if _pool is not None:
        _pool.close()
        _pool = None


@contextmanager
def cursor():
    with _get_pool().connection() as conn:
        with conn.cursor() as cur:
            yield cur


def _rows(cur) -> list[dict[str, Any]]:
    cols = [d.name for d in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def list_matches(fmt: str | None = None, limit: int = 20, offset: int = 0) -> tuple[list[dict], int]:
    with cursor() as cur:
        if fmt:
            cur.execute(
                "select match_key, match_type, match_date, chasing_team, target, chase_won, "
                "count(*) over() as _total_count "
                "from matches where match_type = %s "
                "order by match_date desc limit %s offset %s",
                (fmt, limit, offset))
        else:
            cur.execute(
                "select match_key, match_type, match_date, chasing_team, target, chase_won, "
                "count(*) over() as _total_count "
                "from matches order by match_date desc limit %s offset %s",
                (limit, offset))
        rows = _rows(cur)
        total = int(rows[0]["_total_count"]) if rows else 0
        for r in rows:
            r.pop("_total_count", None)
        return rows, total


def get_match(match_key: str) -> dict | None:
    with cursor() as cur:
        cur.execute(
            "select match_key, match_type, gender, match_date, venue, city, competition, "
            "chasing_team, target, total_balls, chase_won from matches where match_key = %s",
            (match_key,))
        rows = _rows(cur)
        return rows[0] if rows else None


def chase_states(match_key: str, limit: int = 500, offset: int = 0) -> tuple[list[dict], int]:
    with cursor() as cur:
        cur.execute(
            "select seq, ball, score, wickets, runs_required, balls_remaining, "
            "count(*) over() as _total_count "
            "from deliveries where match_key = %s order by seq limit %s offset %s",
            (match_key, limit, offset))
        rows = _rows(cur)
        total = int(rows[0]["_total_count"]) if rows else 0
        for r in rows:
            r.pop("_total_count", None)
        return rows, total


def state_at(match_key: str, seq: int) -> dict | None:
    with cursor() as cur:
        cur.execute(
            "select d.match_key, d.seq, d.ball, d.score, d.wickets, d.runs_required, "
            "d.balls_remaining, m.match_type, m.target, m.total_balls, m.chasing_team "
            "from deliveries d join matches m using (match_key) "
            "where d.match_key = %s and d.seq = %s",
            (match_key, seq))
        rows = _rows(cur)
        return rows[0] if rows else None
