// The keeper's steps are pure functions of (league, now, marks, what the chain holds), so every state of a league is
// tested here with no network, no key and no transaction:
//
//   npm run test:scripts
import assert from "node:assert/strict";
import { BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, it } from "node:test";
import {
  ataOf,
  leaguePda,
  marketAuthorityPda,
  PERPATHON_IDL,
  PM_AMM_IDL,
  PM_AMM_PROGRAM_ID,
  PM_AMM_PROTOCOL_DAO,
  PROGRAM_ID,
  type LeagueView,
  type SlotView,
} from "@perpathon/client";
import {
  actionKey,
  Cooldowns,
  describeAction,
  initialPriceBps,
  isBenignFailure,
  isStalePriceFailure,
  MARKET_DEPOSIT,
  MARKET_RENT_LAMPORTS,
  needsMarks,
  parseKeeperArgs,
  passDelayMs,
  plan,
  planActions,
  toInstructions,
  withRetry,
  type Action,
  type LeagueFacts,
  type Marks,
  lpResiduals,
} from "../lib/keeper-steps.ts";

// ---------------------------------------------------------------------------
// Fixtures

const E6 = 1_000_000n;
const keeper = Keypair.generate().publicKey;
const START_TS = 10_000;
const INTERVAL = 600;
const CHECKPOINTS = 3;
const NOMINAL_END = START_TS + CHECKPOINTS * INTERVAL; // 11,800
const MARKS: Marks = { SOL: 100n * E6, BTC: 60_000n * E6, ETH: 3_000n * E6 };
const flat = { size: 0n, entry: 0n };

function slot(index: number, over: Partial<SlotView> = {}): SlotView {
  return {
    index,
    owner: Keypair.generate().publicKey,
    spectatorMarket: null,
    cash: 10_000n * E6,
    finalEquity: 0n,
    stageNotional: 0n,
    positions: { SOL: flat, BTC: flat, ETH: flat },
    status: "ALIVE",
    outAtCheckpoint: 0,
    claimed: false,
    joinIndex: index,
    ...over,
  };
}

/** A runner holding 1,900 SOL long from 100 with 10,000 chips of cash: 19x, liquidatable below about 99.72. */
function longRunner(index: number, over: Partial<SlotView> = {}): SlotView {
  return slot(index, { positions: { SOL: { size: 1_900n * E6, entry: 100n * E6 }, BTC: flat, ETH: flat }, ...over });
}

function league(over: Partial<LeagueView> = {}, players = 10): LeagueView {
  return {
    creator: keeper,
    mint: new PublicKey("11111111111111111111111111111111"),
    leagueId: 12n,
    buyIn: 10n * E6,
    pot: 100n * E6,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    lastPriceTsUs: 0n,
    startTs: START_TS,
    checkpointInterval: INTERVAL,
    stageStartTs: 0,
    cutBps: 2_500,
    maxLeverage: 20,
    maintBps: 500,
    creatorFeeBps: 500,
    numCheckpoints: CHECKPOINTS,
    checkpointsDone: 0,
    playerCount: players,
    status: "REGISTRATION",
    creatorFeeClaimed: false,
    players: Array.from({ length: players }, (_, i) => slot(i)),
    ...over,
  };
}

function facts(over: Partial<LeagueFacts> = {}): LeagueFacts {
  return {
    markets: {},
    authorityAta: true,
    daoAta: true,
    authorityLamports: 300_000_000n,
    authorityFees: 0n,
    keeperUsdc: 1_000n * E6,
    keeperLamports: 1_000_000_000n,
    ...over,
  };
}

const market = (over: Partial<NonNullable<LeagueFacts["markets"][number]>> = {}) => ({
  marketId: 777n,
  endTs: NOMINAL_END,
  resolved: false,
  seeded: true,
  ...over,
});

const ctx = (f: LeagueFacts = facts(), who: PublicKey = keeper) => ({ keeper: who, facts: f });
const kinds = (actions: Action[]) => actions.map((a) => a.kind);
const slotsOf = (actions: Action[], kind: Action["kind"]) =>
  actions.filter((a) => a.kind === kind).map((a) => (a as { slot: number }).slot);

/** A league with `status` and a market on each of the first `n` slots. */
function withMarkets(base: LeagueView, n: number): LeagueView {
  return { ...base, players: base.players.map((p, i) => (i < n ? { ...p, spectatorMarket: Keypair.generate().publicKey } : p)) };
}

const marketsFor = (n: number, over: Parameters<typeof market>[0] = {}) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [i, market({ marketId: BigInt(900 + i), ...over })]));

// ---------------------------------------------------------------------------
// REGISTRATION

describe("REGISTRATION", () => {
  const now = START_TS - 3_600;

  it("creates the accounts, then a market for each of the first 8 joiners", () => {
    const l = league({}, 10);
    const f = facts({ authorityAta: false, daoAta: false });
    const actions = planActions(l, now, null, ctx(f));
    assert.deepEqual(kinds(actions), ["ensure_atas", ...Array<string>(8).fill("create_market")]);
    const atas = actions[0]!;
    assert.ok(atas.kind === "ensure_atas");
    assert.deepEqual(
      atas.owners.map((o) => o.toBase58()),
      [marketAuthorityPda(leaguePda(keeper, 12n)).toBase58(), PM_AMM_PROTOCOL_DAO.toBase58()],
    );
    assert.deepEqual(slotsOf(actions, "create_market"), [0, 1, 2, 3, 4, 5, 6, 7]);
    for (const a of actions) assert.ok(a.league.equals(leaguePda(keeper, 12n)));
  });

  it("only creates the account that is missing, and none when both exist", () => {
    const l = league({}, 2);
    const one = planActions(l, now, null, ctx(facts({ daoAta: false })))[0]!;
    assert.ok(one.kind === "ensure_atas");
    assert.deepEqual(one.owners.map((o) => o.toBase58()), [PM_AMM_PROTOCOL_DAO.toBase58()]);
    assert.deepEqual(kinds(planActions(l, now, null, ctx())), ["create_market", "create_market"]);
  });

  it("skips a joiner that has a market and the ones past the first 8", () => {
    const l = withMarkets(league({}, 10), 3);
    const actions = planActions(l, now, null, ctx(facts({ markets: marketsFor(3) })));
    assert.deepEqual(slotsOf(actions, "create_market"), [3, 4, 5, 6, 7]);
  });

  it("skips a market whose end time would not be more than 300 s away, and makes it with 301", () => {
    const short = league({ checkpointInterval: 60, numCheckpoints: 2 }, 2); // starts 10,000, nominal end 10,120
    assert.deepEqual(planActions(short, 9_900, null, ctx()), []);
    assert.deepEqual(planActions(short, 9_820, null, ctx()), [], "end = now + 300 is not enough");
    assert.deepEqual(kinds(planActions(short, 9_819, null, ctx())), ["create_market", "create_market"], "end = now + 301 is");
  });

  it("makes a market only for what it can fund: 50 mUSDC each", () => {
    const l = league({}, 5);
    const two = planActions(l, now, null, ctx(facts({ keeperUsdc: 2n * MARKET_DEPOSIT + 49n })));
    assert.deepEqual(slotsOf(two, "create_market"), [0, 1]);
    const none = plan(l, now, null, ctx(facts({ keeperUsdc: MARKET_DEPOSIT - 1n })));
    assert.deepEqual(none.actions, []);
    assert.match(none.notes.join("\n"), /mUSDC/);
  });

  it("makes a market only for what the league's SOL budget pays the rent of, and says so", () => {
    const l = league({}, 5);
    const two = plan(l, now, null, ctx(facts({ authorityLamports: 2n * MARKET_RENT_LAMPORTS + 1n })));
    assert.deepEqual(slotsOf(two.actions, "create_market"), [0, 1]);
    assert.match(two.notes.join("\n"), /market budget holds .* too little for 3 more market/);
    const none = plan(l, now, null, ctx(facts({ authorityLamports: MARKET_RENT_LAMPORTS - 1n })));
    assert.deepEqual(none.actions, []);
    assert.match(none.notes.join("\n"), /market budget/);
  });

  it("still seeds a market that exists when the league's SOL budget is spent (a seed costs no rent)", () => {
    const l = withMarkets(league({}, 3), 1);
    const f = facts({ authorityLamports: 0n, markets: { 0: market({ seeded: false }) } });
    assert.deepEqual(kinds(planActions(l, now, null, ctx(f))), ["seed_market"]);
  });

  it("spends nothing while the keeper wallet is nearly out of SOL", () => {
    const l = withMarkets(league({}, 3), 1);
    const f = facts({ keeperLamports: 1_000_000n, markets: { 0: market({ seeded: false }) } });
    const p = plan(l, now, null, ctx(f));
    assert.deepEqual(p.actions, []);
    assert.match(p.notes.join("\n"), /SOL/);
  });

  it("seeds a market that has no liquidity yet with 50 mUSDC, before it makes new ones", () => {
    const l = withMarkets(league({}, 3), 1);
    const f = facts({ markets: { 0: market({ marketId: 4242n, seeded: false }) } });
    const actions = planActions(l, now, null, ctx(f));
    assert.deepEqual(kinds(actions), ["seed_market", "create_market", "create_market"]);
    const seed = actions[0]!;
    assert.ok(seed.kind === "seed_market");
    assert.equal(seed.slot, 0);
    assert.equal(seed.marketId, 4242n);
    assert.equal(seed.amount, 50_000_000n);
  });

  it("counts the seeds it owes against what it can fund", () => {
    const l = withMarkets(league({}, 4), 2);
    const f = facts({
      keeperUsdc: 2n * MARKET_DEPOSIT, // enough for the two seeds and nothing more
      markets: marketsFor(2, { seeded: false }),
    });
    assert.deepEqual(kinds(planActions(l, now, null, ctx(f))), ["seed_market", "seed_market"]);
  });

  it("does not seed a seeded, ended or resolved market, or an unreadable one", () => {
    const l = withMarkets(league({}, 4), 4);
    const f = facts({
      markets: {
        0: market({ seeded: true }),
        1: market({ seeded: false, endTs: now }),
        2: market({ seeded: false, resolved: true }),
        3: null,
      },
    });
    assert.deepEqual(planActions(l, now, null, ctx(f)), []);
  });

  it("does nothing about markets when the keeper is not the creator, but still starts the league", () => {
    const other = Keypair.generate().publicKey;
    const l = league({}, 4);
    const p = plan(l, now, null, ctx(facts(), other));
    assert.deepEqual(p.actions, []);
    assert.match(p.notes.join("\n"), /not the creator/);
    assert.deepEqual(kinds(planActions(l, START_TS, null, ctx(facts(), other))), ["start_league"]);
  });

  it("starts the league at the start time, not a second before", () => {
    const l = withMarkets(league({}, 3), 3);
    const f = facts({ markets: marketsFor(3) });
    assert.deepEqual(planActions(l, START_TS - 1, null, ctx(f)), []);
    assert.deepEqual(kinds(planActions(l, START_TS, null, ctx(f))), ["start_league"]);
    assert.deepEqual(kinds(planActions(l, START_TS + 500, null, ctx(f))), ["start_league"]);
  });

  it("makes no new market once the start is due (it starts the league first)", () => {
    const l = league({}, 3);
    assert.deepEqual(kinds(planActions(l, START_TS, null, ctx(facts({ keeperUsdc: 0n })))), ["start_league"]);
    // plenty of lead: nominal end 11,800 is more than 300 s away at START_TS, but the league starts
    assert.deepEqual(kinds(planActions(l, START_TS, null, ctx())), ["start_league"]);
  });

  it("starts a one-runner league too: the program cancels it", () => {
    assert.deepEqual(kinds(planActions(league({}, 1), START_TS, null, ctx(facts({ keeperUsdc: 0n })))), ["start_league"]);
  });
});

// ---------------------------------------------------------------------------
// LIVE

describe("LIVE", () => {
  const stageStart = 10_050;
  const deadline = stageStart + INTERVAL; // 10,650
  const live = (players: SlotView[], over: Partial<LeagueView> = {}) =>
    league({ status: "LIVE", stageStartTs: stageStart, players, playerCount: players.length, ...over });

  it("liquidates the runners below maintenance and nobody else", () => {
    const l = live([slot(0), longRunner(1), longRunner(2), slot(3)]);
    const low: Marks = { ...MARKS, SOL: 99n * E6 };
    const actions = planActions(l, stageStart + 10, low, ctx());
    assert.deepEqual(kinds(actions), ["liquidate", "liquidate"]);
    assert.deepEqual(slotsOf(actions, "liquidate"), [1, 2]);
    assert.deepEqual(planActions(l, stageStart + 10, MARKS, ctx()), []);
  });

  it("does not liquidate a runner who is already out", () => {
    const l = live([longRunner(0, { status: "LIQUIDATED" }), longRunner(1, { status: "CUT" }), longRunner(2, { status: "SURVIVOR" }), longRunner(3)]);
    assert.deepEqual(slotsOf(planActions(l, stageStart + 10, { ...MARKS, SOL: 90n * E6 }, ctx()), "liquidate"), [3]);
  });

  it("liquidates a runner whose equity is gone", () => {
    const l = live([slot(0), longRunner(1)]);
    const actions = planActions(l, stageStart + 10, { ...MARKS, SOL: 94n * E6 }, ctx());
    assert.deepEqual(slotsOf(actions, "liquidate"), [1]);
  });

  it("cannot liquidate without prices, and says so", () => {
    const l = live([longRunner(0), longRunner(1)]);
    const p = plan(l, stageStart + 10, null, ctx());
    assert.deepEqual(p.actions, []);
    assert.match(p.notes.join("\n"), /no prices/i);
  });

  it("caps the liquidations of one pass at 8", () => {
    const l = live(Array.from({ length: 12 }, (_, i) => longRunner(i)));
    const actions = planActions(l, stageStart + 10, { ...MARKS, SOL: 90n * E6 }, ctx());
    assert.deepEqual(slotsOf(actions, "liquidate"), [0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("runs the checkpoint at the deadline, not a second before", () => {
    const l = live([slot(0), slot(1)]);
    assert.deepEqual(planActions(l, deadline - 1, MARKS, ctx()), []);
    const actions = planActions(l, deadline, MARKS, ctx());
    assert.deepEqual(kinds(actions), ["run_checkpoint"]);
    const checkpoint = actions[0]!;
    assert.ok(checkpoint.kind === "run_checkpoint");
    assert.equal(checkpoint.notBeforeUs, BigInt(deadline) * 1_000_000n);
    assert.deepEqual(kinds(planActions(l, deadline + 3_600, MARKS, ctx())), ["run_checkpoint"]);
  });

  it("runs the checkpoint without marks, and leaves the liquidations to it", () => {
    const l = live([longRunner(0), longRunner(1)]);
    assert.deepEqual(kinds(planActions(l, deadline, null, ctx())), ["run_checkpoint"]);
    // the checkpoint liquidates the underwater runners itself: no separate cranks that would cost a fee each
    assert.deepEqual(kinds(planActions(l, deadline, { ...MARKS, SOL: 90n * E6 }, ctx())), ["run_checkpoint"]);
  });

  it("uses the deadline of the stage the league is in (a late checkpoint moves the next one)", () => {
    const l = live([slot(0), slot(1)], { checkpointsDone: 1, stageStartTs: 10_900 });
    assert.deepEqual(planActions(l, 10_900 + INTERVAL - 1, MARKS, ctx()), []);
    assert.deepEqual(kinds(planActions(l, 10_900 + INTERVAL, MARKS, ctx())), ["run_checkpoint"]);
  });

  it("does not start a league that is live, whatever the time", () => {
    assert.deepEqual(planActions(live([slot(0), slot(1)]), START_TS + 1, MARKS, ctx()), []);
  });

  it("still seeds a market it made earlier, but makes no new one", () => {
    const l = withMarkets(live([slot(0), slot(1), slot(2)]), 1);
    const f = facts({ markets: { 0: market({ seeded: false, endTs: 99_999 }) } });
    assert.deepEqual(kinds(planActions(l, stageStart + 10, MARKS, ctx(f))), ["seed_market"]);
  });

  it("needsMarks only when a runner who is alive holds a position and no checkpoint is due", () => {
    assert.equal(needsMarks(live([slot(0), longRunner(1)]), stageStart + 10), true);
    assert.equal(needsMarks(live([slot(0), longRunner(1, { status: "CUT" })]), stageStart + 10), false);
    assert.equal(needsMarks(live([slot(0), slot(1)]), stageStart + 10), false);
    assert.equal(needsMarks(live([longRunner(0)]), deadline), false);
    assert.equal(needsMarks(league({}, 3), START_TS), false);
  });
});

// ---------------------------------------------------------------------------
// FINISHED and CANCELLED

describe("FINISHED", () => {
  const end = NOMINAL_END + 200;
  const finished = (n: number, over: Partial<LeagueView> = {}) =>
    withMarkets(
      league({ status: "FINISHED", checkpointsDone: CHECKPOINTS, stageStartTs: 11_200, pot: 1_000n * E6, ...over }, 4),
      n,
    );
  const funded = { authorityLamports: 300_000_000n, authorityFees: 2_000_000n };

  it("settles the markets, then claims the fee, then sweeps", () => {
    const l = finished(2);
    const f = facts({ markets: marketsFor(2), ...funded });
    const actions = planActions(l, end, null, ctx(f));
    assert.deepEqual(kinds(actions), ["resolve_market", "resolve_market", "claim_creator_fee", "sweep"]);
    assert.deepEqual(slotsOf(actions, "resolve_market"), [0, 1]);
    const resolve = actions[0]!;
    assert.ok(resolve.kind === "resolve_market");
    assert.equal(resolve.marketId, 900n);
    const claim = actions[2]!;
    assert.ok(claim.kind === "claim_creator_fee");
    assert.equal(claim.amount, 50n * E6); // 5% of 1,000 mUSDC
    const sweep = actions[3]!;
    assert.ok(sweep.kind === "sweep");
    assert.equal(sweep.hasSource, true);
  });

  it("settles a market only once it has ended, and holds the sweep back until all are settled", () => {
    const l = finished(2);
    const f = facts({ markets: { 0: market({ endTs: end - 1, marketId: 1n }), 1: market({ endTs: end, marketId: 2n }) }, ...funded });
    const actions = planActions(l, end, null, ctx(f));
    assert.deepEqual(kinds(actions), ["resolve_market", "claim_creator_fee"]);
    assert.deepEqual(slotsOf(actions, "resolve_market"), [0]);
    assert.deepEqual(kinds(planActions(l, end + 1, null, ctx(f))), ["resolve_market", "resolve_market", "claim_creator_fee", "sweep"]);
  });

  it("holds the sweep back while a market cannot be read", () => {
    const l = finished(2);
    const f = facts({ markets: { 0: market(), 1: null }, ...funded });
    const p = plan(l, end, null, ctx(f));
    assert.deepEqual(kinds(p.actions), ["resolve_market", "claim_creator_fee"]);
    assert.match(p.notes.join("\n"), /cannot be read/);
  });

  it("does not repeat what is done", () => {
    const l = finished(2, { creatorFeeClaimed: true });
    const settled = facts({ markets: marketsFor(2, { resolved: true }), authorityLamports: 0n, authorityFees: 0n });
    const p = plan(l, end, null, ctx(settled));
    assert.deepEqual(p.actions, []);
    assert.equal(p.done, true);
  });

  it("sweeps SOL alone when the market authority has no token account", () => {
    const l = finished(0, { creatorFeeClaimed: true });
    const sweep = planActions(l, end, null, ctx(facts({ authorityAta: false, authorityLamports: 5n })))[0]!;
    assert.ok(sweep.kind === "sweep");
    assert.equal(sweep.hasSource, false);
  });

  it("sweeps the fees alone when only they are left, and nothing when the authority is empty", () => {
    const l = finished(0, { creatorFeeClaimed: true });
    assert.deepEqual(kinds(planActions(l, end, null, ctx(facts({ authorityFees: 7n })))), ["sweep"]);
    assert.deepEqual(planActions(l, end, null, ctx(facts({ authorityLamports: 0n }))), []);
  });

  it("claims no fee that is 0 or already claimed", () => {
    const empty = ctx(facts({ authorityLamports: 0n }));
    assert.deepEqual(planActions(finished(0, { creatorFeeBps: 0 }), end, null, empty), []);
    assert.deepEqual(planActions(finished(0, { pot: 19n, creatorFeeBps: 500 }), end, null, empty), []); // 19*5% rounds to 0
    assert.deepEqual(planActions(finished(0, { creatorFeeClaimed: true }), end, null, empty), []);
  });

  it("settles the markets of a league it did not make, and does nothing that only the creator may do", () => {
    const l = finished(2);
    const f = facts({ markets: marketsFor(2), ...funded });
    const other = Keypair.generate().publicKey;
    const actions = planActions(l, end, null, ctx(f, other));
    assert.deepEqual(kinds(actions), ["resolve_market", "resolve_market"]);
    const settled = plan(l, end, null, ctx(facts({ markets: marketsFor(2, { resolved: true }), ...funded }), other));
    assert.deepEqual(settled.actions, []);
    assert.equal(settled.done, true);
  });

  it("is not done while a market is still to be settled", () => {
    const l = finished(1, { creatorFeeClaimed: true });
    assert.equal(plan(l, end, null, ctx(facts({ markets: { 0: market({ endTs: end + 100 }) } }))).done, false);
  });
});

describe("taking the seed back", () => {
  const end = NOMINAL_END + 200;
  const finished = (n: number, over: Partial<LeagueView> = {}) =>
    withMarkets(league({ status: "FINISHED", checkpointsDone: CHECKPOINTS, stageStartTs: 11_200, pot: 1_000n * E6, creatorFeeClaimed: true, ...over }, 4), n);
  type Stake = { residualYes: bigint; residualNo: bigint; yes: bigint; no: bigint };
  const none: Stake = { residualYes: 0n, residualNo: 0n, yes: 0n, no: 0n };
  /** A settled market and what is left of the keeper's seed in it. */
  const settled = (stake: Partial<Stake>, winningSide: 1 | 2 = 1) => market({ resolved: true, winningSide, stake: { ...none, ...stake }, marketId: 555n });
  const empty = { authorityLamports: 0n, authorityFees: 0n };

  it("claims what the keeper's liquidity accrued, on the side that won, from a settled market first", () => {
    for (const [winningSide, stake] of [
      [1, { residualYes: 7n * E6 }],
      [2, { residualNo: 19_501_528n }],
    ] as const) {
      const f = facts({ markets: { 0: settled(stake, winningSide) }, ...empty });
      const p = plan(finished(1), end, null, ctx(f));
      assert.deepEqual(kinds(p.actions), ["claim_lp_residuals"], `side ${winningSide}`);
      const action = p.actions[0]!;
      assert.ok(action.kind === "claim_lp_residuals");
      assert.equal(action.slot, 0);
      assert.equal(action.marketId, 555n);
      assert.equal(action.amount, winningSide === 1 ? 7n * E6 : 19_501_528n);
      assert.equal(p.done, false, "not done while the seed is still in the pool");
    }
  });

  it("then redeems the winning tokens it holds, for mUSDC", () => {
    for (const [winningSide, amount] of [[1, 30n * E6], [2, 20n * E6]] as const) {
      const f = facts({ markets: { 0: settled({ yes: 30n * E6, no: 20n * E6 }, winningSide) }, ...empty });
      const actions = planActions(finished(1), end, null, ctx(f));
      assert.deepEqual(kinds(actions), ["redeem_seed"], `side ${winningSide}`);
      const action = actions[0]!;
      assert.ok(action.kind === "redeem_seed");
      assert.equal(action.amount, amount, `side ${winningSide}`);
      assert.equal(action.marketId, 555n);
    }
  });

  it("claims before it redeems: the tokens must be in the wallet first", () => {
    const f = facts({ markets: { 0: settled({ residualNo: 5n * E6, no: 1n * E6 }, 2) }, ...empty });
    assert.deepEqual(kinds(planActions(finished(1), end, null, ctx(f))), ["claim_lp_residuals"]);
  });

  it("is done once nothing of the seed is left, and ignores tokens of the side that lost", () => {
    const clean = facts({ markets: { 0: settled({}) }, ...empty });
    assert.deepEqual(plan(finished(1), end, null, ctx(clean)), { actions: [], notes: [], done: true });
    // YES won, so NO is worth nothing: not worth a transaction, whether still owed or already held.
    const losing = facts({ markets: { 0: settled({ residualNo: 19_501_528n, no: 9n * E6 }, 1) }, ...empty });
    assert.deepEqual(planActions(finished(1), end, null, ctx(losing)), []);
  });

  it("takes nothing back from a market that is not settled yet", () => {
    const open = market({ resolved: false, endTs: end + 500, stake: { ...none, residualYes: 5n } });
    const p = plan(finished(1), end, null, ctx(facts({ markets: { 0: open }, ...empty })));
    assert.deepEqual(p.actions, []);
    assert.equal(p.done, false);
  });

  it("does it for every settled market, and before the sweep", () => {
    const f = facts({
      markets: { 0: settled({ residualYes: 5n }), 1: settled({ yes: 1n * E6 }), 2: settled({}) },
      authorityLamports: 300_000_000n,
    });
    const actions = planActions(finished(3), end, null, ctx(f));
    assert.deepEqual(kinds(actions), ["claim_lp_residuals", "redeem_seed", "sweep"]);
    assert.deepEqual([slotsOf(actions, "claim_lp_residuals"), slotsOf(actions, "redeem_seed")], [[0], [1]]);
  });

  it("does it for a cancelled league's settled markets too", () => {
    const l = withMarkets(league({ status: "CANCELLED", players: [slot(0)], playerCount: 1 }, 1), 1);
    const f = facts({ markets: { 0: settled({ residualNo: 3n }, 2) }, ...empty });
    assert.deepEqual(kinds(planActions(l, end, null, ctx(f))), ["claim_lp_residuals"]);
  });

  it("leaves a league it did not make alone: the liquidity belongs to the creator", () => {
    const f = facts({ markets: { 0: settled({ residualYes: 7n, yes: 5n }) }, ...empty });
    const other = Keypair.generate().publicKey;
    assert.deepEqual(planActions(finished(1), end, null, ctx(f, other)), []);
  });

  it("builds the claim with the YES and NO accounts it pays into, then the redemption", () => {
    const pk = leaguePda(keeper, 12n);
    const coder = new BorshInstructionCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl));
    const claim = toInstructions({ kind: "claim_lp_residuals", league: pk, slot: 0, marketId: 555n, amount: 7_000_000n }, keeper, () => 1n);
    assert.ok(claim.type === "plain");
    const last = claim.ixs.at(-1)!;
    assert.equal(coder.decode(last.data)!.name, "claimLpResiduals");
    assert.ok(last.keys[0]!.pubkey.equals(keeper) && last.keys[0]!.isSigner);
    assert.equal(claim.ixs.filter((ix) => ix.programId.equals(PM_AMM_PROGRAM_ID)).length, 1, "only the claim itself is pm-AMM's");

    const redeem = toInstructions({ kind: "redeem_seed", league: pk, slot: 0, marketId: 555n, amount: 30_000_000n }, keeper, () => 1n);
    assert.ok(redeem.type === "plain");
    const winnings = coder.decode(redeem.ixs.at(-1)!.data)!;
    assert.equal(winnings.name, "claimWinnings");
    assert.equal((winnings.data as { amount: { toString(): string } }).amount.toString(), "30000000");
  });

  it("names both in the log and keys them by slot", () => {
    const pk = leaguePda(keeper, 12n);
    const a: Action = { kind: "claim_lp_residuals", league: pk, slot: 3, marketId: 1n, amount: 9_000_000n };
    const b: Action = { kind: "redeem_seed", league: pk, slot: 3, marketId: 1n, amount: 5_000_000n };
    assert.match(describeAction(a), /^claim_lp_residuals league \w+\.\.\w+ slot 3: 9 winning tokens/);
    assert.match(describeAction(b), /redeem_seed .* slot 3: 5 mUSDC/);
    assert.notEqual(actionKey(a), actionKey(b));
  });
});

describe("CANCELLED", () => {
  const cancelled = (n: number) => withMarkets(league({ status: "CANCELLED", players: [slot(0)], playerCount: 1 }, 1), n);

  it("has nothing to do when nothing is left behind", () => {
    const p = plan(cancelled(0), NOMINAL_END + 100, MARKS, ctx(facts({ authorityLamports: 0n })));
    assert.deepEqual(p.actions, []);
    assert.equal(p.done, true);
  });

  it("settles its markets (NO) and gets the market budget back, but claims no fee", () => {
    const f = facts({ markets: marketsFor(1), authorityLamports: 320_000_000n });
    const actions = planActions(cancelled(1), NOMINAL_END + 1, null, ctx(f));
    assert.deepEqual(kinds(actions), ["resolve_market", "sweep"]);
  });

  it("does not start it, create markets or run checkpoints", () => {
    assert.deepEqual(planActions(cancelled(0), START_TS + 99_999, MARKS, ctx(facts({ authorityLamports: 0n }))), []);
  });
});

// ---------------------------------------------------------------------------
// Idempotence: the effect of every action is read back from the chain, and planning again yields nothing new

describe("idempotence", () => {
  type World = { league: LeagueView; facts: LeagueFacts; now: number };

  /** What each action does on chain, as far as the plan can see it. */
  function apply(world: World, actions: Action[]): void {
    const { league: l, facts: f } = world;
    for (const a of actions) {
      switch (a.kind) {
        case "ensure_atas":
          f.authorityAta = f.daoAta = true;
          break;
        case "create_market":
          l.players[a.slot]!.spectatorMarket = Keypair.generate().publicKey;
          f.markets[a.slot] = { marketId: BigInt(5_000 + a.slot), endTs: NOMINAL_END, resolved: false, seeded: false };
          break;
        case "seed_market":
          f.markets[a.slot]!.seeded = true;
          f.keeperUsdc -= a.amount;
          break;
        case "start_league":
          l.status = "LIVE";
          l.stageStartTs = world.now;
          break;
        case "liquidate":
          l.players[a.slot]!.status = "LIQUIDATED";
          break;
        case "run_checkpoint":
          l.checkpointsDone += 1;
          l.stageStartTs = world.now;
          if (l.checkpointsDone === l.numCheckpoints) {
            l.status = "FINISHED";
            for (const p of l.players) if (p.status === "ALIVE") p.status = "SURVIVOR";
          }
          break;
        case "resolve_market":
          f.markets[a.slot]!.resolved = true;
          break;
        case "claim_lp_residuals": {
          const stake = f.markets[a.slot]!.stake!;
          stake.yes += stake.residualYes;
          stake.no += stake.residualNo;
          stake.residualYes = stake.residualNo = 0n;
          break;
        }
        case "redeem_seed": {
          const stake = f.markets[a.slot]!.stake!;
          f.keeperUsdc += a.amount;
          stake.yes = stake.no = 0n; // claim_winnings burns both sides
          break;
        }
        case "claim_creator_fee":
          l.creatorFeeClaimed = true;
          break;
        case "sweep":
          f.authorityLamports = 0n;
          f.authorityFees = 0n;
          break;
      }
    }
  }

  /** Plans, applies, and checks that planning again does not repeat any of what was just done. Returns what was planned. */
  function pass(world: World, marks: Marks | null = MARKS): Action[] {
    const actions = planActions(world.league, world.now, marks, ctx(world.facts));
    apply(world, actions);
    const done = new Set(actions.map(actionKey));
    const repeated = planActions(world.league, world.now, marks, ctx(world.facts)).map(actionKey).filter((key) => done.has(key));
    assert.deepEqual(repeated, [], "an action that took effect is planned again");
    return actions;
  }

  it("registration: the accounts and markets first, their liquidity on the next pass, then nothing", () => {
    const world: World = {
      league: league({}, 3),
      facts: facts({ authorityAta: false, daoAta: false }),
      now: START_TS - 3_000,
    };
    assert.deepEqual(kinds(pass(world)), ["ensure_atas", "create_market", "create_market", "create_market"]);
    assert.deepEqual(kinds(pass(world)), ["seed_market", "seed_market", "seed_market"]);
    assert.deepEqual(pass(world), []);
    assert.equal(world.facts.keeperUsdc, 1_000n * E6 - 3n * MARKET_DEPOSIT);
  });

  it("start, liquidate, checkpoint, finish, settle, claim and sweep each happen once", () => {
    const players = [slot(0), longRunner(1), slot(2)];
    const world: World = {
      league: withMarkets(league({}, 3), 2),
      facts: facts({ markets: marketsFor(2, { seeded: true }), authorityFees: 40n, authorityLamports: 300_000_000n }),
      now: START_TS,
    };
    world.league.players = world.league.players.map((p, i) => ({ ...players[i]!, spectatorMarket: p.spectatorMarket }));

    assert.deepEqual(kinds(pass(world)), ["start_league"]);
    world.now += 20;
    assert.deepEqual(kinds(pass(world, { ...MARKS, SOL: 99n * E6 })), ["liquidate"]);
    for (let i = 1; i <= CHECKPOINTS; i++) {
      world.now = world.league.stageStartTs + INTERVAL;
      assert.deepEqual(kinds(pass(world)), ["run_checkpoint"], `checkpoint ${i}`);
    }
    assert.equal(world.league.status, "FINISHED");
    world.now = NOMINAL_END + 5_000; // past the market end times
    assert.deepEqual(kinds(pass(world)), ["resolve_market", "resolve_market", "claim_creator_fee", "sweep"]);
    assert.deepEqual(pass(world), []);
    assert.equal(plan(world.league, world.now, null, ctx(world.facts)).done, true);
  });
});

describe("what a liquidity position has accrued", () => {
  // Read from Sprint 6110's markets on devnet: the claim paid 50 YES and 49.999999 NO, though the position's own
  // excess field said 19.501528 NO. The rest accrues per share, in 2^96 fixed point, since the position last synced.
  const onChain = {
    shares: 14_073_748_835_532_800_000_000n,
    cumYes: 281_474_976_710_656n,
    cumNo: 171_691_131_867_483n,
    checkpointYes: 0n,
    checkpointNo: 0n,
    excessYes: 0n,
    excessNo: 19_501_528n,
  };

  it("adds what accrued per share since the last sync to the excess it already holds", () => {
    assert.deepEqual(lpResiduals(onChain), { yes: 50_000_000n, no: 49_999_999n });
  });

  it("is zero right after a claim, when the checkpoints have caught up and the excess is paid", () => {
    const claimed = { ...onChain, checkpointYes: onChain.cumYes, checkpointNo: onChain.cumNo, excessNo: 0n };
    assert.deepEqual(lpResiduals(claimed), { yes: 0n, no: 0n });
  });

  it("has nothing for a position with no shares", () => {
    assert.deepEqual(lpResiduals({ ...onChain, shares: 0n, excessNo: 0n }), { yes: 0n, no: 0n });
  });

  it("never goes negative if a checkpoint is ahead of the market's running total", () => {
    assert.deepEqual(lpResiduals({ ...onChain, checkpointYes: onChain.cumYes + 5n, excessNo: 0n }).yes, 0n);
  });
});

describe("idempotence of taking the seed back", () => {
  it("claims, redeems, and is then done: the seed comes back once, in two passes", () => {
    const l = withMarkets(league({ status: "FINISHED", checkpointsDone: CHECKPOINTS, stageStartTs: 11_200, pot: 1_000n * E6, creatorFeeClaimed: true }, 3), 3);
    const stake = (residualYes: bigint, residualNo: bigint) => ({ residualYes, residualNo, yes: 0n, no: 0n });
    const f = facts({
      markets: {
        0: market({ resolved: true, winningSide: 2, marketId: 600n, stake: stake(0n, 19_501_528n) }),
        1: market({ resolved: true, winningSide: 1, marketId: 601n, stake: stake(0n, 19_501_528n) }), // YES won: the NO is worth nothing
        2: market({ resolved: true, winningSide: 1, marketId: 602n, stake: stake(4n * E6, 0n) }),
      },
      authorityLamports: 0n,
      authorityFees: 0n,
      keeperUsdc: 100n * E6,
    });
    const now = NOMINAL_END + 5_000;
    const first = planActions(l, now, null, ctx(f));
    assert.deepEqual(first.map((a) => `${a.kind}:${"slot" in a ? a.slot : ""}`), ["claim_lp_residuals:0", "claim_lp_residuals:2"]);
    for (const a of first) {
      assert.ok(a.kind === "claim_lp_residuals");
      const stk = f.markets[a.slot]!.stake!;
      stk.yes += stk.residualYes;
      stk.no += stk.residualNo;
      stk.residualYes = stk.residualNo = 0n;
    }
    const second = planActions(l, now, null, ctx(f));
    assert.deepEqual(second.map((a) => `${a.kind}:${"slot" in a ? a.slot : ""}:${"amount" in a ? a.amount : ""}`), [`redeem_seed:0:${19_501_528n}`, `redeem_seed:2:${4n * E6}`]);
    for (const a of second) {
      assert.ok(a.kind === "redeem_seed");
      f.keeperUsdc += a.amount;
      f.markets[a.slot]!.stake!.yes = f.markets[a.slot]!.stake!.no = 0n;
    }
    assert.deepEqual(plan(l, now, null, ctx(f)), { actions: [], notes: [], done: true });
    assert.equal(f.keeperUsdc, 100n * E6 + 19_501_528n + 4n * E6, "what came back is the winning side's tokens, one mUSDC each");
  });
});

// ---------------------------------------------------------------------------
// Names, keys, prices

describe("actions", () => {
  const l = leaguePda(keeper, 12n);
  it("have keys that tell two actions apart and one action from itself", () => {
    const a: Action = { kind: "liquidate", league: l, slot: 1 };
    assert.equal(actionKey(a), actionKey({ kind: "liquidate", league: l, slot: 1 }));
    assert.notEqual(actionKey(a), actionKey({ kind: "liquidate", league: l, slot: 2 }));
    assert.notEqual(actionKey(a), actionKey({ kind: "start_league", league: l }));
    assert.notEqual(actionKey(a), actionKey({ kind: "liquidate", league: leaguePda(keeper, 13n), slot: 1 }));
  });

  it("are described by name and short keys, with no secret", () => {
    const text = describeAction({ kind: "seed_market", league: l, slot: 3, marketId: 42n, amount: 50_000_000n });
    assert.match(text, /seed_market/);
    assert.match(text, /slot 3/);
    assert.match(text, /50 mUSDC/);
    assert.ok(!text.includes(l.toBase58()), "the full key is not printed");
    assert.match(text, new RegExp(`${l.toBase58().slice(0, 4)}\\.\\.${l.toBase58().slice(-4)}`));
  });
});

describe("initialPriceBps", () => {
  it("starts a market at the chance of surviving every cut by luck, within 10% to 90%", () => {
    assert.equal(initialPriceBps(league({ cutBps: 2_500, numCheckpoints: 1 })), 7_500);
    assert.equal(initialPriceBps(league({ cutBps: 2_500, numCheckpoints: 3 })), 4_219); // 0.75^3 = 0.421875
    assert.equal(initialPriceBps(league({ cutBps: 5_000, numCheckpoints: 10 })), 1_000);
    assert.equal(initialPriceBps(league({ cutBps: 100, numCheckpoints: 1 })), 9_000);
    assert.equal(initialPriceBps(league({ cutBps: 0, numCheckpoints: 3 })), 9_000);
  });
});

// ---------------------------------------------------------------------------
// From action to instructions

describe("toInstructions", () => {
  const pk = leaguePda(keeper, 12n);
  const perpathon = new BorshInstructionCoder(convertIdlToCamelCase(PERPATHON_IDL as unknown as Idl));
  const pmAmm = new BorshInstructionCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl));
  const nameOf = (coder: BorshInstructionCoder, data: Buffer) => coder.decode(data)?.name;

  it("builds start_league", () => {
    const built = toInstructions({ kind: "start_league", league: pk }, keeper, () => 1n);
    assert.ok(built.type === "plain");
    assert.equal(built.ixs.length, 1);
    assert.ok(built.ixs[0]!.programId.equals(PROGRAM_ID));
    assert.equal(nameOf(perpathon, built.ixs[0]!.data), "startLeague");
  });

  it("builds create_spectator_market for the slot with the drawn id and a compute limit", () => {
    const built = toInstructions({ kind: "create_market", league: pk, slot: 5, initialPriceBps: 4_219 }, keeper, () => 31337n);
    assert.ok(built.type === "plain");
    assert.equal(built.ixs.length, 2); // compute limit, then the instruction
    const decoded = perpathon.decode(built.ixs[1]!.data)!;
    assert.equal(decoded.name, "createSpectatorMarket");
    const data = decoded.data as { slot: number; marketId: { toString(): string }; initialPriceBps: number };
    assert.equal(data.slot, 5);
    assert.equal(data.marketId.toString(), "31337");
    assert.equal(data.initialPriceBps, 4_219);
  });

  it("builds the deposit with the keeper as the liquidity provider", () => {
    const built = toInstructions({ kind: "seed_market", league: pk, slot: 0, marketId: 4242n, amount: 50_000_000n }, keeper, () => 1n);
    assert.ok(built.type === "plain");
    const ix = built.ixs[1]!;
    const decoded = pmAmm.decode(ix.data)!;
    assert.equal(decoded.name, "depositLiquidity");
    assert.equal((decoded.data as { amount: { toString(): string } }).amount.toString(), "50000000");
    assert.ok(ix.keys[0]!.pubkey.equals(keeper) && ix.keys[0]!.isSigner);
  });

  it("builds the account creation for the owners it names, paid by the keeper", () => {
    const owner = Keypair.generate().publicKey;
    const built = toInstructions({ kind: "ensure_atas", league: pk, owners: [owner] }, keeper, () => 1n);
    assert.ok(built.type === "plain");
    assert.equal(built.ixs.length, 1);
    assert.ok(built.ixs[0]!.keys[0]!.pubkey.equals(keeper));
    assert.ok(built.ixs[0]!.keys[1]!.pubkey.equals(ataOf(owner)));
  });

  it("builds resolve_spectator_market for the slot and market id", () => {
    const built = toInstructions({ kind: "resolve_market", league: pk, slot: 2, marketId: 9n }, keeper, () => 1n);
    assert.ok(built.type === "plain");
    const decoded = perpathon.decode(built.ixs.at(-1)!.data)!;
    assert.equal(decoded.name, "resolveSpectatorMarket");
    assert.equal((decoded.data as { slot: number }).slot, 2);
  });

  it("builds the fee claim and the sweep after making sure the creator's token account exists", () => {
    const claim = toInstructions({ kind: "claim_creator_fee", league: pk, amount: 1n }, keeper, () => 1n);
    assert.ok(claim.type === "plain");
    assert.equal(claim.ixs.length, 2);
    assert.ok(claim.ixs[0]!.keys[1]!.pubkey.equals(ataOf(keeper)));
    assert.equal(nameOf(perpathon, claim.ixs[1]!.data), "claimCreatorFee");

    for (const hasSource of [true, false]) {
      const sweep = toInstructions({ kind: "sweep", league: pk, hasSource }, keeper, () => 1n);
      assert.ok(sweep.type === "plain");
      assert.equal(nameOf(perpathon, sweep.ixs[1]!.data), "sweepMarketAuthority");
      const keys = sweep.ixs[1]!.keys.map((k) => k.pubkey.toBase58());
      assert.equal(keys.includes(ataOf(marketAuthorityPda(pk)).toBase58()), hasSource, "the source account is there only when it exists");
    }
  });

  it("describes a liquidation as a priced transaction for the slot", () => {
    const built = toInstructions({ kind: "liquidate", league: pk, slot: 6 }, keeper, () => 1n);
    assert.ok(built.type === "priced");
    assert.equal(built.notBeforeSecs, undefined);
  });

  it("describes a checkpoint as a priced transaction that must not be priced before its deadline", () => {
    const built = toInstructions({ kind: "run_checkpoint", league: pk, notBeforeUs: 10_650_000_000n }, keeper, () => 1n);
    assert.ok(built.type === "priced");
    assert.equal(built.notBeforeSecs, 10_650);
  });
});

// ---------------------------------------------------------------------------
// Command line, cooldowns, backoff, retries

describe("parseKeeperArgs", () => {
  const pk = Keypair.generate().publicKey;
  it("defaults to a dry run over the keeper's own leagues, looping", () => {
    assert.deepEqual(parseKeeperArgs([]), { send: false, once: false, league: undefined, creator: undefined, help: false });
  });
  it("reads --league, --creator, --once and --send", () => {
    assert.equal(parseKeeperArgs(["--league", pk.toBase58()]).league?.toBase58(), pk.toBase58());
    assert.equal(parseKeeperArgs(["--creator", pk.toBase58()]).creator?.toBase58(), pk.toBase58());
    const flags = parseKeeperArgs(["--once", "--send"]);
    assert.equal(flags.once, true);
    assert.equal(flags.send, true);
  });
  it("rejects both a league and a creator, a bad key, a missing value and an unknown flag", () => {
    assert.throws(() => parseKeeperArgs(["--league", pk.toBase58(), "--creator", pk.toBase58()]), /either/);
    assert.throws(() => parseKeeperArgs(["--league", "nope"]), /--league/);
    assert.throws(() => parseKeeperArgs(["--league"]), /--league/);
    assert.throws(() => parseKeeperArgs(["--bogus"]), /--bogus/);
  });
  it("never echoes a bad value that might be a secret", () => {
    assert.throws(
      () => parseKeeperArgs(["--league", "secret-value-0123456789"]),
      (e: Error) => !e.message.includes("secret-value-0123456789"),
    );
  });
});

describe("Cooldowns", () => {
  it("holds an action back after it fails, for longer after each failure, up to a cap", () => {
    const c = new Cooldowns(6_000, 30_000);
    assert.equal(c.blocked("a", 0), false);
    c.fail("a", 0);
    assert.equal(c.blocked("a", 5_999), true);
    assert.equal(c.blocked("a", 6_000), false);
    c.fail("a", 6_000); // second failure: 12 s
    assert.equal(c.blocked("a", 6_000 + 11_999), true);
    assert.equal(c.blocked("a", 6_000 + 12_000), false);
    c.fail("a", 20_000); // 24 s
    c.fail("a", 50_000); // 48 s, capped at 30 s
    assert.equal(c.blocked("a", 50_000 + 29_999), true);
    assert.equal(c.blocked("a", 50_000 + 30_000), false);
  });
  it("is per action, and forgets an action that went through", () => {
    const c = new Cooldowns(6_000, 30_000);
    c.fail("a", 0);
    assert.equal(c.blocked("b", 0), false);
    c.ok("a");
    assert.equal(c.blocked("a", 0), false);
    c.fail("a", 0);
    assert.equal(c.blocked("a", 5_999), true, "the count started again");
  });
});

describe("passDelayMs", () => {
  it("is 3 s, and doubles with each failed pass up to a minute", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(passDelayMs), [3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000]);
  });
});

describe("withRetry", () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);

  it("tries again after a failure, with growing pauses, and returns the first success", async () => {
    sleeps.length = 0;
    let calls = 0;
    const value = await withRetry(
      async () => {
        if (++calls < 3) throw new Error("rpc down");
        return "ok";
      },
      { attempts: 3, baseMs: 100, sleep },
    );
    assert.equal(value, "ok");
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [100, 200]);
  });

  it("gives up after the attempts and throws the last error", async () => {
    sleeps.length = 0;
    let calls = 0;
    await assert.rejects(
      withRetry(
        async () => {
          throw new Error(`failure ${++calls}`);
        },
        { attempts: 3, baseMs: 100, sleep },
      ),
      /failure 3/,
    );
    assert.equal(calls, 3);
  });

  it("does not retry what is not worth it", async () => {
    let calls = 0;
    await assert.rejects(
      withRetry(
        async () => {
          calls++;
          throw new Error("bad key");
        },
        { attempts: 3, baseMs: 1, sleep, retryable: (e) => !/bad key/.test((e as Error).message) },
      ),
      /bad key/,
    );
    assert.equal(calls, 1);
  });
});

// ---------------------------------------------------------------------------
// Failures: the program that failed FIRST decides which table a code is read in

describe("failures", () => {
  const PERPATHON = PROGRAM_ID.toBase58();
  const PM_AMM = PM_AMM_PROGRAM_ID.toBase58();
  const PYTH = "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt";
  const log = (...failures: [string, string][]) =>
    failures.map(([program, code]) => `Program ${program} failed: custom program error: 0x${code}`).join("\n");
  const pk = leaguePda(keeper, 12n);
  const act = (kind: "liquidate" | "run_checkpoint" | "start_league" | "resolve_market" | "claim_creator_fee" | "create_market" | "seed_market" | "claim_lp_residuals" | "redeem_seed"): Action => {
    switch (kind) {
      case "liquidate":
        return { kind, league: pk, slot: 0 };
      case "run_checkpoint":
        return { kind, league: pk, notBeforeUs: 1n };
      case "start_league":
        return { kind, league: pk };
      case "resolve_market":
        return { kind, league: pk, slot: 0, marketId: 1n };
      case "claim_creator_fee":
        return { kind, league: pk, amount: 1n };
      case "create_market":
        return { kind, league: pk, slot: 0, initialPriceBps: 5_000 };
      case "seed_market":
      case "claim_lp_residuals":
      case "redeem_seed":
        return { kind, league: pk, slot: 0, marketId: 1n, amount: 1n };
    }
  };

  it("takes Perpathon's 6000 as a stale price, and nobody else's", () => {
    assert.equal(isStalePriceFailure(log([PERPATHON, "1770"])), true);
    assert.equal(isStalePriceFailure(`transaction sig failed: {"InstructionError":[1,{"Custom":6000}]}`), true);
    assert.equal(isStalePriceFailure(log([PM_AMM, "1770"], [PERPATHON, "1770"])), false, "pm-AMM 6000 is MarketAlreadyResolved");
    assert.equal(isStalePriceFailure(log([PYTH, "1770"], [PERPATHON, "1770"])), false, "the verifier's own 6000");
    assert.equal(isStalePriceFailure(log([PERPATHON, "1777"])), false);
    assert.equal(isStalePriceFailure("blockhash not found"), false);
  });

  it("calls the races a keeper loses benign: somebody else got there first, or it is not time", () => {
    assert.equal(isBenignFailure(act("liquidate"), log([PERPATHON, "1779"])), true); // NotLiquidatable
    assert.equal(isBenignFailure(act("run_checkpoint"), log([PERPATHON, "1777"])), true); // CheckpointNotDue
    assert.equal(isBenignFailure(act("start_league"), log([PERPATHON, "1785"])), true); // AlreadyStarted
    assert.equal(isBenignFailure(act("claim_creator_fee"), log([PERPATHON, "177c"])), true); // AlreadyClaimed
    assert.equal(isBenignFailure(act("resolve_market"), log([PM_AMM, "1770"], [PERPATHON, "1770"])), true); // MarketAlreadyResolved
    assert.equal(isBenignFailure(act("resolve_market"), log([PM_AMM, "1773"], [PERPATHON, "1773"])), true); // MarketNotExpired
    // A claim read back from the chain a moment too early is sent twice: the second finds nothing left to claim or redeem.
    assert.equal(isBenignFailure(act("claim_lp_residuals"), log([PM_AMM, "177b"])), true); // NoResidualsToClaim
    assert.equal(isBenignFailure(act("redeem_seed"), log([PM_AMM, "1776"])), true); // InsufficientBalance
  });

  it("does not call a real failure benign, nor read a code through the wrong program", () => {
    assert.equal(isBenignFailure(act("liquidate"), log([PERPATHON, "1770"])), false, "a stale price is for the retry, not a skip");
    assert.equal(isBenignFailure(act("seed_market"), "insufficient funds"), false);
    assert.equal(isBenignFailure(act("create_market"), "blockhash not found"), false);
    // pm-AMM 6007 (slippage) must not read as Perpathon's CheckpointNotDue, nor 6009 (invalid price) as NotLiquidatable
    assert.equal(isBenignFailure(act("run_checkpoint"), log([PM_AMM, "1777"], [PERPATHON, "1777"])), false);
    assert.equal(isBenignFailure(act("liquidate"), log([PM_AMM, "1779"], [PERPATHON, "1779"])), false);
    assert.equal(isBenignFailure(act("resolve_market"), log([PERPATHON, "1770"])), false);
    assert.equal(isBenignFailure(act("claim_lp_residuals"), log([PERPATHON, "177b"])), false, "Perpathon's 6011 is not pm-AMM's");
    assert.equal(isBenignFailure(act("claim_lp_residuals"), log([PM_AMM, "1770"])), false, "a settled-market refusal is a real failure here");
    assert.equal(isBenignFailure(act("redeem_seed"), "insufficient funds"), false);
  });
});
