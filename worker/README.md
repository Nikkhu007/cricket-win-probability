# cricket-live Worker

Serves the live India match state for the static app, so the browser never holds
an API key.

- Upstream: CricAPI / cricketdata.org `currentMatches`, free tier 100 calls/day.
- The key is a Worker secret: `npx wrangler secret put CRICKET_API_KEY`.
- Adaptive caching in KV: first innings 600 s, chase 180 s while more than
  30 balls remain, 60 s in the last five overs, "no live India match" 30 min. Upstream calls stop at 90/day and the last cached answer is served
  with `quotaExhausted: true`.

## Call budget

The free plan is 100 hits/day, and the API counts every request, including the
ones that find no India match.

| Schedule | Calls for a full T20 |
|---|---|
| flat 120 s | ~105 (over the limit) |
| flat 180 s | ~70 |
| adaptive: 600 s innings 1, 180 s middle, 60 s death | ~55 |
| flat 180 s everywhere | ~70 |

The Worker uses the adaptive schedule: 300 s during the first innings, 180 s
through the middle of the chase, 60 s for the last five overs, and the 30-minute
idle cache when no India match is live. Every request is served from cache
inside those windows, so a page reload costs nothing.
- CORS is limited to the Pages domain and local dev ports.

## Endpoints

`GET /live`

```json
{
  "live": true,
  "match": {
    "id": "...", "name": "India vs Sri Lanka, 3rd T20I", "format": "T20",
    "phase": "chase", "target": 181, "score": 64, "wickets": 3, "overs": 11.0,
    "ballsRemaining": 54, "runsRequired": 117, "battingTeam": "India",
    "status": "India need 117 runs in 54 balls"
  },
  "cached": false, "ageSeconds": 0, "hitsToday": 12, "hitsLimit": 100
}
```

`GET /health` -> `{"ok":true}`

`GET /squad?id=<match id>` -> `{"squads":[{"team","players":[...]}]}`. The free
feed has squads for some matches only (`hasSquad` on the match row); when it has
one, the live state carries it as `squads` so the app can show a batting order.

`GET /scorecard?id=<match id>` -> `{"url","matched"}`. Resolves the match's own
Cricbuzz page from their live-scores listing (matched on the two team short
names, the match number and the format), cached for six hours. Falls back to
`https://www.cricbuzz.com/cricket-match/live-scores` with `matched: false` when
it cannot resolve the match confidently. No upstream cricket-API hit is spent.

### Feed staleness

A live state carries `stateChangedAt`, `staleSeconds` and `staleAfterSeconds`.
`stateChangedAt` is the last time the observed score actually moved;
`staleAfterSeconds` is twice the current refresh window, never under 12 minutes.
The app shows a "FEED DELAYED" state instead of a LIVE badge when
`staleSeconds` passes that, so a frozen feed never looks current.

### After the match

The last live India match state is kept in KV (`live:last`) with the time it
was last seen live. Once the feed stops reporting the match, `/live` serves
that state with `"live": false`, `"match": <last state>`, `"ended": true` and
`"endedAt"`, for up to 12 hours, so a cold open still shows the result. It is
cache only - no extra upstream calls - and if the KV read fails the response
falls back to exactly the old `{"live": false, "match": null}`.

## Deploy

```bash
cd worker
npx wrangler login
npx wrangler kv namespace create CRICKET_CACHE   # put the id in wrangler.toml
npx wrangler secret put CRICKET_API_KEY          # paste the key when prompted
npx wrangler deploy
```
