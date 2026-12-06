import type { LeagueView, SlotView } from "@perpathon/client";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";
import {
  buildCreateParams,
  CREATE_RACE_LAMPORTS,
  MAX_START_MINUTES,
  MIN_START_MINUTES,
  parseStartMinutes,
  PRESETS,
  randomLeagueId,
  RACE_DEFAULTS,
} from "@/lib/createRace";
import {
  formatCountdown,
  formatInterval,
  pickNextRace,
  pickSpotlight,
  raceBib,
  raceKind,
  raceName,
  raceStatus,
  sortRaces,
  topStackChips,
} from "@/lib/races";

const NOW = 1_800_000_000;

function view(over: Partial<LeagueView> = {}): LeagueView {
  return {
    creator: Keypair.generate().publicKey,
    mint: Keypair.generate().publicKey,
    leagueId: 1n,
    buyIn: 10_000_000n,
    pot: 0n,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    lastPriceTsUs: 0n,
    startTs: NOW + 600,
    checkpointInterval: 600,
    stageStartTs: NOW,
    cutBps: 2500,
    maxLeverage: 20,
    maintBps: 250,
    creatorFeeBps: 500,
    numCheckpoints: 4,
    checkpointsDone: 0,
    playerCount: 0,
    status: "REGISTRATION",
    creatorFeeClaimed: false,
    players: [],
    ...over,
  };
}
const entry = (over: Partial<LeagueView> = {}): { address: PublicKey; league: LeagueView } => ({
  address: Keypair.generate().publicKey,
  league: view(over),
});

describe("formatCountdown", () => {
  it.each([
    [0, "00:00"],
    [-5, "00:00"],
    [59, "00:59"],
    [492, "08:12"],
    [3599, "59:59"],
    [3600, "1:00:00"],
    [20 * 3600 + 5 * 60 + 33, "20:05:33"],
    [86_400, "1d 00:00:00"],
    [2 * 86_400 + 4 * 3600 + 5 * 60 + 6, "2d 04:05:06"],
  ])("%i s is %s", (secs, text) => expect(formatCountdown(secs)).toBe(text));
});

describe("formatInterval", () => {
  it.each([
    [60, "minute"],
    [600, "10 minutes"],
    [5400, "90 minutes"],
    [3600, "hour"],
    [7200, "2 hours"],
    [86_400, "day"],
    [172_800, "2 days"],
  ])("%i s is %s", (secs, text) => expect(formatInterval(secs)).toBe(text));
});

describe("race names", () => {
  it("is Sprint for short intervals and Marathon for long ones", () => {
    expect(raceKind(view({ checkpointInterval: 600 }))).toBe("Sprint");
    expect(raceKind(view({ checkpointInterval: 3600 }))).toBe("Sprint");
    expect(raceKind(view({ checkpointInterval: 3601 }))).toBe("Marathon");
    expect(raceKind(view({ checkpointInterval: 86_400 }))).toBe("Marathon");
  });

  it("numbers a race from its league id, four digits, stable", () => {
    expect(raceBib(view({ leagueId: 13n }))).toBe("0013");
    expect(raceBib(view({ leagueId: 18_446_744_073_709_551_615n }))).toBe("1615");
    expect(raceName(view({ leagueId: 13n }))).toBe("Sprint 0013");
    expect(raceName(view({ leagueId: 2n, checkpointInterval: 86_400 }))).toBe("Marathon 0002");
  });
});

describe("raceStatus", () => {
  it("counts down to the start while registration is open", () => {
    const s = raceStatus(view({ startTs: NOW + 492 }), NOW);
    expect(s).toMatchObject({ stage: "starting", joinable: true, secsToStart: 492, label: "Starts in 08:12" });
  });

  it("is starting now, and not joinable, once the start time has passed but the league has not started", () => {
    expect(raceStatus(view({ startTs: NOW }), NOW)).toMatchObject({ stage: "starting", joinable: false, label: "Starting now" });
    expect(raceStatus(view({ startTs: NOW - 30 }), NOW)).toMatchObject({ joinable: false, secsToStart: 0 });
  });

  it("is not joinable when the league is full", () => {
    expect(raceStatus(view({ playerCount: 48 }), NOW).joinable).toBe(false);
    expect(raceStatus(view({ playerCount: 47 }), NOW).joinable).toBe(true);
  });

  it("names the checkpoint a live race is heading for, capped at the last", () => {
    expect(raceStatus(view({ status: "LIVE", checkpointsDone: 0 }), NOW).label).toBe("Live, checkpoint 1 of 4");
    expect(raceStatus(view({ status: "LIVE", checkpointsDone: 2 }), NOW).label).toBe("Live, checkpoint 3 of 4");
    expect(raceStatus(view({ status: "LIVE", checkpointsDone: 4 }), NOW).label).toBe("Live, checkpoint 4 of 4");
    expect(raceStatus(view({ status: "LIVE" }), NOW)).toMatchObject({ stage: "live", joinable: false });
  });

  it("knows finished and cancelled", () => {
    expect(raceStatus(view({ status: "FINISHED" }), NOW)).toMatchObject({ stage: "finished", label: "Finished", joinable: false });
    expect(raceStatus(view({ status: "CANCELLED" }), NOW)).toMatchObject({ stage: "cancelled", label: "Cancelled", joinable: false });
  });
});

describe("sortRaces and pickNextRace", () => {
  const live1 = entry({ status: "LIVE", startTs: NOW - 100 });
  const live2 = entry({ status: "LIVE", startTs: NOW - 500 });
  const soon = entry({ startTs: NOW + 60 });
  const later = entry({ startTs: NOW + 3600 });
  const done1 = entry({ status: "FINISHED", startTs: NOW - 9000 });
  const done2 = entry({ status: "FINISHED", startTs: NOW - 90_000 });
  const cancelled = entry({ status: "CANCELLED", startTs: NOW - 10 });

  it("puts live first (latest start first), then starting by soonest, then finished by latest, then cancelled", () => {
    const sorted = sortRaces([cancelled, done2, later, live2, done1, soon, live1], NOW);
    expect(sorted).toEqual([live1, live2, soon, later, done1, done2, cancelled]);
  });

  it("does not change its input", () => {
    const input = [later, soon];
    sortRaces(input, NOW);
    expect(input).toEqual([later, soon]);
  });

  it("picks the open race that starts first", () => {
    expect(pickNextRace([later, live1, soon, done1], NOW)).toBe(soon);
  });

  it("skips races that are closed or full, and returns null when none is open", () => {
    const closed = entry({ startTs: NOW - 5 });
    const full = entry({ startTs: NOW + 10, playerCount: 48 });
    expect(pickNextRace([closed, full, later], NOW)).toBe(later);
    expect(pickNextRace([closed, full, live1, done1], NOW)).toBeNull();
    expect(pickNextRace([], NOW)).toBeNull();
  });
});

describe("parseStartMinutes", () => {
  it("uses the documented bounds", () => {
    expect(MIN_START_MINUTES).toBe(2);
    expect(MAX_START_MINUTES).toBe(10_080);
  });

  it.each([
    ["2", 2],
    ["10", 10],
    [" 45 ", 45],
    ["10080", 10_080],
    ["007", 7],
  ])("accepts %j", (raw, minutes) => expect(parseStartMinutes(raw)).toEqual({ ok: true, minutes }));

  it.each(["", "  ", "1", "0", "10081", "-1", "1.5", "1e2", "+5", "0x10", "ten", "5 min", "٥"])("rejects %j", (raw) => {
    const r = parseStartMinutes(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(10);
  });
});

describe("randomLeagueId", () => {
  it("is a u64 built from crypto.getRandomValues", () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    const id = randomLeagueId();
    expect(spy).toHaveBeenCalled();
    expect(typeof id).toBe("bigint");
    expect(id >= 0n && id <= 0xffff_ffff_ffff_ffffn).toBe(true);
    spy.mockRestore();
  });

  it("uses all 64 bits of what it is given", () => {
    const fill = (array: ArrayBufferView) => {
      const u32 = array as Uint32Array;
      u32[0] = 0xdeadbeef;
      u32[1] = 0x01020304;
      return array;
    };
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(fill as never);
    expect(randomLeagueId()).toBe(0x01020304_deadbeefn);
    spy.mockRestore();
  });

  it("differs between calls", () => {
    expect(new Set(Array.from({ length: 20 }, randomLeagueId)).size).toBe(20);
  });
});

describe("buildCreateParams", () => {
  it("builds the Sprint and Marathon races of the plan, with maintenance 250 bps (R35)", () => {
    const sprint = buildCreateParams({ preset: "sprint", startMinutes: 10, nowSecs: NOW, leagueId: 7n });
    expect(sprint).toEqual({
      leagueId: 7n,
      buyIn: 10_000_000n,
      startTs: NOW + 600,
      checkpointInterval: 600,
      numCheckpoints: 4,
      cutBps: 2500,
      maxLeverage: 20,
      maintBps: 250,
      creatorFeeBps: 500,
      marketBudgetLamports: 320_000_000n,
    });
    const marathon = buildCreateParams({ preset: "marathon", startMinutes: 120, nowSecs: NOW, leagueId: 8n });
    expect(marathon.checkpointInterval).toBe(86_400);
    expect(marathon.numCheckpoints).toBe(4);
    expect(marathon.startTs).toBe(NOW + 7200);
    expect(PRESETS.sprint.checkpointIntervalSecs).toBe(600);
    expect(PRESETS.marathon.checkpointIntervalSecs).toBe(86_400);
  });

  // The program's own rules, from programs/perpathon/src/instructions/create_league.rs and constants.rs.
  it("never builds parameters the program rejects, at the edges of what the dialog allows", () => {
    const rent = 890_880n;
    for (const preset of ["sprint", "marathon"] as const) {
      for (const startMinutes of [MIN_START_MINUTES, 10, MAX_START_MINUTES]) {
        const p = buildCreateParams({ preset, startMinutes, nowSecs: NOW, leagueId: 1n });
        expect(p.startTs).toBeGreaterThan(NOW);
        expect(p.startTs).toBeLessThanOrEqual(NOW + 30 * 86_400);
        expect(p.checkpointInterval).toBeGreaterThanOrEqual(60);
        expect(p.checkpointInterval).toBeLessThanOrEqual(7 * 86_400);
        expect(p.numCheckpoints).toBeGreaterThanOrEqual(1);
        expect(p.numCheckpoints).toBeLessThanOrEqual(10);
        expect(p.cutBps).toBeGreaterThanOrEqual(1);
        expect(p.cutBps).toBeLessThanOrEqual(5000);
        expect(p.maxLeverage).toBeGreaterThanOrEqual(1);
        expect(p.maxLeverage).toBeLessThanOrEqual(50);
        expect(p.maintBps * p.maxLeverage).toBeLessThanOrEqual(10_000);
        expect(p.creatorFeeBps).toBeLessThanOrEqual(2000);
        expect(p.buyIn).toBeGreaterThan(0n);
        expect(BigInt(p.marketBudgetLamports)).toBeGreaterThanOrEqual(rent);
        // a spectator market needs pm-AMM's end to be more than 300 s out when it is created, from the start of registration
        expect(p.numCheckpoints * p.checkpointInterval).toBeGreaterThan(300);
      }
    }
    expect(RACE_DEFAULTS.maintBps).toBe(250);
  });

  it("asks for about 0.38 SOL: the market budget plus the league and vault rent", () => {
    expect(CREATE_RACE_LAMPORTS).toBe(375_000_000);
    expect(CREATE_RACE_LAMPORTS).toBeGreaterThan(Number(RACE_DEFAULTS.marketBudgetLamports) + 51_893_760 + 2_039_280);
  });
});

describe("pickSpotlight", () => {
  const finishedWith = (over: Partial<LeagueView> = {}) => entry({ status: "FINISHED", startTs: NOW - 9000, ...over });

  it("prefers a live race, the one that started last", () => {
    const olderLive = entry({ status: "LIVE", startTs: NOW - 3000 });
    const newerLive = entry({ status: "LIVE", startTs: NOW - 1000 });
    const done = finishedWith({ pot: 900_000_000n });
    expect(pickSpotlight([done, olderLive, newerLive], NOW)).toEqual({ kind: "live", entry: newerLive });
  });

  it("falls back to the finished race with the biggest pot, the later one on a tie", () => {
    const small = finishedWith({ pot: 30_000_000n, startTs: NOW - 100 });
    const big = finishedWith({ pot: 100_000_000n, startTs: NOW - 5000 });
    const bigLater = finishedWith({ pot: 100_000_000n, startTs: NOW - 4000 });
    expect(pickSpotlight([small, big], NOW)).toEqual({ kind: "finished", entry: big });
    expect(pickSpotlight([small, big, bigLater], NOW)).toEqual({ kind: "finished", entry: bigLater });
  });

  it("has nothing to show for no races, or only cancelled and starting ones", () => {
    expect(pickSpotlight([], NOW)).toBeNull();
    expect(pickSpotlight([entry({ status: "CANCELLED" }), entry({ startTs: NOW - 5 })], NOW)).toBeNull();
  });
});

describe("topStackChips", () => {
  const slot = (index: number, status: SlotView["status"], finalEquity: bigint): SlotView => ({
    index,
    owner: Keypair.generate().publicKey,
    spectatorMarket: null,
    cash: 0n,
    finalEquity,
    stageNotional: 0n,
    positions: { SOL: { size: 0n, entry: 0n }, BTC: { size: 0n, entry: 0n }, ETH: { size: 0n, entry: 0n } },
    status,
    outAtCheckpoint: 0,
    claimed: false,
    joinIndex: index,
  });

  it("is the best survivor's final stack in whole chips", () => {
    const players = [slot(0, "SURVIVOR", 12_480_000_000n), slot(1, "SURVIVOR", 14_210_500_000n), slot(2, "CUT", 99_000_000_000n)];
    expect(topStackChips(view({ players }))).toBe(14_210);
  });

  it("is null when nobody survived", () => {
    expect(topStackChips(view({ players: [slot(0, "CUT", 5_000_000_000n)] }))).toBeNull();
    expect(topStackChips(view())).toBeNull();
  });
});
