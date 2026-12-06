// One pass of the keeper with stand-ins for the chain, the clock, the price and the wallet: what it reads, what it
// sends, that a dry run sends nothing and that logs hide the secrets. No network, no key, no transaction.
//
//   npm run test:scripts
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { leaguePda, PROGRAM_ID, type LeagueView, type SlotView } from "@perpathon/client";
import { Keypair, PublicKey } from "@solana/web3.js";
import { failureDetail, newState, runPass, type Deps, type Tracked } from "../keeper.ts";
import { actionKey, MARKET_DEPOSIT, type Action, type LeagueFacts, type Marks } from "../lib/keeper-steps.ts";

const E6 = 1_000_000n;
const keeper = Keypair.generate().publicKey;
const START_TS = 10_000;
const MARKS: Marks = { SOL: 100n * E6, BTC: 60_000n * E6, ETH: 3_000n * E6 };
const flat = { size: 0n, entry: 0n };

const slot = (index: number, over: Partial<SlotView> = {}): SlotView => ({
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
});

const league = (id: bigint, over: Partial<LeagueView> = {}, players = 2): LeagueView => ({
  creator: keeper,
  mint: new PublicKey("11111111111111111111111111111111"),
  leagueId: id,
  buyIn: 10n * E6,
  pot: 100n * E6,
  totalFinalEquity: 0n,
  tradeCount: 0n,
  volumeNotional: 0n,
  lastPriceTsUs: 0n,
  startTs: START_TS,
  checkpointInterval: 600,
  stageStartTs: 0,
  cutBps: 2_500,
  maxLeverage: 20,
  maintBps: 500,
  creatorFeeBps: 500,
  numCheckpoints: 3,
  checkpointsDone: 0,
  playerCount: players,
  status: "REGISTRATION",
  creatorFeeClaimed: false,
  players: Array.from({ length: players }, (_, i) => slot(i)),
  ...over,
});

const tracked = (l: LeagueView): Tracked => ({ address: leaguePda(l.creator, l.leagueId), league: l });
const FACTS: LeagueFacts = {
  markets: {},
  authorityAta: true,
  daoAta: true,
  authorityLamports: 300_000_000n,
  authorityFees: 0n,
  keeperUsdc: 1_000n * E6,
  keeperLamports: 1_000_000_000n,
};

/** Stand-ins for the outside world; `performed` records what would have been sent. */
function world(leagues: Tracked[], over: Partial<Deps> = {}, facts: LeagueFacts = FACTS) {
  const logs: string[] = [];
  const performed: Action[] = [];
  let marksCalls = 0;
  let factsCalls = 0;
  let nowMs = 1_000_000;
  const deps: Deps = {
    keeper,
    chainNow: async () => START_TS - 3_000,
    leagues: async () => leagues,
    facts: async () => {
      factsCalls++;
      return facts;
    },
    marks: async () => {
      marksCalls++;
      return MARKS;
    },
    perform: async (action) => {
      performed.push(action);
      return `sig${performed.length}`;
    },
    log: (message) => logs.push(message),
    clockMs: () => nowMs,
    ...over,
  };
  return {
    deps,
    logs,
    performed,
    text: () => logs.join("\n"),
    marksCalls: () => marksCalls,
    factsCalls: () => factsCalls,
    advance: (ms: number) => void (nowMs += ms),
  };
}

afterEach(() => {
  delete process.env.HELIUS_RPC_URL;
  delete process.env.PYTH_API_KEY;
});

describe("a dry run", () => {
  it("prints what it would do and sends nothing", async () => {
    const w = world([tracked(league(1n))]);
    const result = await runPass(w.deps, { send: false }, newState());
    assert.equal(w.performed.length, 0);
    assert.equal(result.sent, 0);
    assert.equal(result.ok, true);
    assert.match(w.text(), /plan: create_market/);
    assert.match(w.text(), /dry run: would send create_market first/);
    assert.match(w.text(), /REGISTRATION/);
  });

  it("does not call perform even when every step is due", async () => {
    const live = league(2n, { status: "LIVE", stageStartTs: START_TS - 700 }); // checkpoint due
    const w = world([tracked(live)], { chainNow: async () => START_TS });
    await runPass(w.deps, { send: false }, newState());
    assert.equal(w.performed.length, 0);
    assert.match(w.text(), /plan: run_checkpoint/);
  });
});

describe("sending", () => {
  it("sends the first planned action of each league, once, and re-reads before the next", async () => {
    const a = tracked(league(1n));
    const b = tracked(league(2n, {}, 3));
    const w = world([a, b]);
    const result = await runPass(w.deps, { send: true }, newState());
    assert.deepEqual(w.performed.map((x) => [x.kind, x.league.toBase58()]), [
      ["create_market", a.address.toBase58()],
      ["create_market", b.address.toBase58()],
    ]);
    assert.equal(result.sent, 2);
    assert.match(w.text(), /sent create_market .* slot 0.*: sig1/);
  });

  it("fetches prices only when a live league has a position to check", async () => {
    const idle = world([tracked(league(1n))]);
    await runPass(idle.deps, { send: false }, newState());
    assert.equal(idle.marksCalls(), 0);

    const runner = slot(0, { positions: { SOL: { size: 1_900n * E6, entry: 100n * E6 }, BTC: flat, ETH: flat } });
    const live = league(3n, { status: "LIVE", stageStartTs: START_TS, players: [runner, slot(1)] });
    const busy = world([tracked(live)], { chainNow: async () => START_TS + 10 });
    await runPass(busy.deps, { send: false }, newState());
    assert.equal(busy.marksCalls(), 1);
  });

  it("liquidates with the marks it fetched", async () => {
    const runner = slot(0, { positions: { SOL: { size: 1_900n * E6, entry: 100n * E6 }, BTC: flat, ETH: flat } });
    const live = league(3n, { status: "LIVE", stageStartTs: START_TS, players: [runner, slot(1)] });
    const w = world([tracked(live)], { chainNow: async () => START_TS + 10, marks: async () => ({ ...MARKS, SOL: 99n * E6 }) });
    await runPass(w.deps, { send: true }, newState());
    assert.deepEqual(w.performed.map((x) => x.kind), ["liquidate"]);
    assert.equal((w.performed[0] as { slot: number }).slot, 0);
  });

  it("goes on without prices when the fetch fails, and says so", async () => {
    const runner = slot(0, { positions: { SOL: { size: 1_900n * E6, entry: 100n * E6 }, BTC: flat, ETH: flat } });
    const live = league(3n, { status: "LIVE", stageStartTs: START_TS, players: [runner, slot(1)] });
    const w = world([tracked(live)], {
      chainNow: async () => START_TS + 10,
      marks: async () => {
        throw new Error("pyth down");
      },
    });
    const result = await runPass(w.deps, { send: true }, newState());
    assert.equal(result.ok, true);
    assert.equal(w.performed.length, 0);
    assert.match(w.text(), /no prices this pass \(pyth down\)/);
  });
});

describe("failures", () => {
  it("does not stop the other leagues, and does not send the failed action again right away", async () => {
    const a = tracked(league(1n));
    const b = tracked(league(2n));
    let fail = true;
    const w = world([a, b], {
      perform: async (action) => {
        if (fail && action.league.equals(a.address) && action.kind === "create_market" && action.slot === 0) throw new Error("transaction simulation failed");
        w.performed.push(action);
        return "sig";
      },
    });
    const state = newState();
    const first = await runPass(w.deps, { send: true }, state);
    assert.equal(first.sent, 1, "league b went ahead");
    assert.deepEqual(w.performed.map((x) => x.league.toBase58()), [b.address.toBase58()]);
    assert.match(w.text(), /FAILED create_market .*simulation failed/);

    // 3 s later league a's first action is still cooling down, so its next one goes out instead
    w.advance(3_000);
    const second = await runPass(w.deps, { send: true }, state);
    const sentForA = w.performed.filter((x) => x.league.equals(a.address));
    assert.equal(second.sent, 2);
    assert.equal(sentForA.length, 1);
    assert.notEqual(actionKey(sentForA[0]!), actionKey({ kind: "create_market", league: a.address, slot: 0, initialPriceBps: 0 }));
    assert.match(w.text(), /waiting \(failed lately\): create_market/);

    // after the wait it is tried again
    fail = false;
    w.advance(120_000);
    await runPass(w.deps, { send: true }, state);
    assert.ok(w.performed.some((x) => x.kind === "create_market" && x.slot === 0 && x.league.equals(a.address)));
  });

  it("calls a race it lost skipped, not failed", async () => {
    const live = league(2n, { status: "LIVE", stageStartTs: START_TS - 700 });
    const log = `Program ${PROGRAM_ID.toBase58()} failed: custom program error: 0x1777`; // CheckpointNotDue
    const w = world([tracked(live)], {
      chainNow: async () => START_TS,
      perform: async () => {
        throw Object.assign(new Error("Transaction simulation failed"), { logs: [log] });
      },
    });
    await runPass(w.deps, { send: true }, newState());
    assert.match(w.text(), /skipped run_checkpoint/);
    assert.doesNotMatch(w.text(), /FAILED/);
  });

  it("reports a league it cannot read, goes on with the rest, and says the pass was not ok", async () => {
    const a = tracked(league(1n));
    const b = tracked(league(2n));
    const w = world([a, b], {
      facts: async (t) => {
        if (t.address.equals(a.address)) throw new Error("rpc down");
        return FACTS;
      },
    });
    const result = await runPass(w.deps, { send: true }, newState());
    assert.equal(result.ok, false);
    assert.equal(result.sent, 1);
    assert.match(w.text(), /cannot read it right now \(rpc down\)/);
  });

  it("fails the pass when the leagues or the clock cannot be read (the loop backs off)", async () => {
    const w = world([], {
      chainNow: async () => {
        throw new Error("rpc down");
      },
    });
    await assert.rejects(runPass(w.deps, { send: true }, newState()), /rpc down/);
  });

  it("puts the reason from the program log in the FAILED line, not only the first line of the error", async () => {
    const logs = [
      "Program log: Instruction: CreateMarket",
      "Program 11111111111111111111111111111111 invoke [2]",
      "Transfer: insufficient lamports 12000, need 2039280",
      "Program 11111111111111111111111111111111 failed: custom program error: 0x1",
    ];
    const w = world([tracked(league(1n))], {
      perform: async () => {
        throw Object.assign(new Error("Simulation failed.\nMessage: Transaction simulation failed.\nLogs: [...]"), { logs });
      },
    });
    await runPass(w.deps, { send: true }, newState());
    assert.match(w.text(), /FAILED create_market .*: Simulation failed\. \| .*insufficient lamports 12000/);
    assert.doesNotMatch(w.text(), /Instruction: CreateMarket/, "lines that name no error stay out");
  });

  it("keeps the failure detail short, and masks the secrets in it", () => {
    process.env.PYTH_API_KEY = "test-pro-key-0123456789";
    const long = Array.from({ length: 40 }, (_, i) => `Program failed: error number ${i} ${"x".repeat(60)}`);
    const detail = failureDetail(Object.assign(new Error("boom test-pro-key-0123456789"), { logs: long }));
    assert.ok(detail.length <= 500, String(detail.length));
    assert.ok(!detail.includes("test-pro-key-0123456789"), detail);
    assert.match(detail, /^boom /);
  });

  it("never prints the RPC URL, the Pyth key or a signing secret", async () => {
    process.env.HELIUS_RPC_URL = "https://devnet.example.invalid/?api-key=rpc-secret-key-9876543210";
    process.env.PYTH_API_KEY = "test-pro-key-0123456789";
    const w = world([tracked(league(1n))], {
      perform: async () => {
        throw new Error(`failed to fetch ${process.env.HELIUS_RPC_URL}: bearer ${process.env.PYTH_API_KEY}`);
      },
    });
    await runPass(w.deps, { send: true }, newState());
    const text = w.text();
    assert.match(text, /FAILED/);
    assert.ok(!text.includes("rpc-secret-key-9876543210"), text);
    assert.ok(!text.includes("test-pro-key-0123456789"), text);
    assert.ok(!text.includes("devnet.example.invalid"), text);
  });
});

describe("what a pass remembers", () => {
  it("does not read a league again once it has nothing left to do", async () => {
    const over = league(5n, { status: "CANCELLED", players: [slot(0)], playerCount: 1 });
    const w = world([tracked(over)], { chainNow: async () => START_TS + 99_999 }, { ...FACTS, authorityLamports: 0n });
    const state = newState();
    const first = await runPass(w.deps, { send: true }, state);
    assert.equal(first.done, 1);
    assert.equal(w.factsCalls(), 1);
    const second = await runPass(w.deps, { send: true }, state);
    assert.equal(second.leagues, 0);
    assert.equal(w.factsCalls(), 1);
  });

  it("prints an unchanged plan once, unless it is a one-off pass", async () => {
    const w = world([tracked(league(1n))]);
    const state = newState();
    await runPass(w.deps, { send: false }, state);
    const lines = w.logs.length;
    await runPass(w.deps, { send: false }, state);
    assert.equal(w.logs.length, lines + 1, "only the dry-run reminder is repeated"); // the plan itself is not
    const again = world([tracked(league(1n))]);
    await runPass(again.deps, { send: false, once: true }, newState());
    assert.match(again.text(), /plan: create_market/);
  });

  it("prices the market deposit at 50 mUSDC in the plan it prints", async () => {
    const withMarket = league(1n, {}, 2);
    withMarket.players[0]!.spectatorMarket = Keypair.generate().publicKey;
    const w = world([tracked(withMarket)], {
      facts: async () => ({ ...FACTS, markets: { 0: { marketId: 9n, endTs: START_TS + 1_800, resolved: false, seeded: false } } }),
    });
    await runPass(w.deps, { send: true }, newState());
    const seed = w.performed[0]!;
    assert.ok(seed.kind === "seed_market");
    assert.equal(seed.amount, MARKET_DEPOSIT);
  });
});
