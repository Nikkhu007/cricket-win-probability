"""Fantasy XI: Dream11 T20 points, projection, optimizer, backtest.

Points follow the public Dream11 T20 card (as reproduced by CricJosh, checked
21 Nov 2026, and dream11app.live, checked 4 Nov 2026):
  batting   run +1, four +4, six +6, milestones 25/50/75/100 -> +4/+8/+12/+16
            (highest milestone only), duck (out for 0) -2
            strike rate (10+ balls): >170 +6, 150-170 +4, 130-150 +2,
            60-70 -2, 50-60 -4, <50 -6
  bowling   wicket +30, dot ball +1, maiden +12
            economy (2+ overs): <5 +6, 5-6 +4, 6-7 +2, 10-11 -2, 11-12 -4, >12 -6
  fielding  catch +8 (3-catch bonus +4), stumping +12, run out +6
  lineup    playing XI +4

Two rules differ between sources and are recorded as assumptions:
  * wicket value: 30 on the current public card, 25 in older write-ups.
  * an extra +8 for an lbw/bowled wicket appears in some summaries and not in
    the current card; it is NOT applied here (see POINTS_LBW_BONUS).

    python src/fantasy.py --backtest --since 2023-01-01 --limit 400
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import random
from collections import defaultdict

import numpy as np
import pandas as pd

POINTS_LBW_BONUS = 0  # set to 8 to apply the older lbw/bowled bonus

ROLE_QUOTAS = {  # Dream11 T20 XI: min, max
    "WK": (1, 4),
    "BAT": (3, 6),
    "AR": (1, 4),
    "BOWL": (3, 6),
}
MAX_PER_TEAM = 7
XI_SIZE = 11


def strike_rate_points(runs, balls):
    if balls < 10:
        return 0
    sr = runs * 100.0 / balls
    if sr > 170:
        return 6
    if sr > 150:
        return 4
    if sr >= 130:
        return 2
    if 60 <= sr <= 70:
        return -2
    if 50 <= sr < 60:
        return -4
    if sr < 50:
        return -6
    return 0


def economy_points(runs, balls):
    if balls < 12:
        return 0
    eco = runs * 6.0 / balls
    if eco < 5:
        return 6
    if eco < 6:
        return 4
    if eco <= 7:
        return 2
    if 10 <= eco <= 11:
        return -2
    if 11 < eco <= 12:
        return -4
    if eco > 12:
        return -6
    return 0


def batting_points(r):
    pts = r["runs"] + 4 * r["fours"] + 6 * r["sixes"]
    for milestone, bonus in ((100, 16), (75, 12), (50, 8), (25, 4)):
        if r["runs"] >= milestone:
            pts += bonus
            break
    if r["out"] and r["runs"] == 0:
        pts -= 2
    pts += strike_rate_points(r["runs"], r["balls"])
    return pts


def bowling_points(r):
    pts = 30 * r["wickets"] + r["bowl_dots"] + 12 * r["maidens"]
    pts += POINTS_LBW_BONUS * r["lbw_bowled"]
    pts += economy_points(r["bowled_runs"], r["bowled_balls"])
    for wickets, bonus in ((5, 16), (4, 8), (3, 4)):
        if r["wickets"] >= wickets:
            pts += bonus
            break
    return pts


def fielding_points(r):
    pts = 8 * r["catches"] + 12 * r["stumpings"] + 6 * r["runouts"]
    if r["catches"] >= 3:
        pts += 4
    return pts


def add_points(df):
    df = df.copy()
    df["bat_pts"] = df.apply(batting_points, axis=1)
    df["bowl_pts"] = df.apply(bowling_points, axis=1)
    df["field_pts"] = df.apply(fielding_points, axis=1)
    df["points"] = df["bat_pts"] + df["bowl_pts"] + df["field_pts"] + 4  # playing XI
    return df


def load(paths):
    frames = [pd.read_parquet(p) for p in paths]
    df = pd.concat(frames, ignore_index=True)
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    df = df.dropna(subset=["date"])
    return add_points(df)


def infer_roles(df):
    """Role from behaviour, since Cricsheet has no roles.

    keeper: any stumping, or the most catches behind is unknowable here, so
            stumpings only.
    bowler: bowls in at least half of appearances.
    all-rounder: bowls in at least a quarter of appearances and bats in the top 7.
    batter: everyone else.
    """
    g = df.groupby("player")
    bowl_only = df[df["bowled_balls"] > 0].groupby("player")["match_id"].nunique()
    agg = pd.DataFrame(
        {
            "apps": g["match_id"].nunique(),
            "stumpings": g["stumpings"].sum(),
            "bat_pos": g["bat_pos"].mean(),
        }
    )
    agg["bowl_apps"] = bowl_only.reindex(agg.index).fillna(0)
    agg["bowl_share"] = agg["bowl_apps"] / agg["apps"].clip(lower=1)

    def role(r):
        if r["stumpings"] >= 3:
            return "WK"
        if r["bowl_share"] >= 0.5 and r["bat_pos"] >= 7.5:
            return "BOWL"
        if r["bowl_share"] >= 0.25 and r["bat_pos"] <= 7:
            return "AR"
        if r["bowl_share"] >= 0.5:
            return "BOWL"
        return "BAT"

    agg["role"] = agg.apply(role, axis=1)
    return agg["role"].to_dict()


def index_players(df):
    """player -> (dates, bat, bowl, field) arrays sorted by date, built once."""
    out = {}
    for player, rows in df.sort_values("date").groupby("player"):
        out[player] = (
            rows["date"].to_numpy(),
            rows["bat_pts"].to_numpy(dtype=float),
            rows["bowl_pts"].to_numpy(dtype=float),
            rows["field_pts"].to_numpy(dtype=float),
        )
    return out


def venue_factors(df, min_innings=5, k=8.0):
    """Per-player, per-venue multiplier on total points, shrunk toward the player's own mean.

    Only venues where the player has at least min_innings innings get a factor.
    """
    g = df.groupby("player")["points"]
    overall = g.mean()
    out = {}
    for (player, venue), rows in df.groupby(["player", "venue"]):
        n = len(rows)
        if n < min_innings or not venue:
            continue
        base = overall.get(player, 0.0)
        if base <= 0:
            continue
        f = (rows["points"].sum() + k * base) / ((n + k) * base)
        out[(player, venue)] = float(min(max(f, 0.8), 1.25))
    return out


def project_fast(idx, role_base, match_date, players, roles, half_life_days=120, shrink=6.0, window=25, venue=None, vfac=None):
    md = np.datetime64(match_date)
    out = {}
    for player in players:
        role = roles.get(player, "BAT")
        entry = idx.get(player)
        if entry is None:
            out[player] = float(np.sum(role_base.get(role, np.zeros(3))) + 4)
            continue
        dates, bat, bowl, field = entry
        mask = dates < md
        if not mask.any():
            out[player] = float(np.sum(role_base.get(role, np.zeros(3))) + 4)
            continue
        dates, bat, bowl, field = dates[mask][-window:], bat[mask][-window:], bowl[mask][-window:], field[mask][-window:]
        age = (md - dates).astype("timedelta64[D]").astype(float).clip(min=0)
        w = 0.5 ** (age / half_life_days)
        w = w / w.sum()
        comp = np.array([(bat * w).sum(), (bowl * w).sum(), (field * w).sum()])
        n_eff = 1.0 / (w ** 2).sum()
        base = role_base.get(role, comp)
        est = (comp * n_eff + base * shrink) / (n_eff + shrink)
        val = float(est.sum() + 4)
        if venue and vfac:
            val *= vfac.get((player, venue), 1.0)
        out[player] = val
    return out


def project(history, match_date, roles, half_life_days=120, shrink=6.0, window=25):
    """Expected points per player from innings strictly before match_date.

    Recency-weighted mean of each component, shrunk toward the player's
    role-and-position baseline so a two-innings sample cannot run away with it.
    """
    past = history[history["date"] < match_date]
    if past.empty:
        return {}
    out = {}
    baselines = (
        past.groupby("player")[["bat_pts", "bowl_pts", "field_pts"]].mean().mean(axis=1)
    )
    role_base = past.assign(role=past["player"].map(roles)).groupby("role")[
        ["bat_pts", "bowl_pts", "field_pts"]
    ].mean()

    for player, rows in past.groupby("player"):
        rows = rows.sort_values("date").tail(window)
        if rows.empty:
            continue
        age = (match_date - rows["date"]).dt.days.clip(lower=0).to_numpy()
        w = 0.5 ** (age / half_life_days)
        w = w / w.sum()
        comp = (rows[["bat_pts", "bowl_pts", "field_pts"]].to_numpy() * w[:, None]).sum(axis=0)
        n_eff = 1.0 / (w**2).sum()
        role = roles.get(player, "BAT")
        base = role_base.loc[role].to_numpy() if role in role_base.index else comp
        est = (comp * n_eff + base * shrink) / (n_eff + shrink)
        val = float(est.sum() + 4)
        if venue and vfac:
            val *= vfac.get((player, venue), 1.0)
        out[player] = val
    return out


def involvement(sub):
    return (
        (sub["balls"] > 0) | (sub["runs"] > 0) | (sub["bowled_balls"] > 0)
        | (sub["catches"] > 0) | (sub["stumpings"] > 0) | (sub["runouts"] > 0) | (sub["out"] > 0)
    )


def played_map(df):
    """match_id -> set of players who actually took part, per team."""
    inv = df[involvement(df)]
    out = {}
    for (mid, team), g in inv.groupby(["match_id", "team"]):
        out.setdefault((mid, team), set()).update(g["player"])
    return out


def team_history(df, played):
    """team -> [(date, match_id, players)] sorted by date, built once."""
    out = defaultdict(list)
    for (mid, team), players in played.items():
        out[team].append((mid, players))
    dates = df.groupby("match_id")["date"].first().to_dict()
    for team, items in out.items():
        items.sort(key=lambda it: dates.get(it[0], pd.Timestamp("2000-01-01")))
        out[team] = [(dates.get(mid), mid, players) for mid, players in items]
    return out


def predict_lineup(df, team, date, played, lookback=8, proj=None, roles=None, hist_index=None):
    """Suggested XI before the toss: who this team picked in its last few matches.

    Recency-weighted selection frequency, then the best projected players to
    fill any gap. Returns (players, confidence) where confidence is the mean
    selection rate of the eleven.
    """
    if hist_index is not None:
        past = [(d, mid, pl) for d, mid, pl in hist_index.get(team, []) if d < date][-lookback:]
    else:
        past = [
            (d, mid, played.get((mid, team), set()))
            for mid, d in df[(df["team"] == team) & (df["date"] < date)][["match_id", "date"]]
            .drop_duplicates()
            .sort_values("date")
            .tail(lookback)
            .itertuples(index=False, name=None)
        ]
    if not past:
        return [], 0.0
    weights = [0.85 ** (len(past) - 1 - i) for i in range(len(past))]
    counts, total = defaultdict(float), sum(weights)
    for (_, _, players), w in zip(past, weights):
        for player in players:
            counts[player] += w
    ranked = sorted(counts.items(), key=lambda kv: -kv[1])
    xi = [p for p, _ in ranked[:11]]
    if len(xi) < 11 and proj:
        for p in sorted(proj, key=lambda x: -proj[x]):
            if p not in xi:
                xi.append(p)
            if len(xi) == 11:
                break
    conf = float(np.mean([counts.get(p, 0.0) / total for p in xi])) if xi else 0.0
    return xi[:11], conf


def h2h_index(path="data/processed/h2h_all.parquet"):
    """(batter, bowler) -> arrays of date, balls, runs, outs, sorted by date."""
    import os
    if not os.path.exists(path):
        return {}
    h = pd.read_parquet(path)
    h["date"] = pd.to_datetime(h["date"], errors="coerce")
    h = h.dropna(subset=["date"]).sort_values("date")
    out = {}
    for (bat, bowl), rows in h.groupby(["batter", "bowler"]):
        out[(bat, bowl)] = (
            rows["date"].to_numpy(),
            rows["balls"].to_numpy(dtype=float),
            rows["runs"].to_numpy(dtype=float),
            rows["outs"].to_numpy(dtype=float),
        )
    return out


def h2h_factors(h2h, batters, bowlers_by_side, side_of, stats, match_date,
                min_pair_balls=12, min_total_balls=30, k=20.0):
    """Matchup multiplier per batter from his record against the attack he faces.

    Each opposing bowler is weighted by how often he bowls; pairs under
    min_pair_balls are ignored, and the batter needs min_total_balls of history
    against this attack before any factor is applied. Shrunk with k=20 balls,
    clipped to 0.85-1.15.
    """
    md = np.datetime64(match_date)
    out = {}
    for bat in batters:
        side = side_of.get(bat)
        opp = [b for b in batters if side_of.get(b) != side and stats.get(b, {}).get("bowl_share", 0) > 0.2]
        if not opp:
            continue
        weights = np.array([max(stats.get(b, {}).get("bowl_share", 0.0), 0.05) for b in opp])
        weights = weights / weights.sum()
        balls_tot = runs_tot = outs_tot = 0.0
        per_bowler = []
        for bowler, w in zip(opp, weights):
            entry = h2h.get((bat, bowler))
            if entry is None:
                per_bowler.append((w, 0.0, 0.0, 0.0))
                continue
            dates, balls, runs, outs = entry
            mask = dates < md
            b = float(balls[mask].sum())
            r = float(runs[mask].sum())
            o = float(outs[mask].sum())
            per_bowler.append((w, b, r, o))
            if b >= min_pair_balls:
                balls_tot += b
                runs_tot += r
                outs_tot += o
        if balls_tot < min_total_balls:
            continue
        # shrunk runs-per-ball against this attack, compared with a par 1.25
        base = 1.25
        shrunk = (runs_tot + k * base) / (balls_tot + k)
        f = float(min(max(shrunk / base, 0.85), 1.15))
        if abs(f - 1.0) > 1e-6:
            out[bat] = f
    return out


def match_roles(players, stats):
    """Roles for one match's squad, forced into a shape a legal XI can meet.

    stats: player -> dict(apps, bowl_share, stumpings, catches, bat_pos)
    """
    out = {}
    for p in players:
        st = stats.get(p, {})
        share = st.get("bowl_share", 0.0)
        pos = st.get("bat_pos", 8.0)
        if share >= 0.5 and pos >= 7.5:
            out[p] = "BOWL"
        elif share >= 0.25 and pos <= 7:
            out[p] = "AR"
        elif share >= 0.5:
            out[p] = "BOWL"
        else:
            out[p] = "BAT"
    # a keeper: most stumpings, else the batter with the most catches
    keepers = sorted(players, key=lambda p: (-stats.get(p, {}).get("stumpings", 0), -stats.get(p, {}).get("catches", 0)))
    if keepers and out.get(keepers[0]) != "WK":
        k = keepers[0]
        if stats.get(k, {}).get("stumpings", 0) > 0 or stats.get(k, {}).get("catches", 0) >= 5:
            out[k] = "WK"
    if "WK" not in out.values():
        # nobody keeps in this squad: the least bowling-oriented batter stands in
        cand = sorted([p for p in players if out[p] == "BAT"], key=lambda p: stats.get(p, {}).get("bat_pos", 8))[:1]
        for p in cand:
            out[p] = "WK"
    if "AR" not in out.values():
        cand = sorted([p for p in players if out[p] == "BOWL"], key=lambda p: stats.get(p, {}).get("bat_pos", 9))[:1]
        for p in cand:
            out[p] = "AR"
    while sum(1 for v in out.values() if v == "BOWL") < 3:
        cand = sorted([p for p in players if out[p] == "BAT"], key=lambda p: -stats.get(p, {}).get("bowl_share", 0))[:1]
        if not cand:
            break
        out[cand[0]] = "BOWL"
    return out


def player_stats(df):
    g = df.groupby("player")
    bowl_apps = df[df["bowled_balls"] > 0].groupby("player")["match_id"].nunique()
    st = pd.DataFrame({"apps": g["match_id"].nunique(), "stumpings": g["stumpings"].sum(),
                       "catches": g["catches"].sum(), "bat_pos": g["bat_pos"].mean()})
    st["bowl_apps"] = bowl_apps.reindex(st.index).fillna(0)
    st["bowl_share"] = st["bowl_apps"] / st["apps"].clip(lower=1)
    return st.to_dict("index")


def legal(xi, teams, roles):
    if len(xi) != XI_SIZE:
        return False
    counts = defaultdict(int)
    for p in xi:
        counts[roles.get(p, "BAT")] += 1
    for role, (lo, hi) in ROLE_QUOTAS.items():
        if not (lo <= counts[role] <= hi):
            return False
    per_team = defaultdict(int)
    for p in xi:
        per_team[teams[p]] += 1
    return all(v <= MAX_PER_TEAM for v in per_team.values())


def _violations(xi, teams, roles, prices=None, budget=100.0):
    counts = defaultdict(int)
    per_team = defaultdict(int)
    for p in xi:
        counts[roles.get(p, "BAT")] += 1
        per_team[teams[p]] += 1
    v = 0
    for role, (lo, hi) in ROLE_QUOTAS.items():
        v += max(0, lo - counts[role]) + max(0, counts[role] - hi)
    v += max(0, len(xi) - XI_SIZE)
    v += sum(max(0, c - MAX_PER_TEAM) for c in per_team.values())
    if prices:
        over = sum(prices.get(p, 9.0) for p in xi) - budget
        if over > 0:
            v += 1 + int(over * 4)  # a credit overrun is a hard fail, not a nudge
    return v


def price_map(proj, lo=6.5, hi=9.5):
    """Credit proxy: prices spread over the squad by projected points."""
    if not proj:
        return {}
    vals = sorted(proj.values())
    n = len(vals)
    out = {}
    for p, v in proj.items():
        rank = sum(1 for x in vals if x <= v) / n
        out[p] = round(lo + (hi - lo) * rank, 1)
    return out


def optimize(proj, teams, roles, tries=60, rng=None, penalty=200.0, prices=None, budget=100.0):
    """Greedy seed, then single-swap hill climbing on points minus a quota penalty."""
    rng = rng or random.Random(0)
    pool = [p for p in proj if p in teams]
    if len(pool) < XI_SIZE:
        return None
    best, best_score = None, -1e18

    def construct():
        """Fill the quotas first, then the best remaining players under the caps."""
        by_role = defaultdict(list)
        for p in sorted(pool, key=lambda p: -proj[p]):
            by_role[roles.get(p, "BAT")].append(p)
        xi, per_team, counts = [], defaultdict(int), defaultdict(int)

        def take(p):
            xi.append(p)
            per_team[teams[p]] += 1
            counts[roles.get(p, "BAT")] += 1

        for role, (lo, hi) in ROLE_QUOTAS.items():
            for p in by_role[role]:
                if counts[role] >= lo:
                    break
                if per_team[teams[p]] < MAX_PER_TEAM:
                    take(p)
        for p in sorted(pool, key=lambda p: -proj[p]):
            if len(xi) >= XI_SIZE:
                break
            if p in xi:
                continue
            role = roles.get(p, "BAT")
            if counts[role] >= ROLE_QUOTAS[role][1] or per_team[teams[p]] >= MAX_PER_TEAM:
                continue
            if prices and sum(prices.get(q, 9.0) for q in xi) + prices.get(p, 9.0) > budget:
                continue
            take(p)
        return xi

    for _ in range(max(1, tries // 10)):
        seed_xi = construct()
        if len(seed_xi) < XI_SIZE:
            break
        xi = seed_xi
        score = sum(proj[p] for p in xi) - penalty * _violations(xi, teams, roles, prices, budget)
        improved = True
        while improved:
            improved = False
            for i in range(len(xi)):
                for cand in pool:
                    if cand in xi:
                        continue
                    trial = xi[:i] + [cand] + xi[i + 1 :]
                    s2 = sum(proj[p] for p in trial) - penalty * _violations(trial, teams, roles, prices, budget)
                    if s2 > score + 1e-9:
                        xi, score = trial, s2
                        improved = True
        if _violations(xi, teams, roles, prices, budget) == 0 and score > best_score:
            best, best_score = xi, score

    for _ in range(0):
        order = sorted(pool, key=lambda p: (-proj[p] + rng.uniform(-4, 4),))
        xi = order[:XI_SIZE]
        score = sum(proj[p] for p in xi) - penalty * _violations(xi, teams, roles, prices, budget)
        improved = True
        while improved:
            improved = False
            for i in range(len(xi)):
                for cand in pool:
                    if cand in xi:
                        continue
                    trial = xi[:i] + [cand] + xi[i + 1 :]
                    s2 = sum(proj[p] for p in trial) - penalty * _violations(trial, teams, roles, prices, budget)
                    if s2 > score + 1e-9:
                        xi, score = trial, s2
                        improved = True
        if _violations(xi, teams, roles, prices, budget) == 0 and score > best_score:
            best, best_score = xi, score
    return best


def random_legal(pool, teams, roles, rng, tries=200):
    for _ in range(tries):
        xi = rng.sample(pool, XI_SIZE) if len(pool) >= XI_SIZE else None
        if xi and legal(xi, teams, roles):
            return xi
    return None


def backtest(df, since, limit=0, seed=7, lineups=False, use_h2h=True):
    roles = infer_roles(df)
    matches = (
        df[(df["date"] >= since) & (df["date"] < pd.Timestamp("2027-01-01"))]
        .groupby("match_id")
        .agg(date=("date", "first"), teams=("team", "first"), n=("player", "nunique"))
        .reset_index()
    )
    matches = matches.sort_values("date")
    if limit:
        matches = matches.tail(limit)
    idx = index_players(df)
    stats = player_stats(df)
    vfac = venue_factors(df)
    h2h = h2h_index() if use_h2h else {}
    played = played_map(df) if lineups else {}
    hist_index = team_history(df, played) if lineups else None
    pre = df[df["date"] < pd.Timestamp(since)]
    role_base = {
        role: group[["bat_pts", "bowl_pts", "field_pts"]].mean().to_numpy()
        for role, group in pre.assign(role=pre["player"].map(roles)).groupby("role")
    }
    rng = random.Random(seed)
    rows = []
    skipped = {"thin_history": 0, "no_legal_xi": 0, "small_squad": 0}
    for _, m in matches.iterrows():
        sub = df[df["match_id"] == m["match_id"]]
        # one row per player per match: the innings rows are summed, since a
        # player's batting and bowling usually land in different innings
        sub = sub.groupby(["player", "team"], as_index=False).agg(
            points=("points", "sum"), balls=("balls", "sum"), runs=("runs", "sum"),
            bowled_balls=("bowled_balls", "sum"), catches=("catches", "sum"),
            stumpings=("stumpings", "sum"), runouts=("runouts", "sum"),
            out=("out", "sum"), bat_pos=("bat_pos", "min"),
        )
        # Cricsheet sometimes names a full squad, not the XI: keep the eleven per
        # side who actually did something, padded by batting position.
        involved = (
            (sub["balls"] > 0) | (sub["runs"] > 0) | (sub["bowled_balls"] > 0)
            | (sub["catches"] > 0) | (sub["stumpings"] > 0) | (sub["runouts"] > 0) | (sub["out"] > 0)
        )
        keep = []
        for _, g in sub.assign(play=involved).groupby("team"):
            keep.append(g.sort_values(["play", "bat_pos"], ascending=[False, True]).head(XI_SIZE))
        if not keep:
            skipped["small_squad"] += 1
            continue
        sub = pd.concat(keep)
        actual = dict(zip(sub["player"], sub["points"]))
        teams = dict(zip(sub["player"], sub["team"]))
        if len(actual) < 22:
            skipped["small_squad"] += 1
            continue
        venue = str(df.loc[df["match_id"] == m["match_id"], "venue"].iloc[0])
        proj = project_fast(idx, role_base, m["date"], list(actual), roles, venue=venue, vfac=vfac)
        if len(proj) < 22:
            skipped["thin_history"] += 1
            continue
        if lineups:
            # pick from predicted lineups, not the actual ones
            pool_players, confs = [], []
            for team in sorted(set(teams.values())):
                xi_pred, conf = predict_lineup(df, team, m["date"], played, proj=proj, hist_index=hist_index)
                pool_players += xi_pred
                confs.append(conf)
            if len(pool_players) < XI_SIZE:
                skipped["no_legal_xi"] += 1
                continue
            proj = {p: proj.get(p, 0.0) for p in pool_players}
            teams_p = {p: teams.get(p, "?") for p in pool_players}
            if any(t == "?" for t in teams_p.values()):
                # a predicted player with no row in this match: attach his side
                side = {}
                for t in sorted(set(teams.values())):
                    for p in pool_players:
                        side.setdefault(p, t)
                teams_p = {p: teams.get(p, side[p]) for p in pool_players}
            teams = teams_p
            actual = {p: actual.get(p, 0.0) for p in pool_players}
            lineup_conf = float(np.mean(confs)) if confs else 0.0
            lineup_hit = float(np.mean([1.0 if actual.get(p, 0.0) > 0 else 0.0 for p in pool_players]))
        side_of = dict(zip(sub["player"], sub["team"]))
        fac = h2h_factors(h2h, list(actual), None, side_of, stats, m["date"])
        for p, f in fac.items():
            if p in proj:
                proj[p] *= f
        mroles = match_roles(list(actual), stats)
        prices = price_map(proj)
        xi = optimize(proj, teams, mroles, rng=rng, tries=60)
        xi_budget = optimize(proj, teams, mroles, rng=rng, tries=60, prices=prices, budget=100.0)
        if not xi:
            skipped["no_legal_xi"] += 1
            continue
        rnd = [random_legal(list(actual), teams, mroles, rng) for _ in range(25)]
        rnd = [x for x in rnd if x]
        if not rnd:
            continue
        oracle = sorted(actual, key=lambda p: -actual[p])[:XI_SIZE]
        # captaincy: 2x on the highest projected, 1.5x on the next, both inside the XI
        by_proj = sorted(xi, key=lambda p: -proj[p])
        capt, vc = by_proj[0], by_proj[1]
        base = sum(actual[p] for p in xi)
        base_budget = sum(actual[p] for p in xi_budget) if xi_budget else float("nan")
        cost_budget = sum(prices.get(p, 9.0) for p in xi_budget) if xi_budget else float("nan")
        cost_free = sum(prices.get(p, 9.0) for p in xi)
        xi_c = base + actual[capt] + 0.5 * actual[vc]
        # a random captain and vice-captain from the same XI, for a fair baseline
        rnd_c = []
        for _ in range(20):
            a, b = rng.sample(xi, 2)
            rnd_c.append(base + actual[a] + 0.5 * actual[b])
        oracle_c = base + actual[oracle[0]] + 0.5 * actual[oracle[1]]
        rows.append(
            {
                "match_id": m["match_id"],
                "date": m["date"],
                "captain": capt,
                "vice_captain": vc,
                "xi_points_c": xi_c,
                "random_captain_points": float(np.mean(rnd_c)),
                "oracle_captain_points": oracle_c,
                "xi_points": base,
                "xi_budget_points": base_budget,
                "cost_free": cost_free,
                "cost_budget": cost_budget,
                "venue_covered": bool(venue and any((p, venue) in vfac for p in actual)),
                "h2h_applied": len(fac),
                "lineup_conf": lineup_conf if lineups else float("nan"),
                "lineup_hit": lineup_hit if lineups else float("nan"),
                "random_points": float(np.mean([sum(actual[p] for p in x) for x in rnd])),
                "oracle_points": sum(actual[p] for p in oracle),
                "proj_xi": float(sum(proj[p] for p in xi)),
                "n_players": len(actual),
            }
        )
    res = pd.DataFrame(rows)
    res.attrs["skipped"] = skipped
    res.attrs["venue_cov"] = len({p for p, _ in vfac})
    return res, roles


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--backtest", action="store_true")
    ap.add_argument("--since", default="2023-01-01")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--out", default="reports/fantasy_backtest.json")
    ap.add_argument("--xi", default="")
    ap.add_argument("--lineups", action="store_true")
    ap.add_argument("--no-h2h", action="store_true")
    args = ap.parse_args()

    paths = [
        "data/processed/players_t20.parquet",
        "data/processed/players_ipl.parquet",
        "data/processed/players_bbl.parquet",
    ]
    df = load(paths)
    print(f"loaded {len(df):,} player-innings from {df['match_id'].nunique():,} matches")

    if args.backtest:
        res, roles = backtest(
            df, pd.Timestamp(args.since), limit=args.limit, lineups=args.lineups, use_h2h=not args.no_h2h
        )
        if res.empty:
            print("no matches backtested")
            return
        beat = (res["xi_points"] > res["random_points"]).mean()
        summary = {
            "matches": int(len(res)),
            "since": args.since,
            "xi_mean": float(res["xi_points"].mean()),
            "random_mean": float(res["random_points"].mean()),
            "oracle_mean": float(res["oracle_points"].mean()),
            "lift_vs_random": float(res["xi_points"].mean() - res["random_points"].mean()),
            "beat_random_rate": float(beat),
            "xi_pct_of_oracle": float(res["xi_points"].mean() / res["oracle_points"].mean()),
            "captain": {
                "xi_with_multipliers": float(res["xi_points_c"].mean()),
                "xi_without_multipliers": float(res["xi_points"].mean()),
                "random_captain": float(res["random_captain_points"].mean()),
                "oracle_captain": float(res["oracle_captain_points"].mean()),
                "gain_vs_no_multiplier": float(res["xi_points_c"].mean() - res["xi_points"].mean()),
                "gain_vs_random_captain": float(res["xi_points_c"].mean() - res["random_captain_points"].mean()),
                "share_of_oracle_captain": float(res["xi_points_c"].mean() / res["oracle_captain_points"].mean()),
                "beat_random_captain_rate": float((res["xi_points_c"] > res["random_captain_points"]).mean()),
            },
            "by_season": {
                str(k): {
                    "matches": int(len(g)),
                    "xi": float(g["xi_points"].mean()),
                    "random": float(g["random_points"].mean()),
                    "oracle": float(g["oracle_points"].mean()),
                    "beat": float((g["xi_points"] > g["random_points"]).mean()),
                    "xi_c": float(g["xi_points_c"].mean()),
                    "random_c": float(g["random_captain_points"].mean()),
                }
                for k, g in res.groupby(res["date"].dt.year)
            },
            "h2h": {
                "players_adjusted_per_match": float(res["h2h_applied"].mean()),
                "matches_with_any_adjustment": float((res["h2h_applied"] > 0).mean()),
                "rule": "12+ balls vs an individual bowler, 30+ balls across the attack, shrunk k=20, clipped 0.85-1.15",
            },
            "venue": {
                "players_with_venue_factor": int(res.attrs.get("venue_cov", 0)),
                "matches_with_a_venue_factor": float(res["venue_covered"].mean()) if "venue_covered" in res else None,
                "rule": "5+ innings at the venue, shrunk k=8 toward the player's own mean, clipped to 0.80-1.25",
            },
            "credits": {
                "xi_unconstrained": float(res["xi_points"].mean()),
                "xi_under_100_credits": float(res["xi_budget_points"].mean()),
                "mean_cost_unconstrained": float(res["cost_free"].mean()),
                "mean_cost_constrained": float(res["cost_budget"].mean()),
                "rule": "price proxy 6.5-9.5 by projection percentile, budget 100",
            },
            "lineups": {
                "mode": bool(args.lineups),
                "xi_points": float(res["xi_points"].mean()),
                "random_points": float(res["random_points"].mean()),
                "mean_confidence": float(res["lineup_conf"].mean()) if args.lineups else None,
                "mean_hit_rate": float(res["lineup_hit"].mean()) if args.lineups else None,
                "rule": "selection frequency in the team's last 8 matches, recency-weighted 0.85, gaps filled by projection",
            },
            "skipped": res.attrs.get("skipped", {}),
            "roles": {k: int(v) for k, v in pd.Series(roles).value_counts().items()},
            "assumptions": [
                "Dream11 public T20 card; wicket 30 (some write-ups say 25)",
                "no lbw/bowled bonus (appears in some summaries, not the current card)",
                "highest batting milestone only, not cumulative",
                "XI chosen from the two actual XIs, i.e. after the toss",
                "credits not modelled: Cricsheet carries no prices, so the 100-credit cap is inactive",
                "roles inferred from behaviour (stumpings, bowling share, batting position)",
            ],
        }
        os.makedirs("reports", exist_ok=True)
        with open(args.out, "w") as fh:
            json.dump(summary, fh, indent=2)
        res.to_csv("reports/fantasy_backtest_matches.csv", index=False)
        print(json.dumps({k: v for k, v in summary.items() if k != "by_season"}, indent=2))
        print(json.dumps(summary["by_season"], indent=2))


if __name__ == "__main__":
    main()
