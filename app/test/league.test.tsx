import { BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { MARKET_INDEX, marksE6, PERPATHON_IDL, PROGRAM_ID, type LeagueView, type Market, type ProUpdate, type SlotView } from "@perpathon/client";
import { parseProResponse } from "@perpathon/client/server";
import { Keypair, type PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { Buffer } from "node:buffer";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proBody } from "./pro-fixture";

// jsdom swaps in its own Uint8Array, which Buffer (and so web3.js and noble) does not extend: put Node's back so the real
// instruction builders and PDA derivations run in these tests.
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;

// ---- the world around the page: router, wallet, chain, balances, sending ----
const h = vi.hoisted(() => ({
  pk: "",
  setVisible: vi.fn(),
  wallet: { publicKey: null as PublicKey | null, signTransaction: undefined as unknown },
  now: 1_800_000_000,
  synced: true,
  league: null as LeagueView | null,
  marks: null as Record<"SOL" | "BTC" | "ETH", bigint> | null,
  prices: null as Record<"SOL" | "BTC" | "ETH", number> | null,
  notFound: false,
  loading: false,
  error: null as Error | null,
  refresh: vi.fn(async () => {}),
  funds: { usdc: 25_000_000n as bigint | null, usdcFailed: false, lamports: 1_000_000_000 as number | null, refresh: vi.fn(async () => {}) },
  sendTx: vi.fn(),
  sendPriced: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/league/x",
  useParams: () => ({ pk: h.pk }),
}));
vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => h.wallet,
  useConnection: () => ({ connection: { rpcEndpoint: "http://stub" } }),
}));
vi.mock("@solana/wallet-adapter-react-ui", () => ({ useWalletModal: () => ({ setVisible: h.setVisible }) }));
vi.mock("@/lib/hooks/useChainClock", () => ({
  useChainClock: () => ({ synced: h.synced, offsetMs: 0, nowMs: () => h.now * 1000, nowSecs: () => h.now }),
}));
vi.mock("@/components/league/slots", () => ({ RACE_SLOTS: {} })); // 6b fills the real slots; these tests drive them through props
// jsdom has no canvas: the real chart library draws on animation frames, after a test has ended, and throws ("Value is null"),
// which makes vitest exit 1 with every test green. What these tests need is that a chart is mounted, not what it draws.
vi.mock("lightweight-charts", () => {
  const series = { setData: vi.fn(), update: vi.fn(), createPriceLine: vi.fn(() => ({})), removePriceLine: vi.fn(), applyOptions: vi.fn() };
  const chart = { addSeries: vi.fn(() => series), timeScale: () => ({ fitContent: vi.fn() }), remove: vi.fn(), applyOptions: vi.fn() };
  return { createChart: vi.fn(() => chart), ColorType: { Solid: "solid" }, CandlestickSeries: {}, LineStyle: { Dashed: 2 } };
});
vi.mock("@/lib/hooks/useLeague", () => ({
  useLeague: () => ({ league: h.league, marks: h.marks, now: h.now, notFound: h.notFound, loading: h.loading, error: h.error, refresh: h.refresh }),
}));
vi.mock("@/lib/hooks/usePrices", () => ({
  usePrices: () => ({ update: null, prices: h.prices, marks: h.marks, error: null, loading: false, refresh: vi.fn() }),
}));
vi.mock("@/lib/hooks/useFunds", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hooks/useFunds")>()),
  useFunds: () => h.funds,
}));
vi.mock("@/lib/tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tx")>()),
  sendTx: h.sendTx,
  sendPriced: h.sendPriced,
}));

import LeaguePage from "@/app/league/[pk]/page";
import { CrankBar } from "@/components/league/CrankBar";
import { JoinPanel } from "@/components/league/JoinPanel";
import { Leaderboard } from "@/components/league/Leaderboard";
import { RaceView } from "@/components/league/RaceView";
import { TradeTicket } from "@/components/league/TradeTicket";
import { Positions } from "@/components/league/Positions";
import { YourRace } from "@/components/league/YourRace";
import type { FinishSlotProps, MarketsSlotProps } from "@/components/league/slots";
import type { ChainClock } from "@/lib/hooks/useChainClock";
import { rankSlots, type Marks } from "@/lib/race";
import { CRANK_MAX_AGE_US, UserFacingError } from "@/lib/tx";

// ---- fixtures ----
const E6 = 1_000_000n;
const NOW = h.now;
const MARKS: Marks = { SOL: 100n * E6, BTC: 50_000n * E6, ETH: 2_000n * E6 };
const PRICES = { SOL: 100, BTC: 50_000, ETH: 2_000 };
const UPDATE: ProUpdate = parseProResponse(proBody());
const coder = new BorshInstructionCoder(convertIdlToCamelCase(PERPATHON_IDL as unknown as Idl));

const clockNow = (): ChainClock => ({ synced: h.synced, offsetMs: 0, nowMs: () => h.now * 1000, nowSecs: () => h.now });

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

const chips = (n: number) => BigInt(Math.round(n * 1e6));

/** Slot 7 ("you", rank 8): SOL long 14.2 at $80 and BTC short 0.02 at $52,000, worth 10,500 chips at MARKS. */
function me(over: Partial<SlotView> = {}): SlotView {
  return slot(7, {
    cash: chips(10_176),
    stageNotional: chips(12_000),
    positions: { ...FLAT, SOL: { size: 14_200_000n, entry: 80n * E6 }, BTC: { size: -20_000n, entry: 52_000n * E6 } },
    ...over,
  });
}

/** 16 racers still alive in a race of 24: all active, equity 14,000 down to 6,500, "you" is slot 7. */
function liveRunners(over: Record<number, Partial<SlotView>> = {}): SlotView[] {
  return Array.from({ length: 24 }, (_, i) => {
    if (i >= 16) return slot(i, { status: "CUT", outAtCheckpoint: i < 19 ? 0 : 1, cash: chips(5_000) });
    if (i === 7) return me(over[i]);
    return slot(i, { cash: chips(14_000 - 500 * i), stageNotional: chips(12_000), ...over[i] });
  });
}

function leagueOf(over: Partial<LeagueView> = {}): LeagueView {
  const players = over.players ?? [];
  return {
    creator: Keypair.generate().publicKey,
    mint: Keypair.generate().publicKey,
    leagueId: 12n,
    buyIn: 10_000_000n,
    pot: BigInt(players.length) * 10_000_000n,
    totalFinalEquity: 0n,
    tradeCount: 0n,
    volumeNotional: 0n,
    lastPriceTsUs: 0n,
    startTs: NOW - 1500,
    checkpointInterval: 600,
    stageStartTs: NOW - 198, // the checkpoint is due in 402 s: 06:42
    cutBps: 2500,
    maxLeverage: 20,
    maintBps: 250,
    creatorFeeBps: 500,
    numCheckpoints: 4,
    checkpointsDone: 2,
    playerCount: players.length,
    status: "LIVE",
    creatorFeeClaimed: false,
    ...over,
    players,
  };
}

const liveLeague = (over: Partial<LeagueView> = {}, runners = liveRunners()) => leagueOf({ players: runners, ...over });
const DEADLINE = NOW + 402;

function registration(count = 14, over: Partial<LeagueView> = {}) {
  return leagueOf({
    status: "REGISTRATION",
    leagueId: 13n,
    startTs: NOW + 492,
    stageStartTs: 0,
    checkpointsDone: 0,
    players: Array.from({ length: count }, (_, i) => slot(i)),
    ...over,
  });
}

function finished(over: Partial<LeagueView> = {}) {
  const survivors = Array.from({ length: 5 }, (_, i) => slot(i, { status: "SURVIVOR", cash: chips(14_000 - 1_000 * i), finalEquity: chips(14_000 - 1_000 * i) }));
  const out = Array.from({ length: 19 }, (_, i) => slot(5 + i, { status: "CUT", outAtCheckpoint: i % 4, cash: chips(4_000) }));
  return leagueOf({ status: "FINISHED", checkpointsDone: 4, players: [...survivors, ...out], pot: 240_000_000n, ...over });
}

const asWallet = (s: SlotView | null) => {
  h.wallet = { publicKey: s ? s.owner : Keypair.generate().publicKey, signTransaction: vi.fn() };
};

const programIx = (ixs: TransactionInstruction[]) => ixs.find((ix) => ix.programId.equals(PROGRAM_ID))!;
type Decoded = { name: string; data: Record<string, { toString(): string } | number> };
const decode = (ix: TransactionInstruction) => coder.decode(ix.data) as unknown as Decoded;

/** What the page asked sendPriced to send: it runs the builder with a real Pro update, as sendPriced would. */
function capturePriced() {
  const sent: { ixs: TransactionInstruction[]; options: Record<string, unknown> }[] = [];
  h.sendPriced.mockImplementation(async (build: (u: ProUpdate) => TransactionInstruction[], options: Record<string, unknown>) => {
    sent.push({ ixs: build(UPDATE), options });
    return { signature: "sig", update: UPDATE };
  });
  return sent;
}

function defView(league: LeagueView | null, marks: Marks | null = MARKS) {
  h.league = league;
  h.marks = marks;
  h.prices = marks ? PRICES : null;
}

const dd = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

function props(league: LeagueView) {
  return { address: Keypair.generate().publicKey, league, marks: MARKS, prices: PRICES, clock: clockNow(), funds: h.funds, onChanged: vi.fn() };
}

beforeEach(() => {
  h.pk = Keypair.generate().publicKey.toBase58();
  h.setVisible.mockReset();
  h.sendTx.mockReset();
  h.sendPriced.mockReset();
  h.refresh.mockClear();
  h.funds.refresh.mockClear();
  h.funds.usdc = 25_000_000n;
  h.funds.usdcFailed = false;
  h.funds.lamports = 1_000_000_000;
  h.now = NOW;
  h.synced = true;
  h.notFound = false;
  h.loading = false;
  h.error = null;
  h.wallet = { publicKey: null, signTransaction: undefined };
  defView(null);
});

afterEach(() => vi.useRealTimers());

// ---------------------------------------------------------------------------
describe("league page: loading and missing", () => {
  it("says it is loading, then that the race cannot be found", () => {
    h.loading = true;
    const { rerender } = render(<LeaguePage />);
    expect(screen.getByText("Loading the race")).toBeInTheDocument();
    h.loading = false;
    h.notFound = true;
    rerender(<LeaguePage />);
    expect(screen.getByRole("heading", { name: "We could not find this race" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to all races" })).toHaveAttribute("href", "/");
  });

  it("keeps trying when the first read fails, without showing the error", () => {
    h.error = new Error("429 https://devnet.helius-rpc.com/?api-key=SECRET");
    render(<LeaguePage />);
    expect(screen.getByText("The race could not be loaded. We will keep trying.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/helius|SECRET/);
  });
});

describe("league page: LIVE", () => {
  beforeEach(() => {
    defView(liveLeague());
    asWallet(h.league!.players[7]);
  });

  it("shows the race name, status, terms and the runner's own bib", () => {
    render(<LeaguePage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sprint 0012");
    expect(screen.getByText("Live, checkpoint 3 of 4")).toBeInTheDocument();
    expect(screen.getByText(/10-minute stages\. At every checkpoint the bottom quarter is out\./)).toBeInTheDocument();
    expect(dd("Buy-in")).toBe("10 mUSDC");
    expect(dd("Pot")).toBe("240 mUSDC");
    expect(dd("Still racing")).toBe("16 of 24");
    expect(dd("Your bib")).toBe("008");
  });

  it("counts down to the next checkpoint on the chain clock and says how many runners it will cut", () => {
    render(<LeaguePage />);
    const timer = screen.getByRole("timer");
    expect(timer).toHaveAccessibleName("Checkpoint 3 in 6 minutes 42 seconds");
    expect(timer).toHaveTextContent("06:42");
    expect(screen.getByText("Checkpoint 3 in")).toBeInTheDocument();
    expect(screen.getByText("4 runners will be cut")).toBeInTheDocument();
  });

  it("draws the course with the runners left at each checkpoint", () => {
    render(<LeaguePage />);
    const course = screen.getByRole("region", { name: "Course" });
    const stops = within(course).getAllByRole("listitem");
    expect(stops.map((s) => s.textContent)).toEqual([
      "Start24 runners",
      "Checkpoint 121 left",
      "Checkpoint 216 left",
      "Checkpoint 3in 06:42",
      "FinishPot splits",
    ]);
    expect(stops[3]).toHaveAttribute("aria-current", "step");
  });

  it("lists the runners in the program's order with the cut line before rank 13 of 16", () => {
    render(<LeaguePage />);
    const table = screen.getByRole("table", { name: "Leaderboard" });
    const rows = within(table).getAllByRole("row").slice(1); // minus the header
    const line = rows.findIndex((r) => /Cut line/.test(r.textContent ?? ""));
    expect(rows).toHaveLength(17); // 16 ranked rows and the line; the 8 who are out stay folded
    expect(line).toBe(12);
    const rank = (row: HTMLElement) => within(row).getAllByRole("cell")[0].textContent;
    expect(rank(rows[line - 1])).toBe("12");
    expect(rank(rows[line + 1])).toBe("13");
    expect(rows[line]).toHaveTextContent("Cut line. Below it at 06:42, you are out.");
    expect(screen.queryAllByRole("separator")).toHaveLength(0); // the line is a table row, not a stray separator
  });

  it("renders rankSlots as it is, not sorted again on the client", () => {
    // Idle runners sit below the cut line even with the most chips; the leaderboard must keep the program's order.
    const runners = liveRunners({ 0: { stageNotional: 0n } }); // the leader has not traded: idle
    const league = liveLeague({}, runners);
    defView(league);
    render(<LeaguePage />);
    const expected = rankSlots(league, MARKS)
      .filter((r) => r.status !== "out")
      .map((r) => r.bib);
    const table = screen.getByRole("table", { name: "Leaderboard" });
    const bibs = within(table)
      .getAllByRole("row")
      .slice(1)
      .filter((r) => !/Cut line/.test(r.textContent ?? ""))
      .map((r) => within(r).getAllByRole("cell")[1].textContent);
    expect(bibs).toEqual(expected);
    expect(bibs[0]).toBe("002"); // slot 0 (bib 001) has the most chips but is idle: it sits just below the cut line, not first
    expect(bibs[11]).toBe("001");
  });

  it("highlights the runner's own row, shows statuses and the stage volume", () => {
    render(<LeaguePage />);
    const table = screen.getByRole("table", { name: "Leaderboard" });
    const mine = within(table).getByRole("row", { name: /008/ });
    expect(mine).toHaveTextContent("(you)");
    expect(mine).toHaveAttribute("aria-current", "true");
    expect(mine).toHaveTextContent("10,500");
    expect(mine).toHaveTextContent("Safe");
    const below = within(table).getByRole("row", { name: /016/ });
    expect(below).toHaveTextContent("Below the cut");
    expect(within(table).getAllByText(/Safe/)).toHaveLength(12);
  });

  it("says how much more an idle runner must trade", () => {
    const runners = liveRunners({ 3: { stageNotional: chips(6_200) } });
    defView(liveLeague({}, runners));
    render(<LeaguePage />);
    const table = screen.getByRole("table", { name: "Leaderboard" });
    expect(within(table).getByRole("row", { name: /004/ })).toHaveTextContent("Trade 3,800 more");
  });

  it("folds away the runners who are out, until asked", () => {
    render(<LeaguePage />);
    const table = screen.getByRole("table", { name: "Leaderboard" });
    expect(within(table).queryByRole("row", { name: /020/ })).not.toBeInTheDocument();
    expect(screen.getByText("8 runners are already out.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show them" }));
    const out = within(table).getByRole("row", { name: /020/ });
    expect(out).toHaveTextContent("Cut at checkpoint 2");
    expect(within(out).getAllByRole("cell")[0]).toHaveTextContent("–");
    fireEvent.click(screen.getByRole("button", { name: "Hide them" }));
    expect(within(table).queryByRole("row", { name: /020/ })).not.toBeInTheDocument();
  });

  it("keeps the leaderboard reachable by keyboard when it scrolls sideways", () => {
    render(<LeaguePage />);
    const scroller = screen.getByRole("region", { name: "Leaderboard table" });
    expect(scroller).toHaveAttribute("tabindex", "0");
    expect(scroller).toContainElement(screen.getByRole("table", { name: "Leaderboard" }));
  });

  it("puts the clock and the runner's status first, then the trade ticket, then the leaderboard (phone order)", () => {
    render(<LeaguePage />);
    const timer = screen.getByRole("timer");
    const yours = screen.getByRole("heading", { name: "Your race" });
    const trade = screen.getByRole("heading", { name: "Trade" });
    const board = screen.getByRole("heading", { name: "Leaderboard" });
    expect(follows(timer, yours)).toBe(true);
    expect(follows(yours, trade)).toBe(true);
    expect(follows(trade, board)).toBe(true);
    // the open positions sit right above the leaderboard, after the ticket
    const positions = screen.getByRole("heading", { name: "Positions" });
    expect(follows(trade, positions)).toBe(true);
    expect(follows(positions, board)).toBe(true);
  });

  it("shows the runner's rank, chips and positions, and no join panel", () => {
    render(<LeaguePage />);
    const yours = screen.getByRole("region", { name: "Your race" });
    expect(yours).toHaveTextContent("Rank 8 of 16, 10,500 chips");
    const positions = screen.getByRole("region", { name: "Positions" });
    const [, sol, btc] = within(positions).getAllByRole("row");
    expect(sol).toHaveTextContent("SOL");
    expect(sol).toHaveTextContent("+284.0");
    expect(btc).toHaveTextContent("BTC");
    expect(btc).toHaveTextContent("+40.0");
    expect(screen.queryByRole("button", { name: /^Join for/ })).not.toBeInTheDocument();
  });

  it("offers no trade ticket to a spectator, and says why", () => {
    asWallet(null);
    render(<LeaguePage />);
    expect(screen.getByText("You are watching this race. Only runners can trade.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open (long|short)/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your race" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Positions" })).not.toBeInTheDocument();
  });

  it("tells a runner who is out that they are out", () => {
    const runners = liveRunners();
    runners[7] = { ...runners[7], status: "CUT", outAtCheckpoint: 1, positions: FLAT, cash: chips(9_000) };
    defView(liveLeague({}, runners));
    asWallet(h.league!.players[7]);
    render(<LeaguePage />);
    expect(screen.getByText("You are out of this race. Watch it to the end.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open (long|short)/ })).not.toBeInTheDocument();
  });

  it("waits for prices before it ranks a live race", () => {
    defView(liveLeague(), null);
    render(<LeaguePage />);
    expect(screen.getByText("Waiting for prices")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Leaderboard" })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
describe("league page: the checkpoint crank is judged on the chain clock", () => {
  beforeEach(() => {
    defView(liveLeague());
    asWallet(h.league!.players[7]);
  });

  it("is absent before the deadline and present at it", () => {
    h.now = DEADLINE - 1;
    const { rerender } = render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: "Run checkpoint" })).not.toBeInTheDocument();
    h.now = DEADLINE;
    rerender(<LeaguePage />);
    expect(screen.getByRole("button", { name: "Run checkpoint" })).toBeInTheDocument();
    expect(screen.getByRole("timer")).toHaveTextContent("00:00");
    expect(screen.getByText("Checkpoint 3 is due")).toBeInTheDocument();
  });

  it("ignores Date.now: a local clock far past the deadline shows nothing while the chain is early", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((DEADLINE + 86_400) * 1000);
    h.now = DEADLINE - 30;
    const { unmount } = render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: "Run checkpoint" })).not.toBeInTheDocument();
    unmount();
    vi.setSystemTime((DEADLINE - 86_400) * 1000); // a local clock far behind, the chain past the deadline
    h.now = DEADLINE + 5;
    render(<LeaguePage />);
    expect(screen.getByRole("button", { name: "Run checkpoint" })).toBeInTheDocument();
  });

  it("waits for the clock to be read once before it offers the crank", () => {
    h.now = DEADLINE + 5;
    h.synced = false;
    render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: "Run checkpoint" })).not.toBeInTheDocument();
  });

  it("runs the checkpoint with a 5 s price window, two retries and the deadline as the earliest price", async () => {
    h.now = DEADLINE + 3;
    const sent = capturePriced();
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Run checkpoint" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const { ixs, options } = sent[0];
    expect(options).toMatchObject({ retries: 2, maxAgeUs: CRANK_MAX_AGE_US, notBeforeUs: BigInt(DEADLINE) * 1_000_000n });
    expect((options.clock as ChainClock).nowSecs()).toBe(DEADLINE + 3);
    expect(decode(programIx(ixs)).name).toBe("runCheckpoint");
    expect(ixs).toHaveLength(2); // the verify instruction and run_checkpoint: nothing else
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
  });

  it("shows a friendly message when the crank fails, never the raw error", async () => {
    h.now = DEADLINE + 3;
    h.sendPriced.mockRejectedValue(new Error("Simulation failed https://devnet.helius-rpc.com/?api-key=SECRET"));
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Run checkpoint" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong, try again");
    expect(document.body.textContent).not.toMatch(/helius|SECRET|Simulation/);
  });

  it("asks for a wallet first when none is connected", () => {
    h.now = DEADLINE + 3;
    asWallet(null);
    h.wallet = { publicKey: null, signTransaction: undefined };
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet to run it" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    expect(h.sendPriced).not.toHaveBeenCalled();
  });
});

describe("liquidation cranks", () => {
  /** Slot 15 holds 1,000 SOL on 2,000 chips: equity 2,000 against 100,000 of notional is under the 2.5% maintenance margin. */
  const underwater = {
    15: { cash: chips(2_000), positions: { ...FLAT, SOL: { size: 1_000n * E6, entry: 100n * E6 } } },
  };

  it("offers Liquidate for a liquidatable runner and for nobody else", () => {
    defView(liveLeague({}, liveRunners(underwater)));
    asWallet(null);
    render(<LeaguePage />);
    const buttons = screen.getAllByRole("button", { name: /^Liquidate/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName("Liquidate 016");
    // The leaderboard still lists the runner, in the program's order, as liquidatable
    const table = screen.getByRole("table", { name: "Leaderboard" });
    expect(within(table).getByRole("row", { name: /016/ })).toHaveTextContent("Can be liquidated");
  });

  it("shows no Liquidate button when nobody is under the margin", () => {
    defView(liveLeague());
    render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: /^Liquidate/ })).not.toBeInTheDocument();
  });

  it("liquidates that slot with a 5 s price window and two retries", async () => {
    defView(liveLeague({}, liveRunners(underwater)));
    asWallet(null);
    const sent = capturePriced();
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Liquidate 016" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].options).toMatchObject({ retries: 2, maxAgeUs: CRANK_MAX_AGE_US });
    const decoded = decode(programIx(sent[0].ixs));
    expect(decoded.name).toBe("liquidate");
    expect(decoded.data.slot).toBe(15);
  });

  it("never offers a liquidation outside a live race", () => {
    defView(finished({}));
    render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: /^Liquidate/ })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
describe("league page: REGISTRATION", () => {
  beforeEach(() => {
    defView(registration());
    asWallet(null);
  });

  it("counts down to the start and lists who has joined", () => {
    render(<LeaguePage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sprint 0013");
    expect(screen.getByText("Starts in 08:12")).toBeInTheDocument(); // the status label
    expect(screen.getByRole("timer")).toHaveAccessibleName("Race starts in 8 minutes 12 seconds");
    expect(dd("Runners")).toBe("14 of 48");
    const table = screen.getByRole("table", { name: "Registered runners" });
    expect(within(table).getAllByRole("row")).toHaveLength(1 + 14);
    expect(screen.queryByRole("heading", { name: "Trade" })).not.toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Leaderboard" })).not.toBeInTheDocument();
  });

  it("shows the price chart, so prices can be watched before the start", () => {
    const { container } = render(<LeaguePage />);
    expect(screen.getByRole("img", { name: "SOL price chart" })).toBeInTheDocument();
    expect(container.querySelector("main")).toHaveClass("with-chart");
  });

  it("puts the join panel before the chart in the page, so a phone sees Join first", () => {
    const { container } = render(<LeaguePage />);
    const join = container.querySelector(".area-primary")!;
    const chart = container.querySelector(".area-chart")!;
    expect(join.compareDocumentPosition(chart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers the join button to a wallet that can afford it", () => {
    h.wallet = { publicKey: Keypair.generate().publicKey, signTransaction: vi.fn() };
    render(<LeaguePage />);
    expect(screen.getByRole("button", { name: "Join for 10 mUSDC" })).toBeEnabled();
  });

  it("shows Start the race only once the start time has passed on the chain clock", () => {
    h.now = h.league!.startTs - 1;
    const { rerender } = render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: "Start the race" })).not.toBeInTheDocument();
    h.now = h.league!.startTs;
    rerender(<LeaguePage />);
    expect(screen.getByRole("button", { name: "Start the race" })).toBeInTheDocument();
    expect(screen.getByText("Registration is closed")).toBeInTheDocument();
  });

  it("sends start_league unpriced", async () => {
    h.now = h.league!.startTs + 4;
    h.sendTx.mockResolvedValue({ signature: "sig" });
    h.wallet = { publicKey: Keypair.generate().publicKey, signTransaction: vi.fn() };
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Start the race" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = h.sendTx.mock.calls[0][0] as TransactionInstruction[];
    expect(decode(ixs[0]).name).toBe("startLeague");
    expect(h.sendPriced).not.toHaveBeenCalled();
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
  });
});

describe("JoinPanel", () => {
  const base = () => ({ address: Keypair.generate().publicKey, league: registration(), nowSecs: NOW, funds: h.funds, onJoined: vi.fn() });

  it("asks a visitor to connect a wallet", () => {
    render(<JoinPanel {...base()} />);
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet to join" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
  });

  it("waits for the balance, then points to mUSDC when short", () => {
    asWallet(null);
    h.funds.usdc = null;
    const { rerender } = render(<JoinPanel {...base()} />);
    expect(screen.getByRole("button", { name: "Checking your balance" })).toBeDisabled();
    h.funds.usdc = 5_000_000n;
    rerender(<JoinPanel {...base()} />);
    expect(screen.getByRole("link", { name: "Get mUSDC first" })).toHaveAttribute("href", "/#get-started");
  });

  it("points to the SOL faucet when SOL is short", () => {
    asWallet(null);
    h.funds.lamports = 500_000;
    render(<JoinPanel {...base()} />);
    expect(screen.getByRole("link", { name: "Get devnet SOL first" })).toHaveAttribute("href", "https://faucet.solana.com");
  });

  it("joins with an unpriced join_league, then refreshes funds and the race", async () => {
    asWallet(null);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const p = base();
    render(<JoinPanel {...p} />);
    fireEvent.click(screen.getByRole("button", { name: "Join for 10 mUSDC" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = h.sendTx.mock.calls[0][0] as TransactionInstruction[];
    expect(decode(ixs[0]).name).toBe("joinLeague");
    expect(ixs[0].keys.some((k) => k.pubkey.equals(h.wallet.publicKey!) && k.isSigner)).toBe(true);
    await waitFor(() => expect(p.onJoined).toHaveBeenCalled());
    expect(h.funds.refresh).toHaveBeenCalled();
    expect(screen.getByText("You are in this race")).toBeInTheDocument();
  });

  it("shows a failed join as friendly copy", async () => {
    asWallet(null);
    h.sendTx.mockRejectedValue(new UserFacingError("rejected", "You cancelled the request in your wallet"));
    render(<JoinPanel {...base()} />);
    fireEvent.click(screen.getByRole("button", { name: "Join for 10 mUSDC" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet");
    expect(screen.getByRole("button", { name: "Join for 10 mUSDC" })).toBeEnabled();
  });

  it("says so when the runner is already in", () => {
    const p = base();
    asWallet(p.league.players[3]);
    render(<JoinPanel {...p} />);
    expect(screen.getByText("You are in this race")).toBeInTheDocument();
    expect(screen.getByText(/Your bib is 004/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Join for/ })).not.toBeInTheDocument();
  });

  it("closes registration at the start time on the chain clock", () => {
    asWallet(null);
    const p = base();
    render(<JoinPanel {...p} nowSecs={p.league.startTs} />);
    expect(screen.getByText("Registration is closed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Join for/ })).not.toBeInTheDocument();
  });

  it("closes a full race", () => {
    asWallet(null);
    const league = registration(48);
    render(<JoinPanel {...base()} league={league} />);
    expect(screen.getByText("This race is full")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Join for/ })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
describe("league page: FINISHED and CANCELLED", () => {
  it("shows the header and the final leaderboard of a finished race, with no trading or cranks", () => {
    defView(finished());
    asWallet(null);
    render(<LeaguePage />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Sprint 0012");
    expect(screen.getByText("Finished")).toBeInTheDocument();
    expect(dd("Survivors")).toBe("5 of 24");
    const table = screen.getByRole("table", { name: "Leaderboard" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(24); // finished: everyone is listed, no line
    expect(rows[0]).toHaveTextContent("14,000");
    expect(rows[0]).toHaveTextContent("Survivor");
    expect(within(table).queryByText(/Cut line/)).not.toBeInTheDocument();
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Trade" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Run checkpoint|Start the race|Liquidate/ })).not.toBeInTheDocument();
  });

  it("has no price chart once the race is finished or cancelled", () => {
    defView(finished());
    asWallet(null);
    const view = render(<LeaguePage />);
    expect(screen.queryByRole("img", { name: /price chart/ })).not.toBeInTheDocument();
    expect(view.container.querySelector("main")).not.toHaveClass("with-chart");
    view.unmount();

    defView(registration(1, { status: "CANCELLED" }));
    const cancelled = render(<LeaguePage />);
    expect(screen.queryByRole("img", { name: /price chart/ })).not.toBeInTheDocument();
    expect(cancelled.container.querySelector("main")).not.toHaveClass("with-chart");
  });

  it("works without prices: a finished race does not depend on the marks", () => {
    defView(finished(), null);
    render(<LeaguePage />);
    expect(screen.getByRole("table", { name: "Leaderboard" })).toBeInTheDocument();
  });

  it("says the race was cancelled and where the buy-in is", () => {
    defView(registration(1, { status: "CANCELLED" }));
    asWallet(null);
    render(<LeaguePage />);
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.getByText("This race was cancelled.")).toBeInTheDocument();
    expect(screen.getByText("Claim your 10 mUSDC back.")).toBeInTheDocument();
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Trade" })).not.toBeInTheDocument();
  });

  it("refunds a runner with a claim instruction", async () => {
    const league = registration(2, { status: "CANCELLED" });
    defView(league);
    asWallet(league.players[1]);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Claim 10 mUSDC" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(1));
    const ixs = h.sendTx.mock.calls[0][0] as TransactionInstruction[];
    expect(decode(ixs[0]).name).toBe("claim");
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
  });

  it("does not offer a refund twice, to spectators, or without a wallet", () => {
    const league = registration(2, { status: "CANCELLED" });
    league.players[1] = { ...league.players[1], claimed: true };
    defView(league);
    asWallet(league.players[1]);
    const { rerender } = render(<LeaguePage />);
    expect(screen.queryByRole("button", { name: /^Claim/ })).not.toBeInTheDocument();
    expect(screen.getByText("You have already claimed your 10 mUSDC back.")).toBeInTheDocument();
    asWallet(null); // a wallet that never joined
    rerender(<LeaguePage />);
    expect(screen.queryByRole("button", { name: /^Claim/ })).not.toBeInTheDocument();
    expect(screen.getByText("You did not join this race, so there is nothing to claim.")).toBeInTheDocument();
    h.wallet = { publicKey: null, signTransaction: undefined };
    rerender(<LeaguePage />);
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet to claim" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
  });
});

// ---------------------------------------------------------------------------
describe("the slots 6b plugs into", () => {
  const Markets = vi.fn((p: MarketsSlotProps): ReactNode => <p>markets slot for {p.league.status}</p>);
  const Finish = vi.fn((p: FinishSlotProps): ReactNode => <p>finish slot for {p.league.status}</p>);
  const slots = { markets: Markets, finish: Finish };
  beforeEach(() => {
    Markets.mockClear();
    Finish.mockClear();
  });

  it("renders the markets slot in registration and live, with the race context", () => {
    const registering = registration();
    const view = render(<RaceView {...props(registering)} slots={slots} />);
    expect(screen.getByText("markets slot for REGISTRATION")).toBeInTheDocument();
    expect(Finish).not.toHaveBeenCalled();
    view.unmount();

    const live = liveLeague();
    const p = props(live);
    asWallet(live.players[7]);
    render(<RaceView {...p} slots={slots} />);
    expect(screen.getByText("markets slot for LIVE")).toBeInTheDocument();
    const ctx = Markets.mock.calls.at(-1)![0];
    expect(ctx.address).toBe(p.address);
    expect(ctx.league).toBe(live);
    expect(ctx.me).toBe(live.players[7]);
    expect(ctx.rows.map((r) => r.bib)).toEqual(rankSlots(live, MARKS).map((r) => r.bib));
    expect(ctx.nowSecs).toBe(NOW);
    expect(ctx.clock.nowSecs()).toBe(NOW);
    expect(ctx.funds).toBe(h.funds);
    expect(ctx.onChanged).toBe(p.onChanged);
    expect(Finish).not.toHaveBeenCalled();
  });

  it("renders the finish slot only for a finished race, next to the markets slot", () => {
    render(<RaceView {...props(finished())} slots={slots} />);
    expect(screen.getByText("finish slot for FINISHED")).toBeInTheDocument();
    expect(screen.getByText("markets slot for FINISHED")).toBeInTheDocument();
  });

  it("renders neither slot for a cancelled race", () => {
    render(<RaceView {...props(registration(1, { status: "CANCELLED" }))} slots={slots} />);
    expect(Markets).not.toHaveBeenCalled();
    expect(Finish).not.toHaveBeenCalled();
  });

  it("renders nothing in an empty slot (no placeholder text)", () => {
    render(<RaceView {...props(finished())} slots={{}} />);
    expect(document.body.textContent).not.toMatch(/slot|placeholder|coming soon/i);
  });
});

// ---------------------------------------------------------------------------
describe("TradeTicket", () => {
  const league = liveLeague();
  const mine = league.players[7];
  const fresh = slot(30, { stageNotional: chips(6_200) });
  const ticket = (s: SlotView | null = mine, over: Partial<Parameters<typeof TradeTicket>[0]> = {}) => {
    const p = { address: Keypair.generate().publicKey, league, slot: s, marks: MARKS as Marks | null, prices: PRICES as typeof PRICES | null, clock: clockNow(), onTraded: vi.fn(), initialLeverage: 1, ...over };
    return { p, ...render(<TradeTicket {...p} />) };
  };
  const amount = () => screen.getByLabelText("Margin in chips");
  const leverage = (x: number) => fireEvent.change(screen.getByLabelText("Leverage"), { target: { value: String(x) } });
  const type = (v: string) => fireEvent.change(amount(), { target: { value: v } });
  const submit = () => screen.getByRole("button", { name: /^(Open|Enter|Waiting)/ });

  beforeEach(() => asWallet(mine));

  it("offers SOL, BTC and ETH with live prices, and long or short", () => {
    ticket();
    const market = screen.getByRole("group", { name: "Market" });
    expect(within(market).getByRole("button", { name: "SOL $100.00" })).toHaveAttribute("aria-pressed", "true");
    expect(within(market).getByRole("button", { name: "BTC $50,000" })).toHaveAttribute("aria-pressed", "false");
    expect(within(market).getByRole("button", { name: "ETH $2,000" })).toBeInTheDocument();
    const side = screen.getByRole("group", { name: "Direction" });
    expect(within(side).getByRole("button", { name: "Long" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(side).getByRole("button", { name: "Short" }));
    expect(within(side).getByRole("button", { name: "Short" })).toHaveAttribute("aria-pressed", "true");
  });

  it("holds a minimum of 100 chips and explains it", () => {
    ticket();
    expect(submit()).toBeDisabled();
    expect(submit()).toHaveTextContent("Enter an amount");
    expect(screen.queryByText("The minimum trade is 100 chips")).not.toBeInTheDocument();
    type("99");
    expect(screen.getByText("The minimum trade is 100 chips")).toBeInTheDocument();
    expect(amount()).toHaveAttribute("aria-invalid", "true");
    expect(amount()).toHaveAccessibleDescription("The minimum trade is 100 chips");
    expect(submit()).toBeDisabled();
    type("100");
    expect(screen.queryByText("The minimum trade is 100 chips")).not.toBeInTheDocument();
    expect(amount()).toHaveAttribute("aria-invalid", "false");
    expect(submit()).toBeEnabled();
    expect(submit()).toHaveAccessibleName("Open long, 100 chips");
  });

  it("rejects amounts that are not whole chips", () => {
    ticket();
    for (const v of ["abc", "1.5", "-200"]) {
      type(v);
      expect(screen.getByText("Use whole chips, like 1,000"), v).toBeInTheDocument();
      expect(submit()).toBeDisabled();
    }
  });

  it("previews leverage, liquidation price and fee of a 19x long", () => {
    ticket(fresh);
    leverage(20);
    type("9,500");
    const preview = screen.getByRole("group", { name: "Trade preview" });
    expect(within(preview).getByText("Leverage after trade").nextElementSibling).toHaveTextContent("19.2x");
    expect(within(preview).getByText("Liquidation price").nextElementSibling).toHaveTextContent("$97.22");
    expect(within(preview).getByText("Fee").nextElementSibling).toHaveTextContent("95.00 chips");
    expect(submit()).toHaveAccessibleName("Open long, 190,000 chips");
  });

  it("shows the preview for the runner's existing positions too", () => {
    ticket(mine);
    type("3,800");
    const preview = screen.getByRole("group", { name: "Trade preview" });
    // 52.2 SOL after the buy: 5,220 + 1,000 of BTC on 10,498.1 chips of equity
    expect(within(preview).getByText("Leverage after trade").nextElementSibling).toHaveTextContent("0.6x");
    expect(within(preview).getByText("Liquidation price").nextElementSibling).toHaveTextContent("None");
    expect(within(preview).getByText("Fee").nextElementSibling).toHaveTextContent("1.90 chips");
  });

  it("refuses a trade past the leverage limit", () => {
    ticket(fresh);
    leverage(20);
    type("12,500");
    expect(screen.getByText("That would take you above 20x leverage")).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  it("starts at 5x and turns the margin into a position", () => {
    ticket(fresh, { initialLeverage: undefined });
    expect(screen.getByLabelText("Leverage")).toHaveValue("5");
    type("2,000");
    const preview = screen.getByRole("group", { name: "Trade preview" });
    expect(within(preview).getByText("Position size").nextElementSibling).toHaveTextContent("10,000 chips");
    expect(submit()).toHaveAccessibleName("Open long, 10,000 chips");
  });

  it("shows the chips the runner has, has put to work and can still use, and fills the margin from a shortcut", () => {
    ticket(fresh);
    const chipsBox = screen.getByLabelText("Your chips");
    expect(within(chipsBox).getByText("Your chips").nextElementSibling).toHaveTextContent("10,000");
    expect(within(chipsBox).getByText("Free to trade").nextElementSibling).toHaveTextContent("10,000");
    fireEvent.click(screen.getByRole("button", { name: "50%" }));
    expect(amount()).toHaveValue("5000");
  });

  it("holds the margin to the chips that are free at the chosen leverage", () => {
    ticket(mine);
    type("9,000");
    expect(screen.getByText("Not enough free chips for that margin. Raise the leverage or use less")).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    leverage(5);
    expect(screen.queryByText(/Not enough free chips/)).not.toBeInTheDocument();
    expect(submit()).toBeEnabled();
  });

  it("says when a trade takes the runner's stage volume to 10,000", () => {
    ticket(fresh);
    type("3,800");
    expect(screen.getByText("This trade takes your stage volume to 10,000, so you count as active at checkpoint 3.")).toBeInTheDocument();
  });

  it("says how much is still missing when the trade is not enough", () => {
    ticket(fresh);
    type("1,000");
    expect(screen.getByText("After this trade you still need 2,800 more chips of trading this stage to count as active.")).toBeInTheDocument();
  });

  it("stays quiet about activity once the runner is already active", () => {
    ticket(mine);
    type("1,000");
    expect(screen.queryByText(/count as active|still need/)).not.toBeInTheDocument();
  });

  it("sends the trade through sendPriced with the default price window", async () => {
    const sent = capturePriced();
    const { p } = ticket(fresh);
    fireEvent.click(screen.getByRole("button", { name: "BTC $50,000" }));
    fireEvent.click(screen.getByRole("button", { name: "Short" }));
    type("5,000");
    fireEvent.click(screen.getByRole("button", { name: "Open short, 5,000 chips" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const { ixs, options } = sent[0];
    expect(options.clock).toBeDefined();
    expect(options.maxAgeUs).toBeUndefined(); // trades keep the 10 s window
    const decoded = decode(programIx(ixs));
    expect(decoded.name).toBe("trade");
    expect(decoded.data.marketIndex).toBe(MARKET_INDEX.BTC);
    // sized at the price that is actually used (the update's), rounded up: never under the 100-chip minimum
    const mark = marksE6(UPDATE).BTC;
    expect(decoded.data.sizeDelta.toString()).toBe((-((5_000n * E6 * E6 + mark - 1n) / mark)).toString());
    expect(ixs[1].keys.some((k) => k.pubkey.equals(p.address))).toBe(true);
    await waitFor(() => expect(p.onTraded).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("status")).toHaveTextContent("Trade confirmed");
    expect(amount()).toHaveValue("");
  });

  it("shows busy labels while sending and then friendly errors", async () => {
    h.sendPriced.mockRejectedValue(new UserFacingError("prices-moved", "Prices moved, try again"));
    const { p } = ticket(fresh);
    type("1,000");
    fireEvent.click(screen.getByRole("button", { name: "Open long, 1,000 chips" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Prices moved, try again");
    expect(p.onTraded).not.toHaveBeenCalled();
    expect(amount()).toHaveValue("1,000"); // kept, so they can try again
  });

  it("never shows a raw error", async () => {
    h.sendPriced.mockRejectedValue(new Error("RPC https://devnet.helius-rpc.com/?api-key=SECRET failed"));
    ticket(fresh);
    type("1,000");
    fireEvent.click(screen.getByRole("button", { name: "Open long, 1,000 chips" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong, try again");
    expect(document.body.textContent).not.toMatch(/helius|SECRET/);
  });

  it("asks a visitor to connect, tells a spectator they only watch, and waits for prices", () => {
    asWallet(null);
    h.wallet = { publicKey: null, signTransaction: undefined };
    const first = ticket(null);
    fireEvent.click(screen.getByRole("button", { name: "Connect a wallet to trade" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    first.unmount();

    asWallet(null);
    const second = ticket(null);
    expect(screen.getByText("You are watching this race. Only runners can trade.")).toBeInTheDocument();
    second.unmount();

    asWallet(mine);
    ticket(mine, { marks: null, prices: null });
    type("1,000");
    expect(submit()).toHaveTextContent("Waiting for prices");
    expect(submit()).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
describe("YourRace", () => {
  const league = liveLeague();
  const mine = league.players[7];
  const rows = rankSlots(league, MARKS);
  const view = (over: Partial<Parameters<typeof YourRace>[0]> = {}) =>
    render(<YourRace slot={mine} row={rows.find((r) => r.slot === 7)!} rankedCount={16} marks={MARKS} maintBps={league.maintBps} {...over} />);

  it("shows the bib, rank and chips, and leaves the positions to their own table", () => {
    view();
    expect(screen.getByRole("heading", { name: "Your race" })).toBeInTheDocument();
    expect(screen.getByText("008")).toBeInTheDocument();
    expect(screen.getByText("Rank 8 of 16, 10,500 chips")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Close/ })).not.toBeInTheDocument();
  });

  it("shows what the whole book is exposed to", () => {
    const held = liveLeague({}, liveRunners({ 7: { cash: chips(5_000), positions: { ...FLAT, SOL: { size: 100n * E6, entry: 100n * E6 } } } }));
    view({ slot: held.players[7], row: rankSlots(held, MARKS).find((r) => r.slot === 7)! });
    expect(screen.getByText(/^Exposure 10,000 chips, 2\.0x your chips/)).toBeInTheDocument();
    expect(screen.getByText(/Liquidated if your chips fall under 2\.5% of that\./)).toBeInTheDocument();
  });

  it("warns a runner who can be liquidated", () => {
    const risky = liveLeague({}, liveRunners({ 7: { cash: chips(-1_800) } }));
    view({ slot: risky.players[7], row: rankSlots(risky, MARKS).find((r) => r.slot === 7)! });
    expect(screen.getByText("You are under the margin. Anyone can liquidate you now.")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
describe("Positions", () => {
  const league = liveLeague();
  const mine = league.players[7];
  const view = (over: Partial<Parameters<typeof Positions>[0]> = {}) => {
    const p = {
      address: Keypair.generate().publicKey,
      slot: mine,
      marks: MARKS as Marks | null,
      maintBps: league.maintBps,
      clock: clockNow(),
      onChanged: vi.fn(),
      ...over,
    };
    return { p, ...render(<Positions {...p} />) };
  };
  const bodyRows = () => screen.getAllByRole("row").slice(1);
  beforeEach(() => asWallet(mine));

  it("is a table with one row per open position", () => {
    view();
    expect(screen.getAllByRole("columnheader").map((th) => th.textContent)).toEqual(["Market", "Size", "Open price", "Current / Liq. price", "PnL", "Action"]);
    const [sol, btc] = bodyRows();
    expect(bodyRows()).toHaveLength(2);
    expect(sol).toHaveTextContent(/SOL\s*Long/);
    expect(sol).toHaveTextContent("14.2 SOL");
    expect(sol).toHaveTextContent("1,420 chips");
    expect(sol).toHaveTextContent("$80.00");
    expect(sol).toHaveTextContent("+284.0");
    expect(btc).toHaveTextContent(/BTC\s*Short/);
    expect(btc).toHaveTextContent("0.02 BTC");
    expect(btc).toHaveTextContent("$52,000");
    expect(btc).toHaveTextContent("+40.0");
  });

  it("closes a long with a sell of the whole position, on the default price window", async () => {
    const sent = capturePriced();
    const { p } = view();
    fireEvent.click(screen.getByRole("button", { name: "Close SOL long" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const decoded = decode(programIx(sent[0].ixs));
    expect(decoded.name).toBe("trade");
    expect(decoded.data.marketIndex).toBe(MARKET_INDEX.SOL);
    expect(decoded.data.sizeDelta.toString()).toBe("-14200000");
    expect(sent[0].options.maxAgeUs).toBeUndefined();
    await waitFor(() => expect(p.onChanged).toHaveBeenCalled());
  });

  it("closes a short with a buy of the same size", async () => {
    const sent = capturePriced();
    view();
    fireEvent.click(screen.getByRole("button", { name: "Close BTC short" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(decode(programIx(sent[0].ixs)).data.sizeDelta.toString()).toBe("20000");
  });

  it("shows a failed close as friendly copy", async () => {
    h.sendPriced.mockRejectedValue(new UserFacingError("prices-unavailable", "Prices are unavailable, try again"));
    view();
    fireEvent.click(screen.getByRole("button", { name: "Close SOL long" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Prices are unavailable, try again");
  });

  it("says there are no open positions when flat", () => {
    view({ slot: slot(7, { cash: chips(10_500) }) });
    expect(screen.getByText("No open positions yet.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("shows the current price, the gain on the position, and how far away the liquidation price is", () => {
    // 100 SOL bought at 100 with 5,000 chips left. equity(p) = 5,000 + 100 (p - 100) falls to 2.5% of 100 p at p = 5,000 / 97.5
    const held = liveLeague({}, liveRunners({ 7: { cash: chips(5_000), positions: { ...FLAT, SOL: { size: 100n * E6, entry: 100n * E6 } } } }));
    view({ slot: held.players[7] });
    const [row] = bodyRows();
    expect(row).toHaveTextContent("$100.00");
    expect(row).toHaveTextContent("0.0%");
    expect(row).toHaveTextContent("$51.28");
    expect(row).toHaveTextContent("48.7% below");
  });

  it("shows a short's gain in its favour and its liquidation price above the market", () => {
    view();
    const [, short] = bodyRows();
    expect(short).toHaveTextContent("$50,000");
    expect(short).toHaveTextContent("+3.8%");
    expect(short).toHaveTextContent(/\$559,\d{3}/);
    expect(short).toHaveTextContent(/[\d,]+% above/);
  });

  it("says None when a position has no liquidation price (the chips cover even a fall to zero)", () => {
    view();
    const [long] = bodyRows();
    expect(long).toHaveTextContent("None");
  });
});

// ---------------------------------------------------------------------------
describe("CrankBar and Leaderboard on their own", () => {
  it("renders nothing when there is nothing to crank", () => {
    const league = liveLeague();
    const { container } = render(<CrankBar address={Keypair.generate().publicKey} league={league} rows={rankSlots(league, MARKS)} clock={clockNow()} onChanged={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("turns the due checkpoint into a crank with the speed warning", async () => {
    h.now = DEADLINE + 1;
    asWallet(null);
    const league = liveLeague();
    render(<CrankBar address={Keypair.generate().publicKey} league={league} rows={rankSlots(league, MARKS)} clock={clockNow()} onChanged={vi.fn()} />);
    expect(screen.getByText(/Approve right away/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run checkpoint" })).toBeEnabled();
  });

  it("marks the line only where rankSlots does", () => {
    const league = liveLeague({}, liveRunners({ 0: { stageNotional: 0n } }));
    const rows = rankSlots(league, MARKS);
    render(<Leaderboard rows={rows} league={league} me={null} nowSecs={NOW} />);
    expect(screen.getAllByText(/Cut line/)).toHaveLength(rows.filter((r) => r.cutBefore).length);
  });

  it("lists a registration with only the runner and their wallet", () => {
    const league = registration(3);
    render(<Leaderboard rows={rankSlots(league, MARKS)} league={league} me={league.players[1].owner} nowSecs={NOW} />);
    const table = screen.getByRole("table", { name: "Registered runners" });
    expect(within(table).getAllByRole("row")).toHaveLength(4);
    expect(within(table).getByRole("row", { name: /002/ })).toHaveTextContent("(you)");
    expect(within(table).queryByText(/Safe|Cut line|chips/)).not.toBeInTheDocument();
  });
});
