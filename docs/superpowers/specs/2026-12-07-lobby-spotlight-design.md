# Lobby hero: a race spotlight when no race is open

Approved by the user on 2026-12-07 ("build it"). A small change; no separate plan (the user is short on usage), built test-first.

## Why
The lobby's right-hand hero card says "No race is open" whenever no race can be joined, including while a race is live. A judge opening the site on a quiet day sees a dead card first, and the best thing the product has (a live race) is hidden. The hero also never mentions prediction markets.

## What
The right-hand card follows the races, first match wins:

1. A race is open to join: `NextRaceCard`, unchanged.
2. No open race, one is live: **Live now: Sprint NNNN** with the checkpoint (`n of N`), runners left, the pot, a pulsing dot, and a "Watch the race" link. If several are live, the one that started last.
3. No open or live race, some finished: **Finished race: Sprint NNNN** for the finished race with the biggest pot (ties: the later start), with survivors, top stack, pot, trades, and a "See the results" link.
4. Nothing to show (no races, or only cancelled / registration-closed ones): `NextRaceCard`'s "No race is open" with "Create a race", as today.

"Create a race" is on every card. The hero copy gains one line: "Don't want to trade? Bet on who survives. The markets settle themselves from the race result."

## Design calls (mine, easy to change)
- The finished race shown is the biggest pot, not the latest: the latest is often a 3-runner test race.
- Top stack is the best `finalEquity` among `SURVIVOR` slots, in whole chips (`finalEquity` is e6).
- Current visual style (yellow-topped, outlined card). A restyle is a separate decision.

## Parts
- `lib/races.ts`: `pickSpotlight(entries, nowSecs)` and `topStackChips(league)`, pure.
- `components/lobby/RaceSpotlightCard.tsx`: the card.
- `app/page.tsx`: choose the card; `Hero.tsx`: the extra line.

## Not doing
No live leaderboard on the lobby (needs prices and marks), no change to the races table, no restyle.
