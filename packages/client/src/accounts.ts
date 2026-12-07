// Reading the chain: the typed Anchor `Program`, League decoding and token balances.
import {
  AnchorProvider,
  BorshAccountsCoder,
  convertIdlToCamelCase,
  Program,
  utils,
  type Idl,
  type IdlAccounts,
} from "@anchor-lang/core";
import { Keypair, PublicKey, type Connection, type Transaction, type VersionedTransaction } from "@solana/web3.js";
import perpathonIdl from "./idl/perpathon.json" with { type: "json" };
import type { Perpathon } from "./idl/perpathon.ts";
import { ataOf, MINT, PROGRAM_ID } from "./pda.ts";
import {
  LEAGUE_STATUS,
  MARKETS,
  SLOT_STATUS,
  type LeagueView,
  type Market,
  type PositionView,
  type SlotView,
} from "./types.ts";

export type PerpathonProgram = Program<Perpathon>;
/** A `League` account as Anchor decodes it (BN and PublicKey fields). Prefer `LeagueView`. */
export type LeagueAccount = IdlAccounts<Perpathon>["league"];

/** What a wallet adapter's `useAnchorWallet()` gives, and what `Keypair`s are wrapped into. */
export type WalletLike = {
  publicKey: PublicKey;
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]>;
};

/** A wallet that signs with `keypair` (Anchor's own `Wallet` class exists only in its Node build). */
export function keypairWallet(keypair: Keypair): WalletLike {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if ("version" in tx) tx.sign([keypair]);
    else tx.partialSign(keypair);
    return tx;
  };
  return {
    publicKey: keypair.publicKey,
    signTransaction: async (tx) => sign(tx),
    signAllTransactions: async (txs) => txs.map(sign),
  };
}

export function walletOf(signer: Keypair | WalletLike): WalletLike {
  return signer instanceof Keypair ? keypairWallet(signer) : signer;
}

/**
 * The Perpathon program from the committed IDL. With no wallet it is read-only (a throwaway key is the
 * provider's wallet and never signs anything).
 */
export function getProgram(connection: Connection, wallet: Keypair | WalletLike = Keypair.generate()): PerpathonProgram {
  const provider = new AnchorProvider(connection, walletOf(wallet), { commitment: "confirmed" });
  return new Program<Perpathon>(perpathonIdl as unknown as Perpathon, provider);
}

// ---------------------------------------------------------------------------
// Leagues

let accountsCoder: BorshAccountsCoder | undefined;
function coder(): BorshAccountsCoder {
  return (accountsCoder ??= new BorshAccountsCoder(convertIdlToCamelCase(perpathonIdl as unknown as Idl)));
}

const big = (value: { toString(): string }): bigint => BigInt(value.toString());

function toSlotView(raw: LeagueAccount["players"][number], index: number): SlotView {
  const status = SLOT_STATUS[raw.status];
  if (!status) throw new Error(`slot ${index} has an unknown status ${raw.status}`);
  const positions = {} as Record<Market, PositionView>;
  MARKETS.forEach((market, i) => {
    const position = raw.positions[i]!;
    positions[market] = { size: big(position.size), entry: big(position.entry) };
  });
  return {
    index,
    owner: raw.owner,
    spectatorMarket: raw.spectatorMarket.equals(PublicKey.default) ? null : raw.spectatorMarket,
    cash: big(raw.cash),
    positions,
    finalEquity: big(raw.finalEquity),
    stageNotional: big(raw.stageNotional),
    status,
    outAtCheckpoint: raw.outAtCheckpoint,
    claimed: raw.claimed !== 0,
    joinIndex: raw.joinIndex,
  };
}

/** A decoded `League` account as the camelCase view the website and the keeper work with. */
export function leagueViewOf(raw: LeagueAccount): LeagueView {
  const status = LEAGUE_STATUS[raw.status];
  if (!status) throw new Error(`the league has an unknown status ${raw.status}`);
  return {
    creator: raw.creator,
    mint: raw.mint,
    leagueId: big(raw.leagueId),
    buyIn: big(raw.buyIn),
    startTs: raw.startTs.toNumber(),
    checkpointInterval: raw.checkpointInterval.toNumber(),
    stageStartTs: raw.stageStartTs.toNumber(),
    pot: big(raw.pot),
    totalFinalEquity: big(raw.totalFinalEquity),
    tradeCount: big(raw.tradeCount),
    volumeNotional: big(raw.volumeNotional),
    cutBps: raw.cutBps,
    maxLeverage: raw.maxLeverage,
    maintBps: raw.maintBps,
    creatorFeeBps: raw.creatorFeeBps,
    numCheckpoints: raw.numCheckpoints,
    checkpointsDone: raw.checkpointsDone,
    status,
    playerCount: raw.playerCount,
    creatorFeeClaimed: raw.creatorFeeClaimed !== 0,
    lastPriceTsUs: big(raw.lastPriceTsUs),
    players: raw.players.slice(0, raw.playerCount).map(toSlotView),
  };
}

/** Decodes the data of a `League` account. Throws if it is not one. */
export function decodeLeague(data: Uint8Array): LeagueView {
  return leagueViewOf(coder().decode("league", Buffer.from(data.buffer, data.byteOffset, data.byteLength)) as LeagueAccount);
}

type Reader = Pick<PerpathonProgram, "provider">;

/** The league at `address`, or `null` if there is no such account. */
export async function fetchLeague(program: Reader, address: PublicKey): Promise<LeagueView | null> {
  const info = await program.provider.connection.getAccountInfo(address, "confirmed");
  return info ? decodeLeague(info.data) : null;
}

/** Every league of the program, with its address. */
export async function fetchAllLeagues(program: Reader): Promise<{ address: PublicKey; league: LeagueView }[]> {
  const discriminator = coder().accountDiscriminator("league");
  const accounts = await program.provider.connection.getProgramAccounts(PROGRAM_ID, {
    commitment: "confirmed",
    filters: [{ memcmp: { offset: 0, bytes: utils.bytes.bs58.encode(discriminator) } }],
  });
  return accounts.map(({ pubkey, account }) => ({ address: pubkey, league: decodeLeague(account.data) }));
}

/**
 * The leagues whose buy-in is the official mUSDC. `create_league` accepts any mint, so anyone can make a league on a token
 * of their own with any pot; a page that lists races must not show it beside the real ones (joining it fails anyway).
 */
export function onOfficialMint<T extends { league: Pick<LeagueView, "mint"> }>(entries: T[]): T[] {
  return entries.filter((entry) => entry.league.mint.equals(MINT));
}

// ---------------------------------------------------------------------------
// Tokens

/**
 * A little-endian u64 at `offset`. A DataView, not `Buffer.readBigUInt64LE`: the Buffer the browser bundle gets (Next's
 * polyfill) has no BigInt methods, so the Node-only call threw the moment a wallet held a token account.
 */
export function readU64LE(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

/** Balance of a token account in base units; 0 if it does not exist. */
export async function tokenBalance(connection: Pick<Connection, "getAccountInfo">, tokenAccount: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(tokenAccount, "confirmed");
  if (!info || info.data.length < 72) return 0n;
  return readU64LE(info.data, 64);
}

/** mUSDC of `owner`, in base units (6 decimals). */
export function usdcBalance(connection: Pick<Connection, "getAccountInfo">, owner: PublicKey): Promise<bigint> {
  return tokenBalance(connection, ataOf(owner));
}
