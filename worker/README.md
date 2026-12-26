# cricket-live Worker

Serves the live India match state for the static app, so the browser never holds
an API key.

- Upstream: CricAPI / cricketdata.org `currentMatches`, free tier 100 calls/day.
- The key is a Worker secret: `npx wrangler secret put CRICKET_API_KEY`.
- Caching in KV: a live state is reused for 180 s, "no live India match" for
  30 min. Upstream calls stop at 90/day and the last cached answer is served
  with `quotaExhausted: true`.

## Call budget

The free plan is 100 hits/day, and the API counts every request, including the
ones that find no India match.

| Cache TTL | Calls during a 3.5 h T20 | Fits 100/day |
|---|---|---|
| 120 s | ~105 | no |
| 180 s | ~70 | yes, with room |
| 300 s | ~42 | yes |

`TTL_LIVE` is 180 s: that is the setting that fits the 100/day limit for a full
T20, and outside a live India match the 30-minute idle cache keeps idle
browsing nearly free.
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

## Deploy

```bash
cd worker
npx wrangler login
npx wrangler kv namespace create CRICKET_CACHE   # put the id in wrangler.toml
npx wrangler secret put CRICKET_API_KEY          # paste the key when prompted
npx wrangler deploy
```
