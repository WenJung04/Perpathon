# Market UI: live prices and 24h stats on every page

Short design, approved by the user on 6 Dec 2026 ("go" after the sketch below).

## Intent
The site reads as plain because market data only appears inside a live race. The user wants it to feel like a trading site (TradingView-style stats) while the prices stay the ones the program settles trades on: Pyth Pro. The audience is the hackathon judges and the friends playing the Sprint; the video is filmed on this UI.

## Goals
- A strip under the header on every page: SOL, BTC and ETH with the live price and the 24h change (green up, red down).
- Three market cards on the lobby, each with price, 24h change, 24h high and low, and a 24h sparkline.
- The race chart's heading shows the 24h change, high and low next to the live price.
- The chart also shows during registration, so people see prices before the start.

## Non-goals
- No chart on finished or cancelled races.
- No new server route, no new key, no new dependency. No change to the program, the keeper or the relay.
- No CoinGecko or TradingView widgets (decided: Pyth only, so every number on screen matches the fills).

## Anti-goals (a failure even if it works)
- Two different prices for the same coin on one screen.
- More load on `/api/price` or `/api/history` than the existing limits and caches allow (20 requests per 10 s per IP and 30 per 10 s).
- A change that breaks the live-race page, which is what gets filmed.

## Constraints
- Data: `/api/price` (live, shared through `fetchSharedPrice`) and `/api/history?resolution=15` (150 candles, about 37 hours, cached 15 s on the server). 24h numbers are the last 96 candles of the 15-minute series plus the live price.
- Polling: 5 s for prices on non-race pages, the existing 2 s on a race page; history every 60 s for the strip and cards, the chart's existing 30 s for its own series.
- Next.js here is not the version in training data: read `node_modules/next/dist/docs/` before writing Next code (see `app/AGENTS.md`).
- Tailwind 4 and the existing theme tokens (ink, panel, body, muted, course, finish; up `#0e7a45`, down `#c2261b` as in the chart).
- Accessible: colour is never the only signal (an arrow and a sign accompany it), sparklines have a text label, tap targets stay 44 px, and nothing scrolls sideways at 375 px.

## Approaches considered
1. **Pyth only, drawn by us (chosen).** A pure function turns the 15-minute candles and the live price into `{ changePct, high, low, points }`; one hook polls the three series; small components render the strip, the cards and the chart heading; sparklines are SVG. Matches the fills, adds nothing external.
2. TradingView embeddable widgets. Rejected: they show exchange prices that differ from Pyth marks, load a third-party script and can fail while filming.
3. CoinGecko `/coins/markets`. Rejected by the user for this submission (a second price source; the 24h numbers are already derivable from Pyth).

## Decisions
- `dayStats(candles, livePrice, nowSecs)` is a pure function with its own tests: the change is measured against the close of the candle 24 h before `now`, falling back to the oldest candle when the history is shorter; high and low cover the last 24 h and include the live price; fewer than two candles gives no stats (the UI shows a dash, never a made-up number).
- The strip lives inside `SiteHeader`, in a second slim row of the same navy bar. On a phone it scrolls horizontally inside its own row only if it must; otherwise the three coins fit.
- The lobby cards sit under the hero text; on a phone they stack.
- The chart on a race page appears when the status is REGISTRATION or LIVE. Entry and liquidation lines only draw when the runner holds a position, so registration shows plain candles.
- While data loads or fails, the strip and cards show a dash and keep their size (no layout jump), and the failure is silent: this is context, not a blocker.

## Left to the builder
Exact spacing and type sizes (follow the existing header, hero and panel styling), file names, and how the race page grid gives the chart its place before the start.

## Verification
Unit tests for `dayStats` and the components, the whole suite green, typecheck clean, screenshots of the lobby, a registration race and a live race at 1280 px and 375 px before any deploy. Deploying is a separate go from the user.
