# Cricket win probability

Win probability for T20 and ODI run chases, from a live scoreboard state:
score, wickets, overs bowled, target. Trained on ball-by-ball data from
[Cricsheet](https://cricsheet.org), then run entirely in the browser - the
model is a set of lookup tables, so there is no server in the path.

**Live: https://cricket-win-probability-dyk.pages.dev** - win probability and a
first-innings projection for the match being played, replay of any past chase,
a fantasy XI optimiser with its own backtest, and a track record of the live
calls. A small Cloudflare Worker holds the cricket data API key and serves the
live feed; the FastAPI app in `api/` is a reference server for the same model.

## Results

Trained on every chase from 2005-2020, model picked on 2021-2022, scored on
2023-2026. **Splits are by match, never by ball**, so no ball from a test match
is ever seen in training or selection.

| Format | Test matches | Test balls | Accuracy | Log loss | Brier | AUC | Calibration error (ECE) |
|---|---|---|---|---|---|---|---|
| T20  | 3,687 | 395,753 | **0.829** | **0.348** | **0.114** | **0.923** | **0.021** |
| ODI  |   686 | 169,714 | **0.811** | **0.393** | **0.126** | **0.905** | **0.020** |

Reference points on the same test balls:

| Baseline | T20 log loss | ODI log loss |
|---|---|---|
| Always predict the training win rate | 0.691 | 0.693 |
| Logistic on runs required + balls remaining only | 0.478 | 0.493 |
| This model | **0.348** | **0.393** |

Accuracy by stage of the chase (T20): 0.761 in the first third of the chase,
0.853 in the middle, 0.907 in the last third. On genuinely close states
(predicted 30-70%), accuracy is 0.586 with log loss 0.672 - that is where the
model earns its keep, and where a live app should show a bar rather than a number.

Calibration on the untouched test window (T20, isotonic-calibrated):

| Predicted | Observed | Balls |
|---|---|---|
| 0.0-0.1 | 0.023 | 104,817 |
| 0.1-0.2 | 0.151 | 35,743 |
| 0.3-0.4 | 0.324 | 26,467 |
| 0.5-0.6 | 0.459 | 21,355 |
| 0.7-0.8 | 0.713 | 19,732 |
| 0.9-1.0 | 0.979 | 80,557 |

Overall calibration error is 0.021, but the 0.4-0.7 band is optimistic by 5-9
points (0.554 predicted vs 0.459 observed in the 0.5-0.6 bin). That is the
band a live app shows most, so it is the first thing to fix: more calibration
data from the last two years, or a monotone spline instead of isotonic.

Full numbers, per-phase breakdowns and the full reliability table:
[`reports/metrics.json`](reports/metrics.json),
[`reports/calibration_t20_test.csv`](reports/calibration_t20_test.csv),
[`reports/calibration_odi_test.csv`](reports/calibration_odi_test.csv).

## Innings 1 (projection, not a win probability)

Before the chase starts there is no target to chase, so the first innings is
modelled differently: per-ball outcome distributions give a distribution over
the final total, and the chase model is run over that distribution to get the
batting side's win probability. Same splits by match, same 2023+ test window.

| Format | Test matches | Test balls | Accuracy | Log loss | Brier | AUC | ECE |
|---|---|---|---|---|---|---|---|
| T20 | 3,687 | 460,999 | **0.657** | **0.617** | **0.214** | **0.720** | **0.020** |
| ODI |   686 | 199,744 | **0.644** | **0.625** | **0.218** | **0.704** | **0.028** |

**This is clearly weaker than the chase model** (0.657 against 0.829 for T20)
and it stays weaker late: 0.611 / 0.693 / 0.699 by third of the innings, against
0.761 / 0.853 / 0.907 for the chase. That is expected - in the first innings the
result is mostly not decided yet - but it means the first-innings number should
be shown as a projection with a range, not as a confident win probability.

The app does that: the percentage is labelled PROJECTION and sits next to a
20th-80th percentile band of the projected final total. The band is widened by
a factor fitted on the 2021-2022 calibration window (1.10 for both formats) and
covers 56.1% (T20) / 55.7% (ODI) of outcomes on the test window against a
nominal 60%.

Full numbers: [`reports/first_innings_metrics.json`](reports/first_innings_metrics.json).

## API

```bash
curl -s -X POST localhost:8000/predict -H 'Content-Type: application/json' -d '{
  "format": "T20", "innings": 2, "score": 90, "wickets": 3,
  "overs": 10.0, "target": 180
}'
```

```json
{
  "win_probability": 0.5143,
  "lose_probability": 0.4857,
  "runs_required": 90,
  "balls_remaining": 60,
  "wickets_remaining": 7,
  "required_run_rate": 9.0,
  "current_run_rate": 9.0,
  "format": "T20",
  "model": {"name": "Pipeline", "trained_at": "2026-12-26T04:15:57+00:00", "train_window": ["2005-02-17", "2020-12-31"]}
}
```

Other states:

| State | Win probability |
|---|---|
| T20 140/3 after 15, chasing 180 | 0.885 |
| T20 100/6 after 15, chasing 180 | 0.01 |
| ODI 220/5 after 40, chasing 290 | 0.603 |
| ODI 120/2 after 25, chasing 290 | 0.424 |

Endpoints: `POST /predict`, `POST /predict/batch` (up to 500 states),
`GET /health`, `GET /model-info`, and `GET /` for a slider demo page.
Interactive docs at `/docs`.

Output is clipped to 0.01-0.99: a live app should never show 100% while a ball
is still to be bowled.

## Static app (Cloudflare Pages)

**Live: https://cricket-win-probability-dyk.pages.dev**

A mobile-first React app that runs the model entirely in the browser. No server,
no API keys, no database.

- The model ships as two gzipped lookup tables: T20 91 KB, ODI 361 KB
  (452 KB total, inflated with `DecompressionStream`). Axes: target (step 20),
  runs required (step 4), every ball, wickets 0-9, with linear interpolation
  between cells. Checked against the Python model over a spread of states: max
  difference 0.022, most states within 0.002.
- Replay data is static and per match: an 8.5 KB index of 60 recent chases and
  one ~1 KB JSON per match, fetched only when picked.
- Screens: match picker with a ball slider, momentum strip for the last five
  overs, and the win-probability curve across the whole chase. A "set state"
  mode takes runs needed, balls left, wickets and target by hand.

```bash
python tools/export_lookup.py     # writes public/data/wp_*.bin.gz + manifest.json
python tools/export_matches.py    # writes public/data/matches/*
cd app && npm install && npm run build   # builds app/dist
```

Deploy is a direct upload of `app/dist` to Cloudflare Pages (no build step on
their side).

### Live scores (Cloudflare Worker)

`worker/` holds a Worker that holds a cricketdata.org API key as a secret and
serves the current match state to the app, so the key never reaches the browser
or the repo. It polls only India matches, with adaptive intervals - 600 s in the
first innings, 180 s through the middle, 60 s in the death overs, paused once a
match ends - and caches every response, so a page load does not spend a call.
Quota is 100 calls a day; a T20 costs about 59. On quota exhaustion it returns
cached data or nothing and the app falls back to replay mode.

```bash
cd worker && npx wrangler secret put CRICKET_API_KEY   # then: npx wrangler deploy
```

## Database (Supabase Postgres)

The model artifact stays a local file; the historical ball-by-ball data lives in
Postgres so the app can read matches and states without touching the parquet.

```
db/schema.sql          tables: matches, deliveries, view chase_states
src/load_supabase.py   loads data/processed/chase_states.parquet into Postgres
api/db.py              queries used by the API
```

```bash
export DATABASE_URL="postgresql://postgres:PASSWORD@db.<project-ref>.supabase.co:5432/postgres"
psql "$DATABASE_URL" -f db/schema.sql
python src/load_supabase.py        # ~1.5M deliveries, COPY in 200k batches
```

Endpoints backed by the database (503 with a clear message when `DATABASE_URL`
is unset):

| Endpoint | Returns |
|---|---|
| `GET /matches?format=T20&limit=20` | recent matches |
| `GET /matches/{match_key}` | one match, with the chase outcome |
| `GET /matches/{match_key}/states?limit=500` | ball-by-ball chase states |
| `GET /matches/{match_key}/predict?seq=42` | the stored state plus its win probability |

The connection string is read from the environment. Nothing is committed: no
keys, no `.env`, no service-role tokens. Use the direct Postgres connection
string (Project settings -> Database); the anon key cannot write these tables.

## Data

[Cricsheet](https://cricsheet.org) publishes ball-by-ball JSON for men's and
women's internationals and major T20 leagues under the
[ODC-By](https://opendatacommons.org/licenses/by/1-0/) licence. This project
uses the ODI and T20I archives plus the IPL and BBL archives:

| Archive | Matches on disk | Used |
|---|---|---|
| ODIs (men + women) | 3,289 | 2,775 |
| T20 internationals (men + women) | 5,954 | 5,419 |
| IPL | 1,243 | 1,185 |
| BBL | 670 | 614 |
| **Total** | **11,156** | **9,993 chases, 1.5M delivery rows** |

Dropped: ties, no-results, matches with a revised (DLS) target, super overs and
matches with no second innings. The label is clean: did the side batting second
win.

## How it works

1. `src/ingest.py` downloads the Cricsheet zips and builds one row per delivery
   of the chase: state before the ball plus the match result.
2. `src/features.py` defines 14 scoreboard-derived features; the shipped
   degree-2 logistic model uses the six core scoreboard features (`runs_required`,
   `balls_remaining`, `wickets_remaining`, `required_run_rate`,
   `current_run_rate`, `rate_gap`), while `logistic_linear` and `hist_gbm` use
   all 14. The API and lookup exporter read `bundle["input_features"]` directly.
3. `src/train.py` trains per format and compares: logistic regression, logistic
   with all degree-2 interactions of the six core features (C = 0.1/0.5/2) and a
   gradient-boosted tree model. The winner is chosen on the calibration window,
   then compared with raw, Platt (sigmoid), and isotonic calibration on that
   window (keeping whichever achieves the lowest log loss).
4. `api/main.py` loads the artifacts and serves predictions.

Trees lost to the smooth logistic models on every test window: a chase is close
to a monotone function of resources, and trees cannot extrapolate the tails.
The shipped model is a degree-2 logistic in the six core features - small, fast,
and explainable (see `models/model_card.md`).

## Run it

```bash
pip install -r requirements.txt
python src/ingest.py          # downloads ~55 MB, builds data/processed/chase_states.parquet
python src/train.py           # ~40s, writes models/wp_t20.joblib and models/wp_odi.joblib
uvicorn api.main:app --port 8000
pytest                        # API, validation, and feature-parity tests
```

Docker: `docker build -t cricket-wp . && docker run -p 8000:8000 cricket-wp`

## Configuration

No secrets are needed. `MODELS_DIR` (default `models/`) and `PORT` come from the
environment; `.env.example` shows the shape. Nothing sensitive is committed.

## Layout

```
api/            FastAPI app + slider demo page
app/            React + Vite PWA running lookup tables in the browser
worker/         Cloudflare Worker for live scores + call track record
src/            ingest, features, train, fantasy, database loader
tools/          browser lookup table, match replay, and fantasy exporters
models/         trained artifacts (wp_*.joblib, first_innings_*.npz) + model card
db/             Postgres schema for Supabase
reports/        metrics.json, calibration tables, fantasy backtest
tests/          API, validation, and feature-parity tests
```

## Limitations

- State-only: it does not know the teams, venue, or who is batting. Team
  strength and pitch would move close states the most.
- No DLS matches in training, so rain-revised chases are out of distribution.
- Super overs are excluded rather than modelled.
- Ball-by-ball rows within a match are correlated; accuracy is reported per
  ball, and the test split by match is what keeps it honest.

## Next

- Match-context features (team Elo ratings, venue par score, men's/women's flag)
  to sharpen the 30-70% close-state band.
- Auto highlights / key-moment clips.
- Re-evaluate ODI/T20 calibration with the Platt vs. isotonic vs. raw selector
  on the latest Cricsheet data.

## Licence

Code MIT. Data ODC-By, (c) Cricsheet contributors.

## Deliberately out of scope

Two fantasy features are left out on purpose, because they need something this
project does not have and will not pay for:

- **Live per-player fantasy points.** The live feed (cricketdata.org) returns a
  team score and overs, not a scorecard, so there is no per-player points source
  during a match. Doing it needs a provider with a scorecard endpoint, which is a
  paid tier.
- **Real credit prices.** Dream11 publishes player prices only inside its own
  app, and scraping it would break their terms. The app's credit budget uses a
  labelled proxy derived from projected points instead, which makes the 100-credit
  constraint real but weak.
