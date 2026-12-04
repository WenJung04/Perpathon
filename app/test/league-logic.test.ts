// The pure helpers behind the league page: no React, no network. Time comes in as chain seconds.
import type { LeagueView, SlotView } from "@perpathon/client";
import { Keypair } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  checkpointNumber,
  courseProgress,
  courseStops,
  cutShare,
  formatChips,
  formatPrice,
  nextCheckpointTs,
  runnersLeftAfter,
  signed,
  spokenDuration,
  stageLength,
} from "@/lib/league";
import { chipsToSize, parseChips, previewTrade } from "@/lib/ticket";

const E6 = 1_000_000n;
const MARKS = { SOL: 100n * E6, BTC: 50_000n * E6, ETH: 2_000n * E6 };
const FLAT = { SOL: { size: 0n, entry: 0n }, BTC: { size: 0n, entry: 0n }, ETH: { size: 0n, entry: 0n } };

function slot(index: number, over: Partial<SlotView> = {}): SlotView {
  return {
    index,
    owner: Keypair.generate().publicKey,
    spectatorMarket: null,
    cash: 10_000n * E6,
    finalEquity: 0n,
    stageNotional: 0n,
    positions: FLAT,
    status: "ALIVE",
    outAtCheckpoint: 0,
    claimed: false,
    joinIndex: index,
    ...over,
  };
}

function league(over: Partial<LeagueView> = {}): LeagueView {
  return {
    creator: Keypair.generate().publicKey,
    mint: Keypair.generate().publicKey,
    leagueId: 12n,
    buyIn: 10_000_000n,
    pot: 240_000_000n,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    lastPriceTsUs: 0n,
    startTs: 1_000,
    checkpointInterval: 600,
    stageStartTs: 10_000,
    cutBps: 2500,
    maxLeverage: 20,
    maintBps: 250,
    creatorFeeBps: 500,
    numCheckpoints: 4,
    checkpointsDone: 2,
    playerCount: 24,
    status: "LIVE",
    creatorFeeClaimed: false,
    players: [],
    ...over,
  };
}

describe("checkpoint timing", () => {
  it("the next checkpoint is due one interval after the stage started", () => {
    expect(nextCheckpointTs(league({ stageStartTs: 10_000, checkpointInterval: 600 }))).toBe(10_600);
  });

  it("numbers the upcoming checkpoint from 1 and stops at the last one", () => {
    expect(checkpointNumber(league({ checkpointsDone: 2 }))).toBe(3);
    expect(checkpointNumber(league({ checkpointsDone: 4 }))).toBe(4);
  });
});

describe("copy helpers", () => {
  it("names the stage length", () => {
    expect(stageLength(600)).toBe("10-minute");
    expect(stageLength(60)).toBe("1-minute");
    expect(stageLength(3600)).toBe("1-hour");
    expect(stageLength(86_400)).toBe("24-hour");
    expect(stageLength(259_200)).toBe("3-day");
    expect(stageLength(90)).toBe("90-second");
  });

  it("names the share that is cut", () => {
    expect(cutShare(2500)).toBe("quarter");
    expect(cutShare(5000)).toBe("half");
    expect(cutShare(1000)).toBe("10%");
    expect(cutShare(1250)).toBe("12.5%");
  });

  it("says a duration aloud", () => {
    expect(spokenDuration(402)).toBe("6 minutes 42 seconds");
    expect(spokenDuration(61)).toBe("1 minute 1 second");
    expect(spokenDuration(3725)).toBe("1 hour 2 minutes 5 seconds");
    expect(spokenDuration(0)).toBe("0 seconds");
    expect(spokenDuration(-5)).toBe("0 seconds");
    expect(spokenDuration(90_000)).toBe("1 day 1 hour");
  });

  it("formats chips, prices and signed changes", () => {
    expect(formatChips(10_915.4)).toBe("10,915");
    expect(formatChips(1.9, 2)).toBe("1.90");
    expect(formatPrice(142.38)).toBe("$142.38");
    expect(formatPrice(98_410.2)).toBe("$98,410");
    expect(formatPrice(3_912.4)).toBe("$3,912");
    expect(formatPrice(0.5)).toBe("$0.50");
    expect(signed(36.64)).toBe("+36.6");
    expect(signed(-7.94)).toBe("−7.9");
    expect(signed(0)).toBe("0.0");
  });
});

describe("the course", () => {
  const players = [
    ...Array.from({ length: 16 }, (_, i) => slot(i)),
    ...Array.from({ length: 3 }, (_, i) => slot(16 + i, { status: "CUT", outAtCheckpoint: 0 })),
    ...Array.from({ length: 5 }, (_, i) => slot(19 + i, { status: "CUT", outAtCheckpoint: 1 })),
    slot(24, { status: "LIQUIDATED", outAtCheckpoint: 2 }),
  ];
  const live = league({ players, playerCount: 25 });

  it("counts the runners left after each checkpoint from where they went out", () => {
    expect(runnersLeftAfter(live, 1)).toBe(22);
    expect(runnersLeftAfter(live, 2)).toBe(17);
    expect(runnersLeftAfter(live, 3)).toBe(16);
  });

  it("lists start, the checkpoints and the finish, with the next one counting down", () => {
    const stops = courseStops(live, 10_600 - 402);
    expect(stops.map((s) => s.name)).toEqual(["Start", "Checkpoint 1", "Checkpoint 2", "Checkpoint 3", "Finish"]);
    expect(stops.map((s) => s.state)).toEqual(["passed", "passed", "passed", "current", "upcoming"]);
    expect(stops.map((s) => s.note)).toEqual(["25 runners", "22 left", "17 left", "in 06:42", "Pot splits"]);
  });

  it("says due once the deadline has passed, and shows survivors when finished", () => {
    expect(courseStops(live, 10_600)[3].note).toBe("due now");
    const done = league({ status: "FINISHED", checkpointsDone: 4, players: [slot(0, { status: "SURVIVOR" }), slot(1, { status: "SURVIVOR" })], playerCount: 2 });
    const stops = courseStops(done, 99_999);
    expect(stops.every((s) => s.state === "passed")).toBe(true);
    expect(stops[4]).toMatchObject({ name: "Finish", note: "2 survivors" });
  });

  it("registration starts at the start and promises the cut for later stops", () => {
    const stops = courseStops(league({ status: "REGISTRATION", checkpointsDone: 0, playerCount: 14, players: players.slice(0, 14) }), 0);
    expect(stops[0]).toMatchObject({ state: "current", note: "14 joined" });
    expect(stops[1]).toMatchObject({ state: "upcoming", note: "Bottom quarter out" });
  });

  it("moves the progress along the track with the stage's elapsed time", () => {
    expect(courseProgress(league({ status: "REGISTRATION", checkpointsDone: 0 }), 5)).toBe(0);
    expect(courseProgress(live, 10_000)).toBeCloseTo(2 / 4);
    expect(courseProgress(live, 10_300)).toBeCloseTo(2.5 / 4);
    expect(courseProgress(live, 99_999)).toBeCloseTo(3 / 4); // overdue: waits at the checkpoint
    expect(courseProgress(league({ status: "FINISHED", checkpointsDone: 4 }), 0)).toBe(1);
    expect(courseProgress(league({ status: "CANCELLED", checkpointsDone: 0 }), 0)).toBe(0);
  });
});

describe("parseChips", () => {
  it("reads whole chips, with or without thousands separators", () => {
    expect(parseChips("3,800")).toEqual({ ok: true, chips: 3800 });
    expect(parseChips(" 100 ")).toEqual({ ok: true, chips: 100 });
    expect(parseChips("12000")).toEqual({ ok: true, chips: 12_000 });
  });

  it("asks for an amount when empty, with no error shown", () => {
    expect(parseChips("")).toEqual({ ok: false, message: null });
    expect(parseChips("   ")).toEqual({ ok: false, message: null });
  });

  it("holds the minimum trade at 100 chips", () => {
    for (const raw of ["0", "1", "99"]) {
      expect(parseChips(raw)).toEqual({ ok: false, message: "The minimum trade is 100 chips" });
    }
    expect(parseChips("100").ok).toBe(true);
  });

  it("rejects anything that is not whole chips", () => {
    for (const raw of ["abc", "1.5", "-500", "1e3", "+500", "0x64", "５００", "1 000"]) {
      expect(parseChips(raw), raw).toEqual({ ok: false, message: "Use whole chips, like 1,000" });
    }
    expect(parseChips("9".repeat(14))).toEqual({ ok: false, message: "That amount is too large" });
  });
});

describe("chipsToSize", () => {
  it("is the base size that buys that notional, rounded up so the minimum is always met", () => {
    expect(chipsToSize(3800, 100n * E6)).toBe(38n * E6);
    // 100 chips at 3 chips a unit: 33.333333 units rounds up to 33.333334 (notional just above 100, never below)
    expect(chipsToSize(100, 3n * E6)).toBe(33_333_334n);
    expect(chipsToSize(100, 3n * E6) * (3n * E6) / E6).toBeGreaterThanOrEqual(100n * E6);
  });
});

describe("previewTrade", () => {
  const lg = league();
  const fresh = slot(0);

  it("shows leverage, fee and liquidation price of a 19x long", () => {
    const p = previewTrade({ slot: fresh, league: lg, marks: MARKS, market: "SOL", side: "long", chips: 190_000 });
    expect(p.error).toBeNull();
    expect(p.sizeDelta).toBe(1_900n * E6);
    expect(p.fee).toBeCloseTo(95);
    expect(p.leverage).toBeCloseTo(190_000 / 9_905);
    expect(p.liquidationPrice).toBeCloseTo(97.2173, 3);
  });

  it("a short has the opposite sign and a liquidation price above the market", () => {
    const p = previewTrade({ slot: fresh, league: lg, marks: MARKS, market: "BTC", side: "short", chips: 10_000 });
    expect(p.sizeDelta).toBe(-(10_000n * E6 * E6) / (50_000n * E6));
    expect(p.liquidationPrice).toBeGreaterThan(50_000);
  });

  it("has no liquidation price when the position cannot be reached", () => {
    const p = previewTrade({ slot: fresh, league: lg, marks: MARKS, market: "SOL", side: "long", chips: 1_000 });
    expect(p.error).toBeNull();
    expect(p.liquidationPrice).toBeNull();
  });

  it("refuses a trade above the leverage limit", () => {
    const p = previewTrade({ slot: fresh, league: lg, marks: MARKS, market: "SOL", side: "long", chips: 250_000 });
    expect(p.error).toBe("That would take you above 20x leverage");
  });

  it("allows a trade that only reduces the notional even above the limit", () => {
    const heavy = slot(0, { cash: 1_000n * E6, positions: { ...FLAT, SOL: { size: 2_000n * E6, entry: 100n * E6 } } }); // 200x
    const p = previewTrade({ slot: heavy, league: lg, marks: MARKS, market: "SOL", side: "short", chips: 1_000 });
    expect(p.error).toBeNull();
  });

  it("tracks the stage volume and when the runner becomes active", () => {
    const idle = slot(0, { stageNotional: 6_200n * E6 });
    const reaches = previewTrade({ slot: idle, league: lg, marks: MARKS, market: "SOL", side: "long", chips: 3_800 });
    expect(reaches).toMatchObject({ activeNow: false, activeAfter: true, stageAfter: 10_000 });
    const short = previewTrade({ slot: idle, league: lg, marks: MARKS, market: "SOL", side: "long", chips: 1_000 });
    expect(short).toMatchObject({ activeNow: false, activeAfter: false, stageAfter: 7_200 });
    const busy = previewTrade({ slot: slot(0, { stageNotional: 12_000n * E6 }), league: lg, marks: MARKS, market: "SOL", side: "long", chips: 1_000 });
    expect(busy.activeNow).toBe(true);
  });
});
