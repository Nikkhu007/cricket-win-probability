# Model card: chase win probability (T20 and ODI)

**Version:** 0.1.0, trained 2026-12-26
**Task:** given the state of a run chase, the probability the chasing side wins.
**Owner:** Nikhil Borse. Built as Phase 1 of a cricket companion app.

## Data

Cricsheet ball-by-ball JSON, ODC-By licence: ODI archive (men + women),
T20I archive (men + women), IPL, BBL. 9,993 usable chases, 1.50M delivery rows,
2002-06-27 to 2026-12-21. Dropped: ties, no-results, revised (DLS) targets,
super overs, matches without a second innings.

One row per delivery of the second innings, describing the state *before* that
ball. The label is the match result for the chasing team, repeated on every row
of that chase.

## Splits (by match, not by ball)

| Window | T20 | ODI |
|---|---|---|
| Train (before 2021-01-01) | 2,345 matches / 266,066 balls | 1,801 / 465,736 |
| Calibration (2021-2022) | 1,186 / 130,433 | 288 / 74,066 |
| Test (2023-01-01 onwards) | 3,687 / 395,753 | 686 / 169,714 |

## Model

Degree-2 polynomial expansion of six state features, standardised, logistic
regression (C = 0.1 for T20, 0.5 for ODI, chosen on the calibration window),
then isotonic calibration fitted on the calibration window.

Features: runs required, balls remaining, wickets remaining, required run rate,
current run rate, and their difference.

## Test performance (2023-2026, untouched)

| Metric | T20 | ODI |
|---|---|---|
| Accuracy | 0.8288 | 0.8105 |
| Log loss | 0.3476 | 0.3931 |
| Brier | 0.1140 | 0.1257 |
| AUC | 0.9225 | 0.9049 |
| ECE (10 bins) | 0.0209 | 0.0200 |
| Close states (0.3 < p < 0.7): accuracy | 0.5863 | 0.5887 |

Candidates rejected on the calibration window, with their test log loss for
reference: logistic without interactions (T20 0.3560, ODI 0.3858),
histogram gradient boosting (T20 0.4155, ODI 0.4453).

## Intended use

A live app showing win probability ball by ball, and pre-match/innings
projections. Not for betting markets, not a substitute for a full resource
model (DLS), and not validated on matches with rain revisions.

## Failure modes

- Blowouts are easy; close states are hard (accuracy 0.59 there).
- No team strength, venue or player information, so equal states get equal
  probabilities regardless of who is batting.
- Training data is internationals plus IPL/BBL; other leagues and second XI
  matches may drift.
- Output is clipped to [0.01, 0.99] so a live UI never shows certainty.

## Retraining

`python src/ingest.py && python src/train.py`. Both are deterministic given the
same Cricsheet snapshot (fixed random_state, no sampling).
