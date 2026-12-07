import { BN, type BorshAccountsCoder } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import pmAmmIdl from "../src/idl/pm_amm.json" with { type: "json" };
import perpathonIdl from "../src/idl/perpathon.json" with { type: "json" };
import {
  ataOf,
  decodeLeague,
  fetchAllLeagues,
  fetchLeague,
  formatSol,
  formatUsdc,
  getProgram,
  leaguePda,
  LEAGUE_STATUS,
  marketAuthorityPda,
  MARKETS,
  MINT,
  onOfficialMint,
  PM_AMM_PROGRAM_ID,
  pmAmmMarketAccounts,
  PRO_ACCOUNTS,
  PROGRAM_ID,
  SLOT_STATUS,
  TOKEN_METADATA_PROGRAM_ID,
  usdcBalance,
  type LeagueView,
} from "../src/index.ts";
import { repoFile } from "./helpers.ts";

describe("IDs and addresses", () => {
  const config = JSON.parse(repoFile("config", "devnet.json")) as {
    perpathonProgramId: string;
    pmAmmProgramId: string;
    mint: string;
    pythPro: { programId: string; storage: string; treasury: string; feeds: Record<string, number> };
  };

  it("match config/devnet.json and the IDLs (the scripts read the config, the web reads these)", () => {
    expect(PROGRAM_ID.toBase58()).toBe(config.perpathonProgramId);
    expect(PM_AMM_PROGRAM_ID.toBase58()).toBe(config.pmAmmProgramId);
    expect(MINT.toBase58()).toBe(config.mint);
    expect(PRO_ACCOUNTS.program.toBase58()).toBe(config.pythPro.programId);
    expect(PRO_ACCOUNTS.storage.toBase58()).toBe(config.pythPro.storage);
    expect(PRO_ACCOUNTS.treasury.toBase58()).toBe(config.pythPro.treasury);
    expect(PRO_ACCOUNTS.feeds).toEqual(config.pythPro.feeds);
    expect(perpathonIdl.address).toBe(config.perpathonProgramId);
    expect(pmAmmIdl.address).toBe(config.pmAmmProgramId);
  });

  it("are the Pro accounts the program pins in its IDL", () => {
    const trade = perpathonIdl.instructions.find((i) => i.name === "trade")!;
    const pinned = Object.fromEntries(trade.accounts.map((a) => [a.name, (a as { address?: string }).address]));
    expect(pinned.pyth_pro_program).toBe(PRO_ACCOUNTS.program.toBase58());
    expect(pinned.pyth_pro_storage).toBe(PRO_ACCOUNTS.storage.toBase58());
    expect(pinned.pyth_pro_treasury).toBe(PRO_ACCOUNTS.treasury.toBase58());
  });
});

describe("PDAs", () => {
  const creator = Keypair.generate().publicKey;

  it("leaguePda is [league, creator, league_id u64 LE]", () => {
    const id = 0x0102030405060708n;
    const expected = PublicKey.findProgramAddressSync(
      [Buffer.from("league"), creator.toBuffer(), Buffer.from([8, 7, 6, 5, 4, 3, 2, 1])],
      PROGRAM_ID,
    )[0];
    expect(leaguePda(creator, id).toBase58()).toBe(expected.toBase58());
    // BN, number and decimal string name the same league
    expect(leaguePda(creator, new BN(id.toString())).toBase58()).toBe(expected.toBase58());
    expect(leaguePda(creator, id.toString()).toBase58()).toBe(expected.toBase58());
    expect(leaguePda(creator, 5).toBase58()).toBe(leaguePda(creator, 5n).toBase58());
  });

  it("marketAuthorityPda is [mkt_auth, league]", () => {
    const league = leaguePda(creator, 1n);
    expect(marketAuthorityPda(league).toBase58()).toBe(
      PublicKey.findProgramAddressSync([Buffer.from("mkt_auth"), league.toBuffer()], PROGRAM_ID)[0].toBase58(),
    );
  });

  it("pmAmmMarketAccounts derives the market, its mints, vault and Metaplex metadata from the id", () => {
    const pm = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PM_AMM_PROGRAM_ID)[0];
    const meta = (mint: PublicKey) =>
      PublicKey.findProgramAddressSync([Buffer.from("metadata"), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mint.toBuffer()], TOKEN_METADATA_PROGRAM_ID)[0];
    const id = 987_654_321n;
    const market = pm(Buffer.from("market"), new BN(id.toString()).toArrayLike(Buffer, "le", 8));
    const yes = pm(Buffer.from("yes_mint"), market.toBuffer());
    const no = pm(Buffer.from("no_mint"), market.toBuffer());
    const accounts = pmAmmMarketAccounts(id);
    expect(accounts.market.toBase58()).toBe(market.toBase58());
    expect(accounts.yesMint.toBase58()).toBe(yes.toBase58());
    expect(accounts.noMint.toBase58()).toBe(no.toBase58());
    expect(accounts.vault.toBase58()).toBe(pm(Buffer.from("vault"), market.toBuffer()).toBase58());
    expect(accounts.yesMetadata.toBase58()).toBe(meta(yes).toBase58());
    expect(accounts.noMetadata.toBase58()).toBe(meta(no).toBase58());
  });

  it("ataOf is the associated token account, mUSDC by default, owner may be a PDA", () => {
    const pda = marketAuthorityPda(leaguePda(creator, 1n));
    expect(ataOf(pda).toBase58()).toBe(getAssociatedTokenAddressSync(MINT, pda, true).toBase58());
    const other = Keypair.generate().publicKey;
    expect(ataOf(creator, other).toBase58()).toBe(getAssociatedTokenAddressSync(other, creator, true).toBase58());
  });
});

// ---------------------------------------------------------------------------
// League accounts

/** A raw `League` account (what Anchor decodes), encoded with the committed IDL's coder. */
function encodeLeague(overrides: Record<string, unknown> = {}) {
  const program = getProgram(new Connection("http://127.0.0.1:9"));
  const empty = { owner: PublicKey.default, spectatorMarket: PublicKey.default, cash: new BN(0), positions: Array.from({ length: 3 }, () => ({ size: new BN(0), entry: new BN(0) })), finalEquity: new BN(0), stageNotional: new BN(0), status: 0, outAtCheckpoint: 0, claimed: 0, joinIndex: 0, pad: [0, 0, 0, 0] };
  const owners = [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
  const market = Keypair.generate().publicKey;
  const slots = [
    {
      ...empty,
      owner: owners[0]!,
      spectatorMarket: market,
      cash: new BN(9_500_000_000),
      positions: [{ size: new BN(1_500_000), entry: new BN(67_000_000) }, { size: new BN(-2_000), entry: new BN(51_000_000_000) }, { size: new BN(0), entry: new BN(0) }],
      finalEquity: new BN(0),
      stageNotional: new BN(10_500_000_000),
      status: 1,
      joinIndex: 0,
    },
    { ...empty, owner: owners[1]!, cash: new BN(7_000_000_000), status: 3, outAtCheckpoint: 1, joinIndex: 1 },
    { ...empty, owner: owners[2]!, cash: new BN(0), finalEquity: new BN(12_000_000_000), status: 4, claimed: 1, joinIndex: 2 },
  ];
  const players = Array.from({ length: 48 }, (_, i) => slots[i] ?? empty);
  const raw = {
    creator: Keypair.generate().publicKey,
    mint: MINT,
    leagueId: new BN("18446744073709551615"), // u64::MAX: a random league id may not fit a double
    buyIn: new BN(10_000_000),
    startTs: new BN(1_796_364_000),
    checkpointInterval: new BN(600),
    stageStartTs: new BN(1_796_364_600),
    pot: new BN(30_000_000),
    totalFinalEquity: new BN(12_000_000_000),
    tradeCount: new BN(4),
    volumeNotional: new BN(21_000_000_000),
    cutBps: 2_500,
    maxLeverage: 20,
    maintBps: 250,
    creatorFeeBps: 500,
    numCheckpoints: 4,
    checkpointsDone: 2,
    status: 1,
    playerCount: 3,
    bump: 254,
    authBump: 253,
    creatorFeeClaimed: 0,
    pad: [0],
    lastPriceTsUs: new BN("1796364519600000"),
    reserved: Array.from({ length: 248 }, () => 0),
    players,
    ...overrides,
  };
  // Anchor's own `encode` writes into a 1000-byte buffer, too small for 48 slots: use the layout with a big one.
  const layouts = (program.coder.accounts as unknown as { accountLayouts: Map<string, { layout: { encode(value: unknown, buffer: Buffer): number } }> }).accountLayouts;
  const body = Buffer.alloc(20_000);
  const length = layouts.get("league")!.layout.encode(raw, body);
  const data = Buffer.concat([(program.coder.accounts as unknown as BorshAccountsCoder).accountDiscriminator("league"), body.subarray(0, length)]);
  return { data, raw, owners, market };
}

describe("decodeLeague", () => {
  it("reads a League account into a camelCase view with names for the statuses", async () => {
    const { data, raw, owners, market } = encodeLeague();
    const view = decodeLeague(data);
    expect(view.creator.equals(raw.creator)).toBe(true);
    expect(view.mint.equals(MINT)).toBe(true);
    expect(view.leagueId).toBe(18_446_744_073_709_551_615n);
    expect(view.buyIn).toBe(10_000_000n);
    expect(view.startTs).toBe(1_796_364_000);
    expect(view.checkpointInterval).toBe(600);
    expect(view.stageStartTs).toBe(1_796_364_600);
    expect(view.pot).toBe(30_000_000n);
    expect(view.totalFinalEquity).toBe(12_000_000_000n);
    expect(view.tradeCount).toBe(4n);
    expect(view.volumeNotional).toBe(21_000_000_000n);
    expect(view).toMatchObject({ cutBps: 2_500, maxLeverage: 20, maintBps: 250, creatorFeeBps: 500, numCheckpoints: 4, checkpointsDone: 2, playerCount: 3 });
    expect(view.status).toBe("LIVE");
    expect(view.creatorFeeClaimed).toBe(false);
    expect(view.lastPriceTsUs).toBe(1_796_364_519_600_000n);

    // only the joined slots, in join order (the slot index is the array index)
    expect(view.players).toHaveLength(3);
    const [a, b, c] = view.players;
    expect(a).toMatchObject({ index: 0, status: "ALIVE", cash: 9_500_000_000n, stageNotional: 10_500_000_000n, claimed: false, joinIndex: 0 });
    expect(a!.owner.equals(owners[0]!)).toBe(true);
    expect(a!.spectatorMarket?.equals(market)).toBe(true);
    expect(a!.positions.SOL).toEqual({ size: 1_500_000n, entry: 67_000_000n });
    expect(a!.positions.BTC).toEqual({ size: -2_000n, entry: 51_000_000_000n });
    expect(Object.keys(a!.positions)).toEqual([...MARKETS]);
    expect(b).toMatchObject({ index: 1, status: "CUT", outAtCheckpoint: 1, spectatorMarket: null });
    expect(c).toMatchObject({ index: 2, status: "SURVIVOR", claimed: true, finalEquity: 12_000_000_000n });
  });

  it("names every league and slot status", () => {
    expect(LEAGUE_STATUS).toEqual(["REGISTRATION", "LIVE", "FINISHED", "CANCELLED"]);
    expect(SLOT_STATUS).toEqual(["EMPTY", "ALIVE", "LIQUIDATED", "CUT", "SURVIVOR"]);
    for (const [code, name] of LEAGUE_STATUS.entries()) expect(decodeLeague(encodeLeague({ status: code }).data).status).toBe(name);
  });

  it("is JSON-safe once bigints and keys are turned into strings (the view has no hidden class instances besides PublicKey)", () => {
    const view: LeagueView = decodeLeague(encodeLeague().data);
    expect(typeof view.leagueId).toBe("bigint");
    expect(view.players.every((p) => p.owner instanceof PublicKey)).toBe(true);
  });

  it("refuses data that is not a league", () => {
    expect(() => decodeLeague(Buffer.alloc(64))).toThrow();
  });
});

describe("fetchLeague and fetchAllLeagues", () => {
  const { data, raw } = encodeLeague();
  const address = Keypair.generate().publicKey;
  const program = (accounts: Map<string, Buffer>) => {
    const real = getProgram(new Connection("http://127.0.0.1:9"));
    return {
      ...real,
      coder: real.coder,
      provider: {
        connection: {
          getAccountInfo: async (key: PublicKey) => (accounts.has(key.toBase58()) ? { data: accounts.get(key.toBase58())! } : null),
          getProgramAccounts: async () => [...accounts].map(([k, d]) => ({ pubkey: new PublicKey(k), account: { data: d } })),
        },
      },
    } as unknown as ReturnType<typeof getProgram>;
  };

  it("fetchLeague gives the view, or null when the account does not exist", async () => {
    const p = program(new Map([[address.toBase58(), data]]));
    expect((await fetchLeague(p, address))!.leagueId).toBe(18_446_744_073_709_551_615n);
    expect(await fetchLeague(p, Keypair.generate().publicKey)).toBeNull();
  });

  it("fetchAllLeagues gives every league with its address", async () => {
    const second = Keypair.generate().publicKey;
    const p = program(new Map([[address.toBase58(), data], [second.toBase58(), encodeLeague({ status: 0, playerCount: 0 }).data]]));
    const all = await fetchAllLeagues(p);
    expect(all.map((l) => l.address.toBase58()).sort()).toEqual([address.toBase58(), second.toBase58()].sort());
    expect(all.find((l) => l.address.equals(second))!.league.status).toBe("REGISTRATION");
    void raw;
  });
});

describe("tokens and formatting", () => {
  it("formatUsdc and formatSol", () => {
    expect(formatUsdc(0n)).toBe("0");
    expect(formatUsdc(10_000_000n)).toBe("10");
    expect(formatUsdc(1_234_500n)).toBe("1.2345");
    expect(formatUsdc(-1_500_000n)).toBe("-1.5");
    expect(formatSol(320_000_000)).toBe("0.3200");
    expect(formatSol(1_500_000_000n)).toBe("1.5000");
  });

  it("usdcBalance reads the mUSDC account of the owner (0 when it does not exist)", async () => {
    const owner = Keypair.generate().publicKey;
    const data = Buffer.alloc(165);
    data.writeBigUInt64LE(12_345_678n, 64);
    const connection = {
      getAccountInfo: async (key: PublicKey) => (key.equals(ataOf(owner)) ? { data } : null),
    } as unknown as Connection;
    expect(await usdcBalance(connection, owner)).toBe(12_345_678n);
    expect(await usdcBalance(connection, Keypair.generate().publicKey)).toBe(0n);
  });

  it("onOfficialMint keeps only the leagues whose buy-in is the official mUSDC", () => {
    // create_league takes any mint, so anyone can make a league on a token of their own with any pot: it must not
    // show up beside the real races.
    const entry = (mint: PublicKey) => ({ address: Keypair.generate().publicKey, league: { mint } as LeagueView });
    const real = entry(MINT);
    const fake = entry(Keypair.generate().publicKey);
    const again = entry(MINT);
    expect(onOfficialMint([real, fake, again])).toEqual([real, again]);
    expect(onOfficialMint([fake])).toEqual([]);
    expect(onOfficialMint([])).toEqual([]);
  });
});
