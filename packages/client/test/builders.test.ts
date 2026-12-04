// The instruction builders are pure and synchronous. Two checks keep them honest:
//  1. the accounts come in the order of the committed IDL (names, signer and writable flags, pinned addresses);
//  2. each one equals, byte for byte and key for key, what the Anchor `Program` builds for the same call
//     (that is what the smoke test sent to devnet before this package existed).
import { BN } from "@anchor-lang/core";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, type TransactionInstruction } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  ataOf,
  claimCreatorFeeIx,
  claimIx,
  claimWinningsIx,
  createLeagueIx,
  createSpectatorMarketIx,
  depositLiquidityIx,
  ensureAtaIx,
  getPmAmmProgram,
  getProgram,
  joinIx,
  leaguePda,
  liquidateIxs,
  lpPositionPda,
  marketAuthorityPda,
  MINT,
  PM_AMM_PROGRAM_ID,
  PM_AMM_PROTOCOL_DAO,
  pmAmmMarketAccounts,
  PROGRAM_ID,
  resolveSpectatorMarketIx,
  runCheckpointIxs,
  startLeagueIx,
  sweepIx,
  swapIxs,
  TOKEN_METADATA_PROGRAM_ID,
  tradeIxs,
  messageBytes,
} from "../src/index.ts";
import idl from "../src/idl/perpathon.json" with { type: "json" };
import { fixtureUpdate } from "./helpers.ts";

const update = fixtureUpdate();
const message = messageBytes(update);
const key = () => Keypair.generate().publicKey;
const [creator, player, cranker, trader] = [key(), key(), key(), key()];
const league = leaguePda(creator, 123_456_789n);

const leagueParams = {
  leagueId: 123_456_789n,
  buyIn: 10_000_000n,
  startTs: 1_800_000_000,
  checkpointInterval: 600,
  numCheckpoints: 4,
  cutBps: 2_500,
  maxLeverage: 20,
  maintBps: 250,
  creatorFeeBps: 500,
  marketBudgetLamports: 320_000_000n,
};

// A throwaway Program: `.instruction()` with every account given makes no RPC call.
const connection = new Connection("http://127.0.0.1:9", "confirmed");
const program = getProgram(connection);
const pmAmm = getPmAmmProgram(connection);

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

function expectSameIx(actual: TransactionInstruction, expected: TransactionInstruction) {
  expect(actual.programId.toBase58()).toBe(expected.programId.toBase58());
  expect(actual.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual(
    expected.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]),
  );
  expect(actual.data.toString("hex")).toBe(expected.data.toString("hex"));
}

describe("account order of the committed IDL", () => {
  type IdlAccount = { name: string; writable?: boolean; signer?: boolean; address?: string };
  const idlIx = (name: string) => (idl.instructions as { name: string; accounts: IdlAccount[] }[]).find((i) => i.name === name)!;

  /** Checks `ix.keys` against the IDL: same names in the same order, flags and pinned addresses. */
  function expectIdlOrder(ix: TransactionInstruction, name: string, given: Record<string, PublicKey>) {
    const accounts = idlIx(name).accounts;
    expect(ix.keys).toHaveLength(accounts.length);
    accounts.forEach((account, i) => {
      const expected = account.address ?? given[camel(account.name)]?.toBase58();
      expect(expected, `${name}: no address for ${account.name}`).toBeDefined();
      expect([account.name, ix.keys[i]!.pubkey.toBase58()]).toEqual([account.name, expected]);
      expect([account.name, ix.keys[i]!.isSigner]).toEqual([account.name, !!account.signer]);
      expect([account.name, ix.keys[i]!.isWritable]).toEqual([account.name, !!account.writable]);
    });
    expect(ix.programId.equals(PROGRAM_ID)).toBe(true);
  }

  it("trade", () => {
    const [verify, ix] = tradeIxs(update, { player, league, market: "BTC", sizeDelta: -5_000_000n });
    expect(verify!.programId.toBase58()).toBe("Ed25519SigVerify111111111111111111111111111");
    expectIdlOrder(ix!, "trade", { player, league });
    // market_index 1 (BTC), size_delta -5e6 as i64 LE, then the message with its u32 length
    expect(ix!.data.subarray(8, 9).readUInt8(0)).toBe(1);
    expect(ix!.data.readBigInt64LE(9)).toBe(-5_000_000n);
    expect(ix!.data.subarray(ix!.data.length - message.length).equals(message)).toBe(true);
  });

  it("liquidate", () => {
    const [, ix] = liquidateIxs(update, { cranker, league, slot: 7 });
    expectIdlOrder(ix!, "liquidate", { cranker, league });
    expect(ix!.data.readUInt8(8)).toBe(7);
  });

  it("run_checkpoint", () => {
    const [, ix] = runCheckpointIxs(update, { cranker, league });
    expectIdlOrder(ix!, "run_checkpoint", { cranker, league });
  });

  it("puts the verify instruction right before the program instruction, naming the right index", () => {
    for (const preceding of [0, 1]) {
      const [verify, ix] = tradeIxs(update, { player, league, market: "SOL", sizeDelta: 1n, precedingIxs: preceding });
      expect(verify!.data.readUInt16LE(14)).toBe(preceding + 1); // message_instruction_index
      expect(verify!.data.readUInt16LE(10)).toBe(21 + 102); // message_data_offset: M = 21 for trade
      expect(ix!.data.length - message.length).toBe(21);
    }
    expect(runCheckpointIxs(update, { cranker, league })[0]!.data.readUInt16LE(10)).toBe(12 + 102);
    expect(liquidateIxs(update, { cranker, league, slot: 0 })[0]!.data.readUInt16LE(10)).toBe(13 + 102);
  });

  it("the other instructions", () => {
    const marketId = 42n;
    const m = pmAmmMarketAccounts(marketId);
    const authority = marketAuthorityPda(league);
    const vault = ataOf(league);
    expectIdlOrder(
      createLeagueIx({ creator, params: leagueParams }),
      "create_league",
      { creator, league, marketAuthority: authority, mint: MINT, vault },
    );
    expectIdlOrder(joinIx({ player, league }), "join_league", { player, league, mint: MINT, playerToken: ataOf(player), vault });
    expectIdlOrder(startLeagueIx({ league }), "start_league", { league });
    expectIdlOrder(claimIx({ player, league }), "claim", { player, league, mint: MINT, vault, playerToken: ataOf(player) });
    expectIdlOrder(claimCreatorFeeIx({ creator, league }), "claim_creator_fee", { creator, league, mint: MINT, vault, creatorToken: ataOf(creator) });
    expectIdlOrder(
      createSpectatorMarketIx({ creator, league, slot: 0, marketId, initialPriceBps: 3_200 }),
      "create_spectator_market",
      {
        creator,
        league,
        marketAuthority: authority,
        market: m.market,
        collateralMint: MINT,
        yesMint: m.yesMint,
        noMint: m.noMint,
        pmVault: m.vault,
        yesMetadata: m.yesMetadata,
        noMetadata: m.noMetadata,
      },
    );
    expectIdlOrder(resolveSpectatorMarketIx({ cranker, league, slot: 1, marketId }), "resolve_spectator_market", {
      cranker,
      league,
      marketAuthority: authority,
      market: m.market,
    });
    expectIdlOrder(sweepIx({ creator, league, hasSource: true }), "sweep_market_authority", {
      creator,
      league,
      marketAuthority: authority,
      mint: MINT,
      source: ataOf(authority),
      creatorToken: ataOf(creator),
    });
  });
});

describe("equal to what Anchor builds", () => {
  const authority = marketAuthorityPda(league);
  const vault = ataOf(league);
  const marketId = 987_654_321n;
  const m = pmAmmMarketAccounts(marketId);

  it("trade, liquidate and run_checkpoint", async () => {
    const [, trade] = tradeIxs(update, { player, league, market: "ETH", sizeDelta: 2_500_000n });
    expectSameIx(
      trade!,
      await program.methods.trade(2, new BN(2_500_000), message).accountsPartial({ player, league }).instruction(),
    );
    const [, liquidate] = liquidateIxs(update, { cranker, league, slot: 5 });
    expectSameIx(liquidate!, await program.methods.liquidate(5, message).accountsPartial({ cranker, league }).instruction());
    const [, checkpoint] = runCheckpointIxs(update, { cranker, league });
    expectSameIx(checkpoint!, await program.methods.runCheckpoint(message).accountsPartial({ cranker, league }).instruction());
  });

  it("create_league, join_league, start_league, claim and claim_creator_fee", async () => {
    expectSameIx(
      createLeagueIx({ creator, params: leagueParams }),
      await program.methods
        .createLeague({
          leagueId: new BN(leagueParams.leagueId.toString()),
          buyIn: new BN(leagueParams.buyIn.toString()),
          startTs: new BN(leagueParams.startTs),
          checkpointInterval: new BN(leagueParams.checkpointInterval),
          numCheckpoints: leagueParams.numCheckpoints,
          cutBps: leagueParams.cutBps,
          maxLeverage: leagueParams.maxLeverage,
          maintBps: leagueParams.maintBps,
          creatorFeeBps: leagueParams.creatorFeeBps,
          marketBudgetLamports: new BN(leagueParams.marketBudgetLamports.toString()),
        })
        .accountsPartial({
          creator,
          league: leaguePda(creator, leagueParams.leagueId),
          marketAuthority: marketAuthorityPda(leaguePda(creator, leagueParams.leagueId)),
          mint: MINT,
          vault: ataOf(leaguePda(creator, leagueParams.leagueId)),
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .instruction(),
    );
    expectSameIx(
      joinIx({ player, league }),
      await program.methods
        .joinLeague()
        .accountsPartial({ player, league, mint: MINT, playerToken: ataOf(player), vault, tokenProgram: TOKEN_PROGRAM_ID })
        .instruction(),
    );
    expectSameIx(startLeagueIx({ league }), await program.methods.startLeague().accountsPartial({ league }).instruction());
    expectSameIx(
      claimIx({ player, league }),
      await program.methods
        .claim()
        .accountsPartial({ player, league, mint: MINT, vault, playerToken: ataOf(player), tokenProgram: TOKEN_PROGRAM_ID })
        .instruction(),
    );
    expectSameIx(
      claimCreatorFeeIx({ creator, league }),
      await program.methods
        .claimCreatorFee()
        .accountsPartial({ creator, league, mint: MINT, vault, creatorToken: ataOf(creator), tokenProgram: TOKEN_PROGRAM_ID })
        .instruction(),
    );
  });

  it("create_spectator_market, resolve_spectator_market and sweep_market_authority", async () => {
    expectSameIx(
      createSpectatorMarketIx({ creator, league, slot: 1, marketId, initialPriceBps: 3_200 }),
      await program.methods
        .createSpectatorMarket(1, new BN(marketId.toString()), 3_200)
        .accountsPartial({
          creator,
          league,
          marketAuthority: authority,
          market: m.market,
          collateralMint: MINT,
          yesMint: m.yesMint,
          noMint: m.noMint,
          pmVault: m.vault,
          yesMetadata: m.yesMetadata,
          noMetadata: m.noMetadata,
          tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
          tokenProgram: TOKEN_PROGRAM_ID,
          rent: SYSVAR_RENT_PUBKEY,
          pmAmmProgram: PM_AMM_PROGRAM_ID,
        })
        .instruction(),
    );
    expectSameIx(
      resolveSpectatorMarketIx({ cranker, league, slot: 1, marketId }),
      await program.methods
        .resolveSpectatorMarket(1)
        .accountsPartial({ cranker, league, marketAuthority: authority, market: m.market, pmAmmProgram: PM_AMM_PROGRAM_ID })
        .instruction(),
    );
    for (const hasSource of [true, false]) {
      expectSameIx(
        sweepIx({ creator, league, hasSource }),
        await program.methods
          .sweepMarketAuthority()
          .accountsPartial({
            creator,
            league,
            marketAuthority: authority,
            mint: MINT,
            source: hasSource ? ataOf(authority) : null,
            creatorToken: ataOf(creator),
            tokenProgram: TOKEN_PROGRAM_ID,
            systemProgram: SystemProgram.programId,
          })
          .instruction(),
      );
    }
  });

  it("pm-AMM deposit_liquidity, swap and claim_winnings", async () => {
    expectSameIx(
      depositLiquidityIx({ lp: creator, marketId, amount: 50_000_000n }),
      await pmAmm.methods
        .depositLiquidity(new BN(50_000_000))
        .accountsPartial({
          signer: creator,
          market: m.market,
          collateralMint: MINT,
          vault: m.vault,
          userCollateral: ataOf(creator),
          lpPosition: lpPositionPda(m.market, creator),
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
    );

    for (const direction of ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"] as const) {
      const ixs = swapIxs({ trader, marketId, marketAuthority: authority, direction, amountIn: 5_000_000n, minOutput: 1n });
      const expected = await pmAmm.methods
        .swap({ [direction]: {} }, new BN(5_000_000), new BN(1))
        .accountsPartial({
          signer: trader,
          market: m.market,
          collateralMint: MINT,
          yesMint: m.yesMint,
          noMint: m.noMint,
          vault: m.vault,
          userCollateral: ataOf(trader),
          userYes: ataOf(trader, m.yesMint),
          userNo: ataOf(trader, m.noMint),
          daoUsdc: ataOf(PM_AMM_PROTOCOL_DAO),
          creatorUsdc: ataOf(authority),
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction();
      // four idempotent ATA creations (YES, NO, the DAO's mUSDC, the market authority's mUSDC), then the swap
      expect(ixs).toHaveLength(5);
      expectSameIx(ixs[4]!, expected);
      expectSameIx(ixs[0]!, ensureAtaIx(trader, trader, m.yesMint));
      expectSameIx(ixs[1]!, ensureAtaIx(trader, trader, m.noMint));
      expectSameIx(ixs[2]!, ensureAtaIx(trader, PM_AMM_PROTOCOL_DAO));
      expectSameIx(ixs[3]!, ensureAtaIx(trader, authority));
    }

    expectSameIx(
      claimWinningsIx({ trader, marketId, amount: 7_000_000n }),
      await pmAmm.methods
        .claimWinnings(new BN(7_000_000))
        .accountsPartial({
          signer: trader,
          market: m.market,
          collateralMint: MINT,
          yesMint: m.yesMint,
          noMint: m.noMint,
          vault: m.vault,
          userYes: ataOf(trader, m.yesMint),
          userNo: ataOf(trader, m.noMint),
          userCollateral: ataOf(trader),
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction(),
    );
  });
});

describe("ensureAtaIx", () => {
  it("creates the associated token account of `owner` for `mint`, idempotently, paid by `payer`", () => {
    const ix = ensureAtaIx(player, creator, MINT);
    expect(ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(ix.data.toString("hex")).toBe("01"); // CreateIdempotent
    expect(ix.keys[0]!.pubkey.equals(player)).toBe(true); // payer, signer
    expect(ix.keys[1]!.pubkey.equals(ataOf(creator))).toBe(true);
    expect(ix.keys[2]!.pubkey.equals(creator)).toBe(true);
    // the mint defaults to mUSDC, and the owner may be a PDA
    expectSameIx(ensureAtaIx(player, marketAuthorityPda(league)), ensureAtaIx(player, marketAuthorityPda(league), MINT));
  });
});
