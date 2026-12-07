import { BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import {
  PERPATHON_IDL,
  PM_AMM_CU_LIMIT,
  PM_AMM_IDL,
  PM_AMM_PROGRAM_ID,
  PM_AMM_PROTOCOL_DAO,
  PROGRAM_ID,
  ataOf,
  marketAuthorityPda,
  type LeagueView,
  type SlotView,
} from "@perpathon/client";
import { ComputeBudgetProgram, Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "node:buffer";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { T0, fakeChain, leagueView, poolFixture } from "./markets-fixtures";

// jsdom swaps in its own Uint8Array, which Buffer (and so web3.js) does not extend: put Node's back so the real builders run.
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;

const h = vi.hoisted(() => ({
  setVisible: vi.fn(),
  wallet: { publicKey: null as PublicKey | null, signTransaction: undefined as unknown },
  funds: { usdc: 25_000_000n as bigint | null, usdcFailed: false, lamports: 1_000_000_000 as number | null, refresh: vi.fn(async () => {}) },
  sendTx: vi.fn(),
  connection: { rpcEndpoint: "http://stub" } as Record<string, unknown>,
}));

vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => h.wallet,
  useConnection: () => ({ connection: h.connection }),
}));
vi.mock("@solana/wallet-adapter-react-ui", () => ({ useWalletModal: () => ({ setVisible: h.setVisible }) }));
vi.mock("@/lib/tx", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/tx")>()), sendTx: h.sendTx }));

import { SurvivalMarkets } from "@/components/league/SurvivalMarkets";
import type { RankedRow } from "@/lib/race";
import type { MarketsSlotProps } from "@/components/league/slots";
import { clearSharedMarketReads } from "@/lib/hooks/useMarkets";
import { SWAP_FEE_BPS } from "@/lib/markets";
import { UserFacingError } from "@/lib/tx";

const NOW = T0 + 60; // a minute into a market that closes DURATION (2,400 s) after T0
const ADDRESS = Keypair.generate().publicKey;
const AUTHORITY = marketAuthorityPda(ADDRESS);
const pmAmm = new BorshInstructionCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl));
const perpathon = new BorshInstructionCoder(convertIdlToCamelCase(PERPATHON_IDL as unknown as Idl));
type Decoded = { name: string; data: Record<string, unknown> };
const decodePm = (ix: TransactionInstruction) => pmAmm.decode(ix.data) as unknown as Decoded;
const decodePerp = (ix: TransactionInstruction) => perpathon.decode(ix.data) as unknown as Decoded;
const num = (value: unknown) => BigInt(String(value));

const chain = fakeChain();
const clock = { synced: true, offsetMs: 0, nowMs: () => NOW * 1000, nowSecs: () => NOW };

const asWallet = (key: PublicKey | null) => {
  h.wallet = { publicKey: key, signTransaction: key ? vi.fn() : undefined };
};

/** Runners 0..n-1 whose markets are the given pools (a pool of `null` is a runner without a market). */
function raceWith(pools: (ReturnType<typeof poolFixture> | null)[], over: Partial<LeagueView> = {}, slots: Partial<SlotView>[] = []): LeagueView {
  return leagueView(
    { status: "LIVE", ...over },
    pools.map((pool, i) => ({ spectatorMarket: pool ? pool.market : null, ...slots[i] })),
  );
}

async function load(pools: (ReturnType<typeof poolFixture> | null)[]) {
  for (const pool of pools) if (pool) await chain.putPool(pool);
}

function ctx(league: LeagueView, over: Partial<MarketsSlotProps> = {}): MarketsSlotProps {
  const me = h.wallet.publicKey ? (league.players.find((p) => p.owner.equals(h.wallet.publicKey!)) ?? null) : null;
  return { address: ADDRESS, league, rows: [], marks: null, nowSecs: NOW, clock, funds: h.funds, me, onChanged: vi.fn(), ...over };
}

const rows = async () => screen.findAllByRole("listitem");
const bibOf = (li: HTMLElement) => within(li).getByText(/^\d{3}$/).textContent;

beforeEach(() => {
  chain.clear();
  clearSharedMarketReads();
  h.connection = chain.connection;
  h.setVisible.mockReset();
  h.sendTx.mockReset();
  h.funds.usdc = 25_000_000n;
  h.funds.refresh.mockClear();
  asWallet(null);
});

describe("SurvivalMarkets: the YES price from each runner's pool", () => {
  it("shows a row per featured runner with its price in cents, read from the pm-AMM pool accounts", async () => {
    const pools = [poolFixture({ marketId: 100n, price: 0.32 }), poolFixture({ marketId: 101n, price: 0.81 }), poolFixture({ marketId: 102n, price: 0.5 })];
    await load(pools);
    render(<SurvivalMarkets {...ctx(raceWith(pools))} />);
    const items = await rows();
    expect(items.map((li) => [bibOf(li), within(li).getByText(/^Yes /).textContent])).toEqual([
      ["001", "Yes 32¢"],
      ["002", "Yes 81¢"],
      ["003", "Yes 50¢"],
    ]);
    expect(screen.getByRole("heading", { name: "Bet on who survives" })).toBeTruthy();
    expect(within(items[0]!).getByText(/survives$/)).toBeTruthy();
  });

  it("lists only the runners that have a market, and says so when none has", async () => {
    const pools = [null, poolFixture({ marketId: 111n, price: 0.4 }), null];
    await load(pools);
    const { unmount } = render(<SurvivalMarkets {...ctx(raceWith(pools))} />);
    expect((await rows()).map(bibOf)).toEqual(["002"]);
    unmount();
    render(<SurvivalMarkets {...ctx(raceWith([null, null]))} />);
    expect(await screen.findByText(/No survival markets yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Buy/ })).toBeNull();
  });

  it("reads every market and the wallet's YES and NO accounts in one request", async () => {
    const pools = [poolFixture({ marketId: 120n }), poolFixture({ marketId: 121n })];
    await load(pools);
    const wallet = Keypair.generate().publicKey;
    asWallet(wallet);
    chain.putTokens(wallet, pools[0]!.yesMint, 5_000_000n);
    render(<SurvivalMarkets {...ctx(raceWith(pools))} />);
    await rows();
    expect(chain.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
    expect(chain.getMultipleAccountsInfo.mock.calls[0]![0]).toHaveLength(2 + 4);
    expect(screen.getByText("You hold 5.00 YES")).toBeTruthy();
  });
});

describe("SurvivalMarkets: how each runner is doing", () => {
  const ranked = (slot: number, over: Partial<RankedRow> = {}): RankedRow => ({
    slot,
    bib: String(slot + 1).padStart(3, "0"),
    owner: Keypair.generate().publicKey,
    rank: slot + 1,
    chips: 10_000,
    equity: 10_000_000_000n,
    changePct: 0,
    stageVolume: 0,
    active: true,
    status: "safe",
    wouldCut: false,
    liquidatable: false,
    cutBefore: false,
    ...over,
  });
  const twoPools = () => [poolFixture({ marketId: 100n, price: 0.32 }), poolFixture({ marketId: 101n, price: 0.81 })];

  it("shows each runner's chips and change since the start, with their rank, next to the market, while the race is live", async () => {
    const pools = twoPools();
    await load(pools);
    const board = [ranked(1, { rank: 1, chips: 10_188.7, changePct: 1.9 }), ranked(0, { rank: 2, chips: 9_868.8, changePct: -1.3, status: "below", wouldCut: true })];
    render(<SurvivalMarkets {...ctx(raceWith(pools), { rows: board })} />);
    const items = await rows();
    expect(items[0]).toHaveTextContent("9,869 chips, −1.3% since the start. Rank 2 of 2. Below the cut line.");
    expect(items[1]).toHaveTextContent("10,189 chips, +1.9% since the start. Rank 1 of 2. Safe for now.");
  });

  it("says when a runner is idle, or can be liquidated", async () => {
    const pools = twoPools();
    await load(pools);
    const board = [ranked(0, { status: "idle", active: false }), ranked(1, { status: "below", liquidatable: true, changePct: -9, chips: 9_100 })];
    render(<SurvivalMarkets {...ctx(raceWith(pools), { rows: board })} />);
    const items = await rows();
    expect(items[0]).toHaveTextContent("Idle, so cut first.");
    expect(items[1]).toHaveTextContent("Can be liquidated.");
  });

  it("shows nothing about the runner's race before it has started, or for a runner who is already out", async () => {
    const pools = twoPools();
    await load(pools);
    const board = [ranked(0, { chips: 9_000, changePct: -10 }), ranked(1, { status: "out", chips: 8_000, changePct: -20 })];
    const { unmount } = render(<SurvivalMarkets {...ctx(raceWith(pools, { status: "REGISTRATION" }), { rows: board })} />);
    expect((await rows())[0]).not.toHaveTextContent("since the start");
    unmount();
    render(<SurvivalMarkets {...ctx(raceWith(pools), { rows: board })} />);
    const items = await rows();
    expect(items[0]).toHaveTextContent("9,000 chips, −10.0% since the start");
    expect(items[1]).not.toHaveTextContent("since the start");
  });

  it("shows where a runner finished once the race is over", async () => {
    const pools = twoPools();
    await load(pools);
    const board = [ranked(0, { status: "survivor", rank: 1, chips: 10_188.7, changePct: 1.9 })];
    render(<SurvivalMarkets {...ctx(raceWith(pools, { status: "FINISHED" }), { rows: board })} />);
    expect((await rows())[0]).toHaveTextContent("Finished on 10,189 chips, +1.9%");
  });
});

describe("SurvivalMarkets: when a market can be bet on", () => {
  it("offers Buy yes and Buy no in registration, for runners that have not played a hand yet", async () => {
    const pools = [poolFixture({ marketId: 140n }), poolFixture({ marketId: 141n })];
    await load(pools);
    render(<SurvivalMarkets {...ctx(raceWith(pools, { status: "REGISTRATION" }, [{ status: "ALIVE" }, { status: "ALIVE" }]))} />);
    await rows();
    expect(screen.getByRole("button", { name: "Buy yes on runner 001" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Buy no on runner 002" })).toBeTruthy();
  });

  it("offers them while the race is live, but not for a runner who is out (that market will settle NO)", async () => {
    const pools = [poolFixture({ marketId: 150n }), poolFixture({ marketId: 151n }), poolFixture({ marketId: 152n })];
    await load(pools);
    render(<SurvivalMarkets {...ctx(raceWith(pools, {}, [{ status: "ALIVE" }, { status: "CUT" }, { status: "LIQUIDATED" }]))} />);
    await rows();
    expect(screen.getByRole("button", { name: "Buy yes on runner 001" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /runner 002/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /runner 003/ })).toBeNull();
    expect(screen.getAllByText(/will settle NO/)).toHaveLength(2);
  });

  it("does not offer a bet on a market nobody put liquidity in, or one past its end time", async () => {
    const pools = [poolFixture({ marketId: 160n, seeded: false }), poolFixture({ marketId: 161n, endTs: NOW - 5 })];
    await load(pools);
    render(<SurvivalMarkets {...ctx(raceWith(pools))} />);
    await rows();
    expect(screen.queryByRole("button", { name: /Buy/ })).toBeNull();
    expect(screen.getByText(/No liquidity yet/)).toBeTruthy();
    expect(screen.getByText("Betting on this market has closed.")).toBeTruthy();
  });

  it("shows an unreadable market as such instead of a price", async () => {
    const pool = poolFixture({ marketId: 170n });
    render(<SurvivalMarkets {...ctx(raceWith([pool]))} />); // its account is not on the chain
    expect(await screen.findByText(/could not be read/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Buy/ })).toBeNull();
  });
});

describe("SurvivalMarkets: buying", () => {
  const trader = Keypair.generate().publicKey;
  let pool: ReturnType<typeof poolFixture>;

  async function open(side: "yes" | "no", amount?: string) {
    pool = poolFixture({ marketId: 200n, price: 0.32 }); // 50 test USDC of liquidity at 32%: the program gave 25,495,321 YES for 10 test USDC
    await load([pool]);
    asWallet(trader);
    const onChanged = vi.fn();
    render(<SurvivalMarkets {...ctx(raceWith([pool]), { onChanged, nowSecs: T0 })} />); // at the pool's own accrual time: the program's figure
    await rows();
    fireEvent.click(screen.getByRole("button", { name: `Buy ${side} on runner 001` }));
    const dialog = screen.getByRole("dialog", { name: `Buy ${side} on 001` });
    if (amount !== undefined) fireEvent.change(within(dialog).getByLabelText("Amount in test USDC"), { target: { value: amount } });
    return { dialog, onChanged };
  }

  const sent = () => {
    const [ixs, options] = h.sendTx.mock.calls[0] as [TransactionInstruction[], { before: TransactionInstruction[] }];
    return { ixs, before: options.before };
  };

  it("previews the fee, the tokens and the least the swap accepts before anything is sent", async () => {
    const { dialog } = await open("yes", "10");
    const preview = within(dialog).getByRole("group", { name: "Bet preview" });
    expect(SWAP_FEE_BPS).toBe(200n);
    expect(within(preview).getByText("Fee (2%)").nextElementSibling?.textContent).toBe("0.20 test USDC");
    expect(within(preview).getByText("You get about").nextElementSibling?.textContent).toBe("25.50 YES");
    expect(within(preview).getByText("Least you accept").nextElementSibling?.textContent).toBe("24.99 YES");
    expect(within(preview).getByText("Yes price after").nextElementSibling?.textContent).not.toBe("32¢");
    expect(h.sendTx).not.toHaveBeenCalled();
  });

  it("buys YES with the four account creations, then the swap, behind a compute-unit limit", async () => {
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const { dialog } = await open("yes", "10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buy yes" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const { ixs, before } = sent();

    // the compute-unit limit comes first, on its own
    expect(before).toHaveLength(1);
    expect(before[0]!.programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(before[0]!.data[0]).toBe(2); // SetComputeUnitLimit
    expect(before[0]!.data.readUInt32LE(1)).toBe(PM_AMM_CU_LIMIT);

    // the accounts pm-AMM does not create: the trader's YES and NO, the DAO's test USDC, the market authority's test USDC
    expect(ixs).toHaveLength(5);
    expect(ixs.slice(0, 4).map((ix) => ix.keys[1]!.pubkey.toBase58())).toEqual([
      ataOf(trader, pool.yesMint).toBase58(),
      ataOf(trader, pool.noMint).toBase58(),
      ataOf(PM_AMM_PROTOCOL_DAO).toBase58(),
      ataOf(AUTHORITY).toBase58(),
    ]);

    const swap = ixs[4]!;
    expect(swap.programId.equals(PM_AMM_PROGRAM_ID)).toBe(true);
    const decoded = decodePm(swap);
    expect(decoded.name).toBe("swap");
    expect(decoded.data.direction).toEqual({ usdcToYes: {} });
    expect(num(decoded.data.amountIn)).toBe(10_000_000n);
    // the slippage guard: 2% under the estimate of ~25,495,321 tokens, so not zero and not above the estimate
    const floor = Number(num(decoded.data.minOutput));
    expect(floor).toBeGreaterThan(25_495_321 * 0.979);
    expect(floor).toBeLessThan(25_495_321 * 0.981);
    expect(swap.keys.find((k) => k.isSigner)?.pubkey.equals(trader)).toBe(true);
    expect(swap.keys.some((k) => k.pubkey.equals(pool.market))).toBe(true);
  });

  it("buys NO with the NO direction", async () => {
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const { dialog } = await open("no", "5");
    expect(within(dialog).getByText("You get about").nextElementSibling?.textContent).toMatch(/ NO$/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Buy no" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const decoded = decodePm(sent().ixs[4]!);
    expect(decoded.data.direction).toEqual({ usdcToNo: {} });
    expect(num(decoded.data.amountIn)).toBe(5_000_000n);
    expect(Number(num(decoded.data.minOutput))).toBeGreaterThan(0);
  });

  it("closes the dialog and says what was bought once the swap landed, and reads everything again", async () => {
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const { dialog, onChanged } = await open("yes", "10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buy yes" }));
    expect(await screen.findByRole("status")).toHaveProperty("textContent", expect.stringMatching(/Bet placed: about 25\.50 YES on runner 001/));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(h.funds.refresh).toHaveBeenCalled();
  });

  it("asks nothing of the chain until the amount is a valid number of test USDC", async () => {
    const { dialog } = await open("yes");
    const submit = () => within(dialog).getByRole("button", { name: "Buy yes" }) as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    const field = within(dialog).getByLabelText("Amount in test USDC");
    fireEvent.change(field, { target: { value: "abc" } });
    expect(within(dialog).getByText("Enter an amount like 5 or 2.50")).toBeTruthy();
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(submit().disabled).toBe(true);
    fireEvent.change(field, { target: { value: "0" } });
    expect(within(dialog).getByText("Enter more than 0 test USDC")).toBeTruthy();
    fireEvent.change(field, { target: { value: "2.5" } });
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    expect(num(decodePm(sent().ixs[4]!).data.amountIn)).toBe(2_500_000n);
  });

  it("refuses a bet bigger than the wallet's test USDC, with the way to get more", async () => {
    h.funds.usdc = 5_000_000n;
    const { dialog } = await open("yes", "10");
    expect(within(dialog).getByText(/more than the 5 test USDC you have/)).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "Get test USDC" })).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Buy yes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(h.sendTx).not.toHaveBeenCalled();
  });

  it("refuses a bet the pool cannot take", async () => {
    h.funds.usdc = 10_000_000_000_000n;
    const { dialog } = await open("yes", "1000000");
    expect(within(dialog).getByText(/more than this market can take/)).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Buy yes" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("explains a refused swap in plain words, never the raw error, and keeps the dialog for another try", async () => {
    h.funds.usdc = 100_000_000n;
    const slippage = Object.assign(new Error("Transaction simulation failed: Error processing Instruction 4: custom program error: 0x1777 (https://rpc.example/?api-key=SECRET)"), {
      logs: [`Program ${PM_AMM_PROGRAM_ID.toBase58()} invoke [1]`, `Program ${PM_AMM_PROGRAM_ID.toBase58()} failed: custom program error: 0x1777`],
    });
    h.sendTx.mockRejectedValue(slippage);
    const { dialog } = await open("yes", "10");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buy yes" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe("The price moved before your bet went through, try again");
    expect(document.body.textContent).not.toMatch(/SECRET|rpc\.example|0x1777|Checkpoint/);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((within(dialog).getByRole("button", { name: "Buy yes" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a wallet rejection as the friendly copy", async () => {
    h.sendTx.mockRejectedValue(new UserFacingError("rejected", "You cancelled the request in your wallet"));
    const { dialog } = await open("yes", "3");
    fireEvent.click(within(dialog).getByRole("button", { name: "Buy yes" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("You cancelled the request in your wallet");
  });

  it("asks a visitor without a wallet to connect instead of opening the bet", async () => {
    const pool = poolFixture({ marketId: 210n });
    await load([pool]);
    render(<SurvivalMarkets {...ctx(raceWith([pool]))} />);
    await rows();
    fireEvent.click(screen.getByRole("button", { name: "Buy yes on runner 001" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("SurvivalMarkets: after the finish", () => {
  const league = (pools: ReturnType<typeof poolFixture>[], slots: Partial<SlotView>[]) => raceWith(pools, { status: "FINISHED" }, slots);

  it("shows the side each market settled on and takes no more bets", async () => {
    const pools = [poolFixture({ marketId: 300n, resolved: true, winner: "YES" }), poolFixture({ marketId: 301n, resolved: true, winner: "NO" })];
    await load(pools);
    render(<SurvivalMarkets {...ctx(league(pools, [{ status: "SURVIVOR" }, { status: "CUT" }]))} />);
    const items = await rows();
    expect(items[0]!.textContent).toMatch(/Settled YES: survived to the finish/);
    expect(items[0]!.textContent).toMatch(/did not survive|survived/);
    expect(within(items[0]!).getByText("Yes", { selector: "span" })).toBeTruthy();
    expect(items[1]!.textContent).toMatch(/Settled NO: did not survive to the finish/);
    expect(within(items[1]!).getByText("No", { selector: "span" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Buy/ })).toBeNull();
  });

  it("lets anyone settle a market that has ended and was not settled yet, with the program's own instruction", async () => {
    const pool = poolFixture({ marketId: 310n, endTs: NOW - 10 });
    await load([pool]);
    const anyone = Keypair.generate().publicKey;
    asWallet(anyone);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<SurvivalMarkets {...ctx(league([pool], [{ status: "SURVIVOR" }]))} />);
    await rows();
    expect(screen.getByText("Not settled yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Settle the market of runner 001" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const [ixs] = h.sendTx.mock.calls[0] as [TransactionInstruction[]];
    expect(ixs).toHaveLength(1);
    const decoded = decodePerp(ixs[0]!);
    expect(decoded.name).toBe("resolveSpectatorMarket");
    expect(Number(decoded.data.slot)).toBe(0);
    expect(ixs[0]!.keys.some((k) => k.pubkey.equals(pool.market))).toBe(true);
    expect(ixs[0]!.programId.equals(PROGRAM_ID)).toBe(true);
    expect(ixs[0]!.keys.find((k) => k.isSigner)?.pubkey.equals(anyone)).toBe(true);
  });

  it("tells how long until a market that has not ended can be settled, without a Settle button", async () => {
    const pool = poolFixture({ marketId: 320n, endTs: NOW + 125 });
    await load([pool]);
    render(<SurvivalMarkets {...ctx(league([pool], [{ status: "SURVIVOR" }]))} />);
    await rows();
    expect(screen.getByText(/can be settled in 02:05/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Settle/ })).toBeNull();
  });

  it("says when the race had no survival markets", async () => {
    render(<SurvivalMarkets {...ctx(league([], []))} />);
    expect(await screen.findByText("This race had no survival markets.")).toBeTruthy();
  });
});
