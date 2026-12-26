# Cricket app: what it does and why (for talking about it)

Written so it can be spoken out loud, not read off a screen. Plain words, no maths.

## What it is

An app for cricket that does three things:

1. Shows the live chance of winning during a match, in both innings.
2. Projects the likely final score in the first innings, before there is a target.
3. Picks a fantasy cricket eleven for a match, with a reason for each player.

It runs entirely in the browser, is installed like an app on a phone, and works offline for the parts that do not need live data.

## Why these choices

**Why start with the chase, not the first innings.** In a chase the target is fixed, so the question "who wins" has a number you can measure against every ball. In the first innings there is no target yet, so any number is a guess about a guess. I built the reliable thing first and was honest that the first-innings version is weaker.

**Why it is a lookup table, not a server.** The model is small enough to fit in about half a megabyte. That means the whole thing runs on the phone with no server, no login, no database, and no bill. It loads once and works afterwards.

**Why the key never touches the browser.** Live scores come from a paid-ish API with a 100-call daily limit. The key sits in a small proxy on Cloudflare that only polls India matches and caches everything, so a page load does not spend a call. A T20 costs about 59 calls. If the quota runs out, the app falls back to recorded matches instead of breaking.

**Why a range next to the first-innings number.** A single percentage in the first innings would claim a precision the model does not have. The app shows the projection and the likely final-total range together, so the uncertainty is visible rather than hidden.

**Why fantasy picks are picked after the toss.** The optimizer chooses from the eleven players each side actually fielded. Predicting who will play is a separate problem and it is weaker: when I tested picking before the toss, only about 70% of the predicted players actually played, and the eleven scored about 51 points less. That is why the app says so.

## What the numbers mean, and do not mean

- The chase model gets the winner right about 83 times in 100 balls, and about 59 times in 100 when the match is genuinely close (a 30-70% situation). Close games are hard; that is the honest headline.
- The first-innings projection is right about 66 times in 100. It is a projection, not a prediction, and it is labelled that way.
- The fantasy eleven beat a random legal eleven by about 14% and beat it in 86 of 100 matches. That is a real edge over a random pick, but it is not an edge over other people playing seriously. I have not tested it against a real contest field.
- The likely-total range covers about 56% of actual results, not 60%. Slightly narrow, deliberately not inflated.

## What I would do differently

- **Get real fantasy prices.** The credit budget in the app uses a made-up price scale derived from the model's own projections, which makes the budget constraint nearly meaningless. Real prices would change the picks.
- **Build the batter-versus-bowler matchup properly.** The data is there, ball by ball; I did not get it into the model. It is the obvious next improvement.
- **Test against a field, not against random.** Beating random by 14% sounds good and is a low bar. A proper test is whether the eleven beats the average of a thousand entries.
- **Do the lineup prediction earlier.** Picking after the toss is fine for a replay, but a real user needs picks before the toss, and that version is meaningfully worse.

## The one-line version

It is a cricket app that says who is winning, what a team is likely to score, and which eleven to pick, and it is built so that every number it shows is one I could measure and defend.
