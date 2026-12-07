import { BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { PERPATHON_IDL, PM_AMM_IDL, PM_AMM_PROGRAM_ID, PROGRAM_ID, ataOf, marketAuthorityPda, type LeagueView, type SlotView } from "@perpathon/client";
import { Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "node:buffer";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { T0, fakeChain, leagueView, poolFixture, tokenAccountData } from "./markets-fixtures";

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

import { FinishPanel } from "@/components/league/FinishPanel";
import { RaceView } from "@/components/league/RaceView";
import { SurvivalMarkets } from "@/components/league/SurvivalMarkets";
import { RACE_SLOTS, type FinishSlotProps } from "@/components/league/slots";
import { clearSharedMarketReads } from "@/lib/hooks/useMarkets";

const NOW = T0 + 4_000; // after every market's end (T0 + 2,400)
const ADDRESS = Keypair.generate().publicKey;
const AUTHORITY = marketAuthorityPda(ADDRESS);
const perpathon = new BorshInstructionCoder(convertIdlToCamelCase(PERPATHON_IDL as unknown as Idl));
const pmAmm = new BorshInstructionCoder(convertIdlToCamelCase(PM_AMM_IDL as unknown as Idl));
type Decoded = { name: string; data: Record<string, unknown> };
const decodePerp = (ix: TransactionInstruction) => perpathon.decode(ix.data) as unknown as Decoded;
const decodePm = (ix: TransactionInstruction) => pmAmm.decode(ix.data) as unknown as Decoded;
const E6 = 1_000_000n;

const chain = fakeChain();
const clock = { synced: true, offsetMs: 0, nowMs: () => NOW * 1000, nowSecs: () => NOW };
const key = () => Keypair.generate().publicKey;
const asWallet = (publicKey: PublicKey | null) => {
  h.wallet = { publicKey, signTransaction: publicKey ? vi.fn() : undefined };
};

// Runners 0 and 1 survived (final chips 20,000 and 10,000), 2 was cut at checkpoint 1, 3 was liquidated in stage 1.
// Pot 40 test USDC, host fee 5%: 2 to the host, 38 shared 2:1, which the program floors to 25,333,333 and 12,666,666.
const [first, second, cutter, liquidated, spectator] = [key(), key(), key(), key(), key()];
function race(over: Partial<LeagueView> = {}, slots: Partial<SlotView>[] = []): LeagueView {
  return leagueView({ totalFinalEquity: 30_000n * E6, ...over }, [
    { owner: first, status: "SURVIVOR", finalEquity: 20_000n * E6, ...slots[0] },
    { owner: second, status: "SURVIVOR", finalEquity: 10_000n * E6, ...slots[1] },
    { owner: cutter, status: "CUT", outAtCheckpoint: 1, ...slots[2] },
    { owner: liquidated, status: "LIQUIDATED", outAtCheckpoint: 1, ...slots[3] },
  ]);
}

function ctx(league: LeagueView, over: Partial<FinishSlotProps> = {}): FinishSlotProps {
  const me = h.wallet.publicKey ? (league.players.find((p) => p.owner.equals(h.wallet.publicKey!)) ?? null) : null;
  return { address: ADDRESS, league, rows: [], marks: null, nowSecs: NOW, clock, funds: h.funds, me, onChanged: vi.fn(), ...over };
}

const sentIxs = () => (h.sendTx.mock.calls[0] as [TransactionInstruction[]])[0];
const button = (name: string | RegExp) => screen.queryByRole("button", { name }) as HTMLButtonElement | null;

beforeEach(() => {
  chain.clear();
  clearSharedMarketReads();
  h.connection = chain.connection;
  h.setVisible.mockReset();
  h.sendTx.mockReset();
  h.funds.refresh.mockClear();
  asWallet(null);
});

describe("FinishPanel: the payouts", () => {
  it("lists each survivor's payout by final chips, biggest first, and what the host takes", () => {
    render(<FinishPanel {...ctx(race())} />);
    expect(screen.getByRole("heading", { name: "Race finished" })).toBeTruthy();
    expect(screen.getByText(/2 runners survived and share 38 test USDC by final chips/)).toBeTruthy();
    expect(screen.getByText(/The host's fee is 2 test USDC of the 40 test USDC pot/)).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items.map((li) => [within(li).getByText(/^\d{3}$/).textContent, within(li).getByText(/test USDC$/).textContent])).toEqual([
      ["001", "25.333333 test USDC"],
      ["002", "12.666666 test USDC"],
    ]);
    expect(items[0]!.textContent).toContain("20,000 chips");
    expect(items[1]!.textContent).toContain("10,000 chips");
  });

  it("splits the pot equally when nobody has final chips (the program's rule for a race without survivors)", () => {
    const l = race({ totalFinalEquity: 0n }, [{ status: "CUT", finalEquity: 0n }, { status: "LIQUIDATED", finalEquity: 0n }]);
    asWallet(cutter);
    render(<FinishPanel {...ctx(l)} />);
    expect(screen.getByText(/Nobody survived, so the 38 test USDC is shared equally between all 4 runners/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Payouts" })).toBeNull();
    expect(button("Claim 9.5 test USDC")).not.toBeNull();
  });
});

describe("FinishPanel: the runner's own claim", () => {
  it("shows Claim N test USDC to a survivor and sends the program's claim for their wallet", async () => {
    asWallet(first);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const onChanged = vi.fn();
    render(<FinishPanel {...ctx(race(), { onChanged })} />);
    fireEvent.click(button("Claim 25.333333 test USDC")!);
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = sentIxs();
    expect(ixs).toHaveLength(1);
    expect(decodePerp(ixs[0]!).name).toBe("claim");
    expect(ixs[0]!.programId.equals(PROGRAM_ID)).toBe(true);
    expect(ixs[0]!.keys.find((k) => k.isSigner)?.pubkey.equals(first)).toBe(true);
    expect(ixs[0]!.keys.some((k) => k.pubkey.equals(ADDRESS))).toBe(true);
    expect(ixs[0]!.keys.some((k) => k.pubkey.equals(ataOf(first)))).toBe(true);
    expect(await screen.findByText("You claimed your 25.333333 test USDC.")).toBeTruthy();
    expect(button(/^Claim \d/)).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(h.funds.refresh).toHaveBeenCalled();
  });

  it("gives the second survivor their own, smaller share", () => {
    asWallet(second);
    render(<FinishPanel {...ctx(race())} />);
    expect(button("Claim 12.666666 test USDC")).not.toBeNull();
  });

  it("shows no claim to a runner who was cut or liquidated, and says why", () => {
    asWallet(cutter);
    const { unmount } = render(<FinishPanel {...ctx(race())} />);
    expect(button(/^Claim \d/)).toBeNull();
    expect(screen.getByText("You were cut at checkpoint 2, so there is nothing to claim.")).toBeTruthy();
    unmount();
    asWallet(liquidated);
    render(<FinishPanel {...ctx(race())} />);
    expect(button(/^Claim \d/)).toBeNull();
    expect(screen.getByText("You were liquidated in stage 2, so there is nothing to claim.")).toBeTruthy();
  });

  it("shows no claim to a wallet that did not run, and a Connect button to a visitor without one", () => {
    asWallet(spectator);
    const { unmount } = render(<FinishPanel {...ctx(race())} />);
    expect(button(/^Claim \d/)).toBeNull();
    expect(button(/Connect a wallet/)).toBeNull();
    unmount();
    asWallet(null);
    render(<FinishPanel {...ctx(race())} />);
    expect(button(/^Claim \d/)).toBeNull();
    fireEvent.click(button("Connect a wallet to claim")!);
    expect(h.setVisible).toHaveBeenCalledWith(true);
  });

  it("shows a payout that was claimed already as done, with no button", () => {
    asWallet(first);
    render(<FinishPanel {...ctx(race({}, [{ claimed: true }]))} />);
    expect(screen.getByText("You claimed your 25.333333 test USDC.")).toBeTruthy();
    expect(button(/^Claim \d/)).toBeNull();
  });

  it("explains a refused claim with the program's own message, and keeps the button for another try", async () => {
    asWallet(first);
    const refused = Object.assign(new Error("Transaction simulation failed: custom program error: 0x177c (https://rpc.example/?api-key=SECRET)"), {
      logs: [`Program ${PROGRAM_ID.toBase58()} invoke [1]`, `Program ${PROGRAM_ID.toBase58()} failed: custom program error: 0x177c`],
    });
    h.sendTx.mockRejectedValue(refused);
    render(<FinishPanel {...ctx(race())} />);
    fireEvent.click(button("Claim 25.333333 test USDC")!);
    expect((await screen.findByRole("alert")).textContent).toBe("Payout already claimed");
    expect(document.body.textContent).not.toMatch(/SECRET|rpc\.example|0x177c/);
    expect(button("Claim 25.333333 test USDC")!.disabled).toBe(false);
  });
});

describe("FinishPanel: spectators' winnings", () => {
  // Markets of runners 0..3: 0 settled YES, 1 settled NO, 2 settled YES, 3 not settled.
  const pools = [
    poolFixture({ marketId: 500n, resolved: true, winner: "YES" }),
    poolFixture({ marketId: 501n, resolved: true, winner: "NO" }),
    poolFixture({ marketId: 502n, resolved: true, winner: "YES" }),
    poolFixture({ marketId: 503n }),
  ];
  const withMarkets = () => race({}, pools.map((pool) => ({ spectatorMarket: pool.market })));

  beforeEach(async () => {
    for (const pool of pools) await chain.putPool(pool);
  });

  it("offers Claim winnings only on a settled market where the wallet holds the side that won", async () => {
    asWallet(spectator);
    chain.putTokens(spectator, pools[0]!.yesMint, 5_000_000n); // settled YES, holds YES: wins
    chain.putTokens(spectator, pools[1]!.yesMint, 7_000_000n); // settled NO, holds YES: lost
    chain.putTokens(spectator, pools[3]!.yesMint, 3_000_000n); // not settled: nothing to claim yet
    render(<FinishPanel {...ctx(withMarkets())} />);
    expect(await screen.findByRole("heading", { name: "Your winnings" })).toBeTruthy();
    const claims = screen.getAllByRole("button", { name: /^Claim winnings/ });
    expect(claims.map((b) => b.getAttribute("aria-label"))).toEqual(["Claim winnings on runner 001"]);
    expect(screen.getByText("Runner 001: YES won, you hold 5 YES")).toBeTruthy();
  });

  it("offers it for NO tokens on a market that settled NO", async () => {
    asWallet(spectator);
    chain.putTokens(spectator, pools[1]!.noMint, 2_500_000n);
    render(<FinishPanel {...ctx(withMarkets())} />);
    expect(await screen.findByRole("button", { name: "Claim winnings on runner 002" })).toBeTruthy();
    expect(screen.getByText("Runner 002: NO won, you hold 2.5 NO")).toBeTruthy();
  });

  it("offers nothing to a wallet with no winning position, or without a wallet", async () => {
    asWallet(spectator);
    chain.putTokens(spectator, pools[0]!.noMint, 9_000_000n); // the losing side of a market that settled YES
    const { unmount } = render(<FinishPanel {...ctx(withMarkets())} />);
    await waitFor(() => expect(chain.getMultipleAccountsInfo).toHaveBeenCalled());
    await screen.findByRole("heading", { name: "Race finished" });
    expect(screen.queryByRole("button", { name: /Claim winnings/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Your winnings" })).toBeNull();
    unmount();
    asWallet(null);
    render(<FinishPanel {...ctx(withMarkets())} />);
    await waitFor(() => expect(chain.getMultipleAccountsInfo).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /Claim winnings/ })).toBeNull();
  });

  it("claims through pm-AMM with the wallet's YES and NO accounts in place", async () => {
    asWallet(spectator);
    chain.putTokens(spectator, pools[0]!.yesMint, 5_000_000n);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<FinishPanel {...ctx(withMarkets())} />);
    fireEvent.click(await screen.findByRole("button", { name: "Claim winnings on runner 001" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = sentIxs();
    expect(ixs.slice(0, 2).map((ix) => ix.keys[1]!.pubkey.toBase58())).toEqual([
      ataOf(spectator, pools[0]!.yesMint).toBase58(),
      ataOf(spectator, pools[0]!.noMint).toBase58(),
    ]);
    const claim = ixs[2]!;
    expect(claim.programId.equals(PM_AMM_PROGRAM_ID)).toBe(true);
    expect(decodePm(claim).name).toBe("claimWinnings");
    expect(claim.keys.find((k) => k.isSigner)?.pubkey.equals(spectator)).toBe(true);
    expect(claim.keys.some((k) => k.pubkey.equals(pools[0]!.market))).toBe(true);
    expect(claim.keys.some((k) => k.pubkey.equals(ataOf(spectator)))).toBe(true);
  });
});

describe("FinishPanel: the host's buttons", () => {
  const creator = key();
  const hosted = (over: Partial<LeagueView> = {}) => race({ creator, ...over });

  it("shows Claim fee and Sweep to the league's creator", async () => {
    asWallet(creator);
    chain.putAccount(AUTHORITY, Buffer.alloc(0), 300_000_000);
    chain.putAccount(ataOf(AUTHORITY), tokenAccountData(1_500_000n), 2_039_280);
    render(<FinishPanel {...ctx(hosted())} />);
    expect(screen.getByText("Host fee: 2 test USDC")).toBeTruthy();
    expect(button("Claim fee")).not.toBeNull();
    expect(await screen.findByText("Market fees: 1.5 test USDC and 0.3000 SOL")).toBeTruthy();
    expect(button("Sweep")).not.toBeNull();
  });

  it("shows neither to anyone else, survivors and spectators included", async () => {
    for (const wallet of [first, spectator, null]) {
      asWallet(wallet);
      const { unmount } = render(<FinishPanel {...ctx(hosted())} />);
      await screen.findByRole("heading", { name: "Race finished" });
      expect(button("Claim fee")).toBeNull();
      expect(button("Sweep")).toBeNull();
      expect(screen.queryByRole("heading", { name: "Host" })).toBeNull();
      unmount();
    }
    // and nobody but the creator makes the app read the market authority's account at all
    expect(chain.getMultipleAccountsInfo.mock.calls.filter(([keys]) => (keys as PublicKey[]).some((k) => k.equals(AUTHORITY)))).toHaveLength(0);
  });

  it("claims the fee with an account for it to land in, then the program's claim_creator_fee", async () => {
    asWallet(creator);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<FinishPanel {...ctx(hosted())} />);
    fireEvent.click(button("Claim fee")!);
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = sentIxs();
    expect(ixs).toHaveLength(2);
    expect(ixs[0]!.keys[1]!.pubkey.equals(ataOf(creator))).toBe(true);
    expect(decodePerp(ixs[1]!).name).toBe("claimCreatorFee");
    expect(ixs[1]!.keys.find((k) => k.isSigner)?.pubkey.equals(creator)).toBe(true);
    expect(await screen.findByText("You claimed the host fee of 2 test USDC.")).toBeTruthy();
    expect(button("Claim fee")).toBeNull();
  });

  it("does not offer the fee again once it was claimed, or when the race had none", () => {
    asWallet(creator);
    const { unmount } = render(<FinishPanel {...ctx(hosted({ creatorFeeClaimed: true }))} />);
    expect(button("Claim fee")).toBeNull();
    expect(screen.getByText("You claimed the host fee of 2 test USDC.")).toBeTruthy();
    unmount();
    render(<FinishPanel {...ctx(hosted({ creatorFeeBps: 0 }))} />);
    expect(button("Claim fee")).toBeNull();
    expect(screen.getByText("This race has no host fee.")).toBeTruthy();
  });

  it("sweeps the market authority's fees and SOL, naming its token account as the source", async () => {
    asWallet(creator);
    chain.putAccount(AUTHORITY, Buffer.alloc(0), 300_000_000);
    chain.putAccount(ataOf(AUTHORITY), tokenAccountData(1_500_000n), 2_039_280);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<FinishPanel {...ctx(hosted())} />);
    fireEvent.click(await screen.findByRole("button", { name: "Sweep" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = sentIxs();
    expect(ixs[0]!.keys[1]!.pubkey.equals(ataOf(creator))).toBe(true);
    const sweep = ixs[1]!;
    expect(decodePerp(sweep).name).toBe("sweepMarketAuthority");
    expect(sweep.keys.find((k) => k.isSigner)?.pubkey.equals(creator)).toBe(true);
    expect(sweep.keys.some((k) => k.pubkey.equals(AUTHORITY))).toBe(true);
    expect(sweep.keys.some((k) => k.pubkey.equals(ataOf(AUTHORITY)))).toBe(true);
    expect(await screen.findByText("You swept the market fees.")).toBeTruthy();
  });

  it("sweeps only the SOL when the authority never received a fee (no token account)", async () => {
    asWallet(creator);
    chain.putAccount(AUTHORITY, Buffer.alloc(0), 300_000_000);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<FinishPanel {...ctx(hosted())} />);
    expect(await screen.findByText("Market fees: 0 test USDC and 0.3000 SOL")).toBeTruthy();
    fireEvent.click(button("Sweep")!);
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    expect(sentIxs()[1]!.keys.some((k) => k.pubkey.equals(ataOf(AUTHORITY)))).toBe(false);
  });

  it("offers no sweep when there is nothing in the market authority", async () => {
    asWallet(creator);
    render(<FinishPanel {...ctx(hosted())} />);
    expect(await screen.findByText("Nothing left to sweep from the markets.")).toBeTruthy();
    expect(button("Sweep")).toBeNull();
  });

  it("shows a failed host transaction as plain copy next to the button", async () => {
    asWallet(creator);
    h.sendTx.mockRejectedValue(new Error("fetch failed for https://rpc.example/?api-key=SECRET"));
    render(<FinishPanel {...ctx(hosted())} />);
    fireEvent.click(button("Claim fee")!);
    expect((await screen.findByRole("alert")).textContent).toBe("Something went wrong, try again");
    expect(document.body.textContent).not.toMatch(/SECRET|rpc\.example/);
  });
});

describe("the finish panel and the markets on the league page", () => {
  const view = (league: LeagueView) => (
    <RaceView address={ADDRESS} league={league} marks={null} prices={null} clock={clock} funds={h.funds} onChanged={vi.fn()} />
  );

  it("are the slots RaceView fills", () => {
    expect(RACE_SLOTS.markets).toBe(SurvivalMarkets);
    expect(RACE_SLOTS.finish).toBe(FinishPanel);
  });

  it("show the finish panel above the markets on a finished race, and only the markets before the start", async () => {
    const pool = poolFixture({ marketId: 600n, resolved: true, winner: "YES" });
    await chain.putPool(pool);
    const finished = race({}, [{ spectatorMarket: pool.market }]);
    const { unmount } = render(view(finished));
    const panel = await screen.findByRole("heading", { name: "Race finished" });
    const markets = screen.getByRole("heading", { name: "Bet on who survives" });
    expect(Boolean(panel.compareDocumentPosition(markets) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    await waitFor(() => expect(document.body.textContent).toMatch(/Settled YES: survived/));
    unmount();

    const open = poolFixture({ marketId: 601n });
    await chain.putPool(open);
    const registration = leagueView({ status: "REGISTRATION", startTs: NOW + 500, stageStartTs: 0, checkpointsDone: 0 }, [{ spectatorMarket: open.market }]);
    render(view(registration));
    expect(await screen.findByRole("heading", { name: "Bet on who survives" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Race finished" })).toBeNull();
  });

  it("show neither on a cancelled race", async () => {
    render(view(leagueView({ status: "CANCELLED" }, [{}])));
    expect(await screen.findByText(/This race was cancelled/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Bet on who survives" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Race finished" })).toBeNull();
  });

  it("read the pools once between them", async () => {
    const pool = poolFixture({ marketId: 610n, resolved: true, winner: "YES" });
    await chain.putPool(pool);
    const l = race({}, [{ spectatorMarket: pool.market }]);
    render(
      <>
        <SurvivalMarkets {...ctx(l)} />
        <FinishPanel {...ctx(l)} />
      </>,
    );
    await waitFor(() => expect(document.body.textContent).toMatch(/Settled YES: survived/));
    expect(chain.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
  });
});
