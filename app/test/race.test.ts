import type { LeagueView, Market, SlotView } from "@perpathon/client";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_STAGE_NOTIONAL_E6,
  applyTrade,
  cutLineIndex,
  equityOf,
  isLiquidatable,
  leverageAfter,
  liquidationPrice,
  marginOk,
  notionalOf,
  rankSlots,
  selectCuts,
  stageNotionalNeeded,
  START_CHIPS_E6,
  type Marks,
} from "@/lib/race";

/** Chips (or USD) as the e6 integers the program stores. */
const e6 = (n: number): bigint => BigInt(Math.round(n * 1e6));
const flat = (): SlotView["positions"] => ({
  SOL: { size: 0n, entry: 0n },
  BTC: { size: 0n, entry: 0n },
  ETH: { size: 0n, entry: 0n },
});
const marks = (sol = 100, btc = 100_000, eth = 4_000): Marks => ({ SOL: e6(sol), BTC: e6(btc), ETH: e6(eth) });

function slot(index: number, over: Partial<SlotView> = {}): SlotView {
  return {
    index,
    owner: new PublicKey(new Uint8Array(32).fill(index + 1)),
    spectatorMarket: null,
    cash: START_CHIPS_E6,
    positions: flat(),
    finalEquity: 0n,
    stageNotional: 0n,
    status: "ALIVE",
    outAtCheckpoint: 0,
    claimed: false,
    joinIndex: index,
    ...over,
  };
}

function league(players: SlotView[], over: Partial<LeagueView> = {}): LeagueView {
  return {
    creator: Keypair.generate().publicKey,
    mint: Keypair.generate().publicKey,
    leagueId: 1n,
    buyIn: 10_000_000n,
    startTs: 1_000,
    checkpointInterval: 600,
    stageStartTs: 1_000,
    pot: 40_000_000n,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    cutBps: 2_500,
    maxLeverage: 20,
    maintBps: 500,
    creatorFeeBps: 500,
    numCheckpoints: 4,
    checkpointsDone: 0,
    status: "LIVE",
    playerCount: players.length,
    creatorFeeClaimed: false,
    lastPriceTsUs: 0n,
    players,
    ...over,
  };
}

/** What `trade` leaves behind for a fill of `sizeSol` SOL at 100 USD: cash after the 5 bps fee, one position, the notional. */
function tradedSol(index: number, sizeSol: number, over: Partial<SlotView> = {}): SlotView {
  const notional = e6(Math.abs(sizeSol) * 100);
  return slot(index, {
    cash: START_CHIPS_E6 - (notional * 5n) / 10_000n,
    positions: { ...flat(), SOL: { size: e6(sizeSol), entry: e6(100) } },
    stageNotional: notional,
    ...over,
  });
}

describe("equityOf and notionalOf", () => {
  it("is cash plus unrealised PnL, like the program's equity() test", () => {
    const s = slot(0, { cash: e6(10_000), positions: { ...flat(), SOL: { size: e6(2), entry: e6(100) } } });
    const m = { SOL: e6(110), BTC: e6(100_000), ETH: e6(4_000) };
    expect(equityOf(s, m)).toBe(e6(10_020));
    expect(notionalOf(s, m)).toBe(e6(220));
  });

  it("truncates each term toward zero, as the program's i128 division does", () => {
    const long = slot(0, { cash: 0n, positions: { ...flat(), SOL: { size: 1n, entry: e6(100) } } });
    const short = slot(0, { cash: 0n, positions: { ...flat(), SOL: { size: -1n, entry: e6(100) } } });
    const m = { SOL: e6(100.5), BTC: 0n, ETH: 0n }; // size 1e-6 x 0.5 USD = 0.5 e-6: floors to 0 both ways
    expect(equityOf(long, m)).toBe(0n);
    expect(equityOf(short, m)).toBe(0n);
  });

  it("counts every market, long and short", () => {
    const s = slot(0, {
      cash: e6(100),
      positions: { SOL: { size: e6(-2), entry: e6(100) }, BTC: { size: e6(0.01), entry: e6(90_000) }, ETH: { size: 0n, entry: 0n } },
    });
    // SOL: -2 x (110 - 100) = -20; BTC: 0.01 x (100_000 - 90_000) = +100
    expect(equityOf(s, marks(110))).toBe(e6(180));
    expect(notionalOf(s, marks(110))).toBe(e6(220) + e6(1_000));
  });
});

describe("isLiquidatable (the program's rule)", () => {
  it("is true when equity is not positive or below the maintenance share of notional", () => {
    expect(isLiquidatable(e6(400), e6(10_000), 500)).toBe(true);
    expect(isLiquidatable(e6(600), e6(10_000), 500)).toBe(false);
    expect(isLiquidatable(e6(500), e6(10_000), 500)).toBe(false); // exactly at maintenance is fine
    expect(isLiquidatable(0n, 0n, 500)).toBe(true);
  });
});

describe("selectCuts (math.rs select_cuts)", () => {
  const entry = (slotIndex: number, equity: number, joinIndex: number, active = true) => ({
    slot: slotIndex,
    equity: BigInt(equity),
    active,
    joinIndex,
  });

  it("cuts the bottom quarter, ties to the later joiner", () => {
    const alive = [
      entry(0, 100, 0),
      entry(1, 50, 1),
      entry(2, 50, 2),
      entry(3, 200, 3),
      entry(4, 10, 4),
      entry(5, 300, 5),
      entry(6, 90, 6),
      entry(7, 80, 7),
    ];
    expect(selectCuts(alive, 2_500).sort()).toEqual([2, 4]);
  });

  it("cuts the idle first, then a quarter of the active", () => {
    const alive = [
      entry(0, 500, 0, false),
      entry(1, 900, 1, false),
      entry(2, 100, 2),
      entry(3, 200, 3),
      entry(4, 300, 4),
    ];
    expect(selectCuts(alive, 2_500).sort()).toEqual([0, 1, 2]);
  });

  it("keeps one survivor: all idle keeps the best equity, a lone player is never cut", () => {
    const alive = [entry(0, 5, 0, false), entry(1, 9, 1, false)];
    expect(selectCuts(alive, 2_500)).toEqual([0]);
    expect(selectCuts(alive.slice(0, 1), 2_500)).toEqual([]);
    // all idle, equal equity: the earlier joiner survives
    expect(selectCuts([entry(0, 7, 0, false), entry(1, 7, 1, false)], 2_500)).toEqual([1]);
  });

  it("rounds the quarter up: ceil(n x cutBps / 10,000)", () => {
    const ten = Array.from({ length: 10 }, (_, i) => entry(i, 100 + i, i)); // equity rises with the slot
    expect(selectCuts(ten, 2_500).sort()).toEqual([0, 1, 2]); // ceil(2.5) = 3
    expect(selectCuts(ten.slice(0, 5), 2_500).sort()).toEqual([0, 1]); // ceil(1.25) = 2
    expect(selectCuts(ten.slice(0, 4), 2_500)).toEqual([0]); // exactly 1
    expect(selectCuts(ten, 5_000).sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("cuts at least one and never all of the active", () => {
    // 2 active at 25%: ceil(0.5) = 1; at 50% with 2 active still only 1 (one survivor stays)
    expect(selectCuts([entry(0, 10, 0), entry(1, 20, 1)], 2_500)).toEqual([0]);
    expect(selectCuts([entry(0, 10, 0), entry(1, 20, 1)], 5_000)).toEqual([0]);
    // one active among idle: nobody active is cut, the idle go
    expect(selectCuts([entry(0, 10, 0, false), entry(1, 20, 1)], 2_500)).toEqual([0]);
  });
});

describe("rankSlots on the program's idle_and_bottom_quarter_cut scenario", () => {
  // p0, p1 and p2 trade 100 SOL at 100 (p1 short), p3 sits out; SOL rallies to 120.
  const players = [tradedSol(0, 100), tradedSol(1, -100), tradedSol(2, 100), slot(3)];
  const at120 = marks(120);
  const rows = rankSlots(league(players), at120);

  it("computes the equities the program ranks by", () => {
    expect(equityOf(players[0]!, at120)).toBe(e6(11_995));
    expect(equityOf(players[1]!, at120)).toBe(e6(7_995));
    expect(equityOf(players[3]!, at120)).toBe(e6(10_000));
  });

  it("cuts the idle p3 and the weakest active p1, keeps p0 and p2", () => {
    const byslot = Object.fromEntries(rows.map((r) => [r.slot, r]));
    expect(byslot[1]!.status).toBe("below");
    expect(byslot[3]!.status).toBe("idle");
    expect(byslot[0]!.status).toBe("safe");
    expect(byslot[2]!.status).toBe("safe");
    expect(rows.filter((r) => r.wouldCut).map((r) => r.slot).sort()).toEqual([1, 3]);
  });

  it("lists the kept first (best equity, earlier joiner on a tie), then the cut, with one cut line", () => {
    expect(rows.map((r) => r.slot)).toEqual([0, 2, 3, 1]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4]);
    expect(rows.map((r) => r.cutBefore)).toEqual([false, false, true, false]);
    expect(cutLineIndex(league(players), at120)).toBe(2);
  });

  it("fills the display fields", () => {
    const first = rows[0]!;
    expect(first.bib).toBe("001");
    expect(first.owner.equals(players[0]!.owner)).toBe(true);
    expect(first.chips).toBeCloseTo(11_995, 6);
    expect(first.changePct).toBeCloseTo(19.95, 6);
    expect(first.stageVolume).toBe(10_000);
    expect(first.active).toBe(true);
    expect(first.liquidatable).toBe(false);
    const idle = rows.find((r) => r.slot === 3)!;
    expect(idle.active).toBe(false);
    expect(idle.stageVolume).toBe(0);
    expect(idle.changePct).toBe(0);
    expect(rows.find((r) => r.slot === 3)!.bib).toBe("004");
  });
});

describe("rankSlots, other rules of the checkpoint", () => {
  it("makes activity a full 10,000 chips of notional: 9,999 is idle", () => {
    // SOL at 99. p0 100 SOL long, p1 100 SOL long (in two trades), p2 short 99.99, p3 idle, p4 120 long.
    const players = [
      tradedSol(0, 100),
      tradedSol(1, 100),
      tradedSol(2, -99.99, { stageNotional: ACTIVE_STAGE_NOTIONAL_E6 - 1_000_000n }),
      slot(3),
      tradedSol(4, 120),
    ];
    const rows = rankSlots(league(players), marks(99));
    expect(rows.filter((r) => r.wouldCut).map((r) => r.slot).sort()).toEqual([2, 3, 4]);
    expect(rows.find((r) => r.slot === 2)!.status).toBe("idle");
    expect(rows.find((r) => r.slot === 4)!.status).toBe("below");
    expect(rows.slice(0, 2).map((r) => r.slot)).toEqual([0, 1]);
    expect(stageNotionalNeeded(players[2]!)).toBe(1_000_000n);
  });

  it("takes liquidatable players out of the ranking first", () => {
    // p0 holds a 19x long that SOL at 94 wipes out; the other three are active and ranked without it.
    const players = [tradedSol(0, 1_900), tradedSol(1, -100), tradedSol(2, 100), tradedSol(3, 200)];
    const lg = league(players);
    const rows = rankSlots(lg, marks(94));
    const p0 = rows.find((r) => r.slot === 0)!;
    expect(p0.liquidatable).toBe(true);
    expect(p0.wouldCut).toBe(true);
    expect(p0.status).toBe("below");
    expect(rows[rows.length - 1]!.slot).toBe(0);
    // ceil(3 x 25%) = 1 of the rest is cut: p3 (the biggest remaining long), not p1 (the short gains)
    const cut = rows.filter((r) => r.wouldCut && !r.liquidatable).map((r) => r.slot);
    expect(cut).toEqual([3]);
    expect(rows.map((r) => r.slot)).toEqual([1, 2, 3, 0]);
    expect(cutLineIndex(lg, marks(94))).toBe(2);
  });

  it("shows finished runners as survivors and out runners after the live ones", () => {
    const players = [
      slot(0, { status: "CUT", outAtCheckpoint: 0, cash: e6(8_000), finalEquity: e6(8_000) }),
      slot(1, { status: "ALIVE", stageNotional: ACTIVE_STAGE_NOTIONAL_E6, cash: e6(9_000) }),
      slot(2, { status: "LIQUIDATED", outAtCheckpoint: 1, cash: 0n }),
      slot(3, { status: "ALIVE", stageNotional: ACTIVE_STAGE_NOTIONAL_E6, cash: e6(11_000) }),
    ];
    const rows = rankSlots(league(players), marks());
    expect(rows.map((r) => [r.slot, r.status])).toEqual([
      [3, "safe"],
      [1, "below"],
      [2, "out"], // went out later (checkpoint 1), so first among the out
      [0, "out"],
    ]);

    const done = rankSlots(
      league(
        [
          slot(0, { status: "SURVIVOR", cash: e6(9_000), finalEquity: e6(9_000) }),
          slot(1, { status: "SURVIVOR", cash: e6(12_000), finalEquity: e6(12_000) }),
          slot(2, { status: "CUT", outAtCheckpoint: 2, cash: e6(7_000), finalEquity: e6(7_000) }),
        ],
        { status: "FINISHED", checkpointsDone: 4 },
      ),
      marks(),
    );
    expect(done.map((r) => [r.slot, r.status])).toEqual([
      [1, "survivor"],
      [0, "survivor"],
      [2, "out"],
    ]);
    expect(done.some((r) => r.cutBefore)).toBe(false);
    expect(done[0]!.chips).toBe(12_000);
  });

  it("draws no cut line before the race is live", () => {
    const lg = league([slot(0), slot(1), slot(2)], { status: "REGISTRATION" });
    const rows = rankSlots(lg, marks());
    expect(rows.every((r) => r.status === "safe" && !r.wouldCut && !r.cutBefore)).toBe(true);
    expect(cutLineIndex(lg, marks())).toBe(-1);
  });

  it("never cuts a lone runner and draws no line", () => {
    const lg = league([slot(0), slot(1, { status: "CUT", outAtCheckpoint: 0 })]);
    const rows = rankSlots(lg, marks());
    expect(rows[0]!.wouldCut).toBe(false);
    expect(rows[0]!.status).toBe("idle");
    expect(cutLineIndex(lg, marks())).toBe(-1);
  });

  it("draws the line before rank 13 of 16 active runners", () => {
    const players = Array.from({ length: 16 }, (_, i) =>
      slot(i, { cash: e6(10_000 + 100 * (16 - i)), stageNotional: ACTIVE_STAGE_NOTIONAL_E6 }),
    );
    const lg = league(players);
    expect(cutLineIndex(lg, marks())).toBe(12);
    const rows = rankSlots(lg, marks());
    expect(rows.filter((r) => r.status === "below").map((r) => r.rank)).toEqual([13, 14, 15, 16]);
  });
});

describe("liquidationPrice", () => {
  const long = (leverage: number) => {
    const notional = leverage * 100; // chips, with cash 100
    return slot(0, { cash: e6(100), positions: { ...flat(), SOL: { size: e6(notional / 100), entry: e6(100) } } });
  };

  it("is 100 x (18/19) / 0.95 for a 19x long SOL at 100 with 5% maintenance", () => {
    const price = liquidationPrice(long(19), "SOL", marks(), 500)!;
    expect(price).toBeCloseTo((100 * (18 / 19)) / 0.95, 4);
    expect(price).toBeCloseTo(99.72, 2);
  });

  it("is about 84.21 for a 5x long", () => {
    expect(liquidationPrice(long(5), "SOL", marks(), 500)).toBeCloseTo(84.21, 2);
  });

  it("is above the entry for a short", () => {
    const short = slot(0, { cash: e6(100), positions: { ...flat(), SOL: { size: e6(-19), entry: e6(100) } } });
    // 100 + 19 x (100 - p) = 5% x 19 p  =>  p = 2000 / 19.95
    expect(liquidationPrice(short, "SOL", marks(), 500)).toBeCloseTo(2_000 / 19.95, 4);
  });

  it("has no price without a position, or when no fall in the price can liquidate it", () => {
    expect(liquidationPrice(slot(0), "SOL", marks(), 500)).toBeNull();
    const hedged = slot(0, { cash: e6(10_000), positions: { ...flat(), SOL: { size: e6(1), entry: e6(100) } } });
    expect(liquidationPrice(hedged, "SOL", marks(), 500)).toBeNull();
  });

  it("puts the slot exactly on the maintenance line, with other markets held at their marks", () => {
    const s = slot(0, {
      cash: e6(500),
      positions: {
        SOL: { size: e6(30), entry: e6(100) },
        BTC: { size: e6(-0.05), entry: e6(100_000) },
        ETH: { size: e6(0.4), entry: e6(4_000) },
      },
    });
    const price = liquidationPrice(s, "SOL", marks(), 500)!;
    expect(price).toBeGreaterThan(0);
    const there = marks(price);
    const equity = Number(equityOf(s, there));
    const notional = Number(notionalOf(s, there));
    // on the line to within the e6 price grid (30 SOL x 1e-6 USD, scaled by the bps)
    expect(Math.abs(equity * 10_000 - notional * 500)).toBeLessThan(1e6);
    expect(isLiquidatable(equityOf(s, marks(price + 0.01)), notionalOf(s, marks(price + 0.01)), 500)).toBe(false);
    expect(isLiquidatable(equityOf(s, marks(price - 0.01)), notionalOf(s, marks(price - 0.01)), 500)).toBe(true);
  });
});

describe("applyTrade and leverageAfter", () => {
  it("replays the program's fill sequence (open, add, reduce, flip, close)", () => {
    let s = slot(0, { cash: e6(100_000) });
    const fill = (sizeSol: number, price: number) => {
      const after = applyTrade(s, { market: "SOL", sizeDelta: e6(sizeSol) }, marks(price));
      s = { ...s, cash: after.cash, positions: after.positions };
      return after;
    };
    const open = fill(2, 100);
    expect([s.positions.SOL.size, s.positions.SOL.entry, open.realized]).toEqual([e6(2), e6(100), 0n]);
    fill(2, 110);
    expect([s.positions.SOL.size, s.positions.SOL.entry]).toEqual([e6(4), e6(105)]);
    const reduce = fill(-1, 120);
    expect([s.positions.SOL.size, s.positions.SOL.entry, reduce.realized]).toEqual([e6(3), e6(105), e6(15)]);
    const flip = fill(-5, 100);
    expect([s.positions.SOL.size, s.positions.SOL.entry, flip.realized]).toEqual([e6(-2), e6(100), e6(-15)]);
    const close = fill(2, 90);
    expect([s.positions.SOL.size, s.positions.SOL.entry, close.realized]).toEqual([0n, 0n, e6(20)]);
  });

  it("takes 5 bps of the traded notional out of cash, floored", () => {
    const after = applyTrade(slot(0), { market: "SOL", sizeDelta: e6(100) }, marks());
    expect(after.traded).toBe(e6(10_000));
    expect(after.fee).toBe(e6(5));
    expect(after.cash).toBe(START_CHIPS_E6 - e6(5));
  });

  it("refuses a zero size", () => {
    expect(() => applyTrade(slot(0), { market: "SOL", sizeDelta: 0n }, marks())).toThrow(/zero/i);
  });

  it("gives the leverage after the trade, counting the fee", () => {
    // 1,900 SOL at 100 = 190,000 chips on 10,000 - 95 fee
    const lev = leverageAfter(slot(0), { market: "SOL", sizeDelta: e6(1_900) }, marks());
    expect(lev).toBeCloseTo(190_000 / 9_905, 6);
    expect(lev).toBeGreaterThan(19);
  });

  it("goes down when the trade reduces the position, and is 0 when flat", () => {
    const s = tradedSol(0, 1_000);
    const before = leverageAfter(s, { market: "SOL", sizeDelta: e6(1) }, marks());
    const after = leverageAfter(s, { market: "SOL", sizeDelta: e6(-500) }, marks());
    expect(after).toBeLessThan(before);
    expect(leverageAfter(s, { market: "SOL", sizeDelta: e6(-1_000) }, marks())).toBe(0);
  });

  it("is infinite when the trade leaves no equity", () => {
    const broke = slot(0, { cash: e6(1), positions: { ...flat(), SOL: { size: e6(100), entry: e6(100) } } });
    expect(leverageAfter(broke, { market: "SOL", sizeDelta: e6(1) }, marks(90))).toBe(Infinity);
  });

  it("feeds liquidationPrice for a ticket preview", () => {
    const after = applyTrade(slot(0, { cash: e6(100) }), { market: "SOL", sizeDelta: e6(19) }, marks());
    // cash 100 - fee 0.95: a bit above the 99.72 of a fee-free 19x
    expect(liquidationPrice(after, "SOL", marks(), 500)).toBeGreaterThan(99.72);
  });
});

describe("marginOk (the program's trade check)", () => {
  it("allows exactly max leverage, refuses beyond it, allows a reducing trade", () => {
    expect(marginOk(e6(10_000), e6(200_000), 0n, 20)).toBe(true);
    expect(marginOk(e6(10_000), e6(200_000) + 1n, 0n, 20)).toBe(false);
    expect(marginOk(e6(5_000), e6(150_000), e6(160_000), 20)).toBe(true);
    expect(marginOk(0n, 0n, e6(1), 20)).toBe(false); // equity must stay positive
  });
});

describe("stageNotionalNeeded", () => {
  it("is what is missing to 10,000 chips, never below zero", () => {
    expect(stageNotionalNeeded(slot(0, { stageNotional: e6(6_200) }))).toBe(e6(3_800));
    expect(stageNotionalNeeded(slot(0, { stageNotional: ACTIVE_STAGE_NOTIONAL_E6 }))).toBe(0n);
    expect(stageNotionalNeeded(slot(0, { stageNotional: e6(12_000) }))).toBe(0n);
  });
});

// A compile-time check that the market keys are what the client uses.
const _markets: Market[] = ["SOL", "BTC", "ETH"];
void _markets;
