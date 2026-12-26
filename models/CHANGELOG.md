# Model changelog

Every version below was scored on matches from 2023-01-01 onward, split by
match, with the split never leaking a ball from a test match into training.
Numbers are from the report named beside each entry.

## Win probability, chase (v1, 2026-12-26)
Degree-2 logistic on state features, isotonic-calibrated on 2021-2022.
T20 accuracy 0.829, log loss 0.348, ECE 0.021. ODI 0.811, 0.393, 0.020.
Report: `reports/metrics.json`.

## Win probability, first innings (v1.1, 2026-12-26)
Per-ball outcome distributions give a final-total distribution, mapped through
the chase model. T20 accuracy 0.657, log loss 0.617, ECE 0.020; ODI 0.644,
0.625, 0.028. Clearly weaker than the chase model, which is why the app labels
it a projection and shows a likely-total band (20-80 percentile, widened 1.10,
covering 56% of outcomes against a nominal 60%).
Report: `reports/first_innings_metrics.json`.

## Fantasy XI (v2.0, 2026-12-26)
Dream11 T20 points, recency-weighted player form shrunk to a role baseline,
optimizer over the actual XIs. Recommended XI 614.8 points against 538.5 for a
random legal XI (+14.2%), beating random in 78.1% of 3,947 matches, 69.7% of
the best possible XI.
Report: `reports/fantasy_backtest.json`.

## Fantasy XI + venue factors (v2.1)
Per-player per-venue multiplier, 5+ innings, shrunk k=8, clipped 0.80-1.25.
5,329 players carry a factor and 95.5% of matches had one in play.
XI 643.1 (+28.3), beat rate 86.1%. Kept.
Report: `reports/fantasy_backtest.json` (`venue`).

## Fantasy XI + captain and vice-captain (v2.2)
2x on the highest projected player in the XI, 1.5x on the next.
XI with multipliers 763.7 against 643.1 without, +33.0 against a random
captaincy from the same XI, 88.1% of the best possible captaincy. Kept.
Report: `reports/fantasy_backtest.json` (`captain`).

## Fantasy XI + credit proxy (v2.3)
Prices from projection percentile, 6.5-9.5 credits, budget 100.
Constrained XI 643.0 against 643.1 unconstrained: the constraint is real but
inert, because prices are derived from the same projection. Kept as a labelled
proxy, not as a real price model.
Report: `reports/fantasy_backtest.json` (`credits`).

## Fantasy XI on predicted lineups (v2.4)
XI suggested from selection frequency in the team's last 8 matches, then the
optimizer runs on it. Predicted XI 591.9 points (-51.2 against actual lineups),
69.8% of predicted picks actually played, and 1,095 of 3,947 matches could not
be optimised at all from predicted lineups. Useful before the toss, clearly
worse than picking after it.
Report: `reports/fantasy_lineups.json`.

## Not done, and why
- Batter-vs-bowler matchups: needs a separate ball-by-ball pass to build the
  pair table, then a way to weight the opposition attack. Not in this version.
- Real credit prices: no legitimate public source; the proxy stays labelled.
- Live per-player fantasy points: the live feed returns team score, not a
  scorecard, so per-player points during a match are not available from it.

## Fantasy XI + batter-vs-bowler matchups (v2.5, not kept)
Head-to-head table built from the ball-by-ball: 237,293 batter-bowler pairs,
5,639 with 30+ balls, 1,616 players appearing in one. Applied as a multiplier
when a batter had 12+ balls against an individual bowler and 30+ across the
attack (2.5 players adjusted per match, 52.7% of matches touched).
Same 1,182-match sample: 650.5 without matchups, 649.9 with them. No gain, so it
is off by default (`--no-h2h` is the default path; the code is kept for a later
retry with better weighting).
Report: `reports/fantasy_h2h_1200.json` against `reports/fantasy_base_1200.json`.

## Highlights and PWA (v3.0, 2026-12-26)
Match moments computed in the browser from the existing ball-by-ball: the over
that moved the number most, the biggest scoring over, wicket clusters. Text and
numbers only, no video, and the UI says so. PWA shell with manifest, icons and a
service worker that is network-first for navigations (an earlier cache-first
worker served stale pages) and cache-first only for hashed assets.

## Track record (v3.1, 2026-12-26)
The Worker now writes every live call the app shows into KV (one record per
match: opening call, latest call, sample count), resolves it against the result,
and serves it at GET /record. Resolution runs three ways so a call is never left
dangling: the /live poll that sees the match end, any /record read, and a
two-hourly cron that spends an API call only when something is pending.
Unresolved calls expire after three days. The app's Record tab reads it back.
Verified with a test call: POST /call, then /record showed it pending; the test
row was then removed so the public record starts empty.
