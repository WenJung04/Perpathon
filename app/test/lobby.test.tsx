import { BorshInstructionCoder, convertIdlToCamelCase, type Idl } from "@anchor-lang/core";
import { leaguePda, MINT, PERPATHON_IDL, type LeagueView, type SlotView } from "@perpathon/client";
import { Keypair, type PublicKey } from "@solana/web3.js";
import { Buffer } from "node:buffer";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom swaps in its own Uint8Array, which Buffer (and so web3.js and noble) does not extend: put Node's back so the real
// instruction builders and PDA derivations run in these tests.
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;

// ---- the world around the lobby: router, wallet, chain, balances, sending ----
const h = vi.hoisted(() => ({
  push: vi.fn(),
  setVisible: vi.fn(),
  wallet: { publicKey: null as PublicKey | null, signTransaction: undefined as unknown },
  usdc: null as bigint | null,
  lamports: null as number | null,
  refreshUsdc: vi.fn(async () => {}),
  refreshSol: vi.fn(async () => {}),
  now: 1_800_000_000,
  fetchAllLeagues: vi.fn(),
  sendTx: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push }),
  usePathname: () => "/",
}));
vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => h.wallet,
  useConnection: () => ({ connection: { rpcEndpoint: "http://stub" } }),
}));
vi.mock("@solana/wallet-adapter-react-ui", () => ({ useWalletModal: () => ({ setVisible: h.setVisible }) }));
vi.mock("@/lib/hooks/useProgram", () => ({ useProgram: () => ({}) }));
vi.mock("@/lib/hooks/useChainClock", () => ({
  useChainClock: () => ({ synced: true, offsetMs: 0, nowMs: () => h.now * 1000, nowSecs: () => h.now }),
}));
vi.mock("@/lib/hooks/useUsdcBalance", () => ({
  useUsdcBalance: () => ({ balance: h.usdc, loading: h.usdc === null && h.wallet.publicKey !== null, error: null, refresh: h.refreshUsdc }),
}));
vi.mock("@/lib/hooks/useSolBalance", () => ({
  useSolBalance: () => ({ lamports: h.lamports, loading: false, error: null, refresh: h.refreshSol }),
}));
// The market cards read prices and history over fetch; these tests count fetch calls (the faucet), so they get fixed numbers.
vi.mock("@/lib/hooks/useMarketStats", () => {
  const view = { price: 152.31, stats: { changePct: 2.4, high: 155.1, low: 148.2, points: [150, 151, 153] } };
  return { useMarketStats: () => ({ SOL: view, BTC: view, ETH: view }) };
});
vi.mock("@perpathon/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@perpathon/client")>()),
  fetchAllLeagues: h.fetchAllLeagues,
}));
vi.mock("@/lib/tx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tx")>()),
  sendTx: h.sendTx,
}));

import Home from "@/app/page";
import { CreateRaceDialog } from "@/components/lobby/CreateRaceDialog";
import { UserFacingError } from "@/lib/tx";

// ---- fixtures ----
const NOW = h.now;
const coder = new BorshInstructionCoder(convertIdlToCamelCase(PERPATHON_IDL as unknown as Idl));

type Num = { toString(): string } | number;
/** The create_league instruction's data, decoded with the committed IDL. */
function createParams(data: Buffer): Record<string, Num> {
  const decoded = coder.decode(data) as unknown as { name: string; data: { params: Record<string, Num> } };
  expect(decoded.name).toBe("createLeague");
  return decoded.data.params;
}

function slots(total: number, alive: number, status: SlotView["status"] = "ALIVE"): SlotView[] {
  return Array.from({ length: total }, (_, index) => ({
    index,
    owner: Keypair.generate().publicKey,
    spectatorMarket: null,
    cash: 10_000_000_000n,
    finalEquity: 0n,
    stageNotional: 0n,
    positions: { SOL: { size: 0n, entry: 0n }, BTC: { size: 0n, entry: 0n }, ETH: { size: 0n, entry: 0n } },
    status: index < alive ? status : "CUT",
    outAtCheckpoint: 0,
    claimed: false,
    joinIndex: index,
  }));
}

function league(over: Partial<LeagueView> & { id: bigint }): { address: PublicKey; league: LeagueView } {
  const { id, ...rest } = over;
  const players = rest.players ?? [];
  const value: LeagueView = {
    creator: Keypair.generate().publicKey,
    mint: MINT,
    leagueId: id,
    buyIn: 10_000_000n,
    pot: BigInt(players.length) * 10_000_000n,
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
    playerCount: players.length,
    status: "REGISTRATION",
    creatorFeeClaimed: false,
    ...rest,
    players,
  };
  return { address: Keypair.generate().publicKey, league: value };
}

const live = () => league({ id: 12n, status: "LIVE", startTs: NOW - 1300, checkpointsDone: 2, players: slots(24, 16), pot: 240_000_000n });
const starting = () => league({ id: 13n, startTs: NOW + 492, players: slots(14, 14) });
const marathon = () => league({ id: 2n, startTs: NOW + 86_400, checkpointInterval: 86_400, players: slots(6, 6) });
const finished = () =>
  league({ id: 11n, status: "FINISHED", startTs: NOW - 9000, checkpointsDone: 4, players: [...slots(5, 5, "SURVIVOR"), ...slots(25, 0)], pot: 300_000_000n });

function serve(...entries: ReturnType<typeof league>[]) {
  h.fetchAllLeagues.mockResolvedValue(entries);
}

function connect(usdc: bigint | null = 25_000_000n, lamports: number | null = 1_000_000_000) {
  h.wallet = { publicKey: Keypair.generate().publicKey, signTransaction: vi.fn() };
  h.usdc = usdc;
  h.lamports = lamports;
}

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  h.push.mockReset();
  h.setVisible.mockReset();
  h.sendTx.mockReset();
  h.refreshUsdc.mockClear();
  h.refreshSol.mockClear();
  h.fetchAllLeagues.mockReset();
  h.fetchAllLeagues.mockResolvedValue([]);
  h.wallet = { publicKey: null, signTransaction: undefined };
  h.usdc = null;
  h.lamports = null;
  vi.unstubAllGlobals();
});

// ---- the page ----
describe("lobby: hero and how it works", () => {
  it("shows the headline, the canvas copy and the four steps", async () => {
    render(<Home />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Outlast the market.");
    expect(screen.getByText(/Everyone gets the same 10,000 chips\. Trade SOL, BTC and ETH with up to 20x/)).toBeInTheDocument();
    const how = screen.getByRole("region", { name: "How a race works" });
    expect(within(how).getAllByRole("listitem")).toHaveLength(4);
    for (const title of ["Buy in", "Trade", "Make the cut", "Split the pot"]) {
      expect(within(how).getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(within(how).getByText(/Watching instead\?/)).toBeInTheDocument();
  });

  it("shows a card for each market", () => {
    render(<Home />);
    const markets = screen.getByRole("region", { name: "Markets" });
    expect(within(markets).getAllByRole("article").map((card) => card.getAttribute("aria-label"))).toEqual(["SOL/USD", "BTC/USD", "ETH/USD"]);
  });
});

describe("lobby: races table", () => {
  it("lists live, starting and finished races, each linking to its league page", async () => {
    const l = live();
    const s = starting();
    const m = marathon();
    const f = finished();
    serve(f, m, l, s); // deliberately out of order
    render(<Home />);

    const table = await screen.findByRole("table", { name: "Races" });
    await within(table).findByText("Live, checkpoint 3 of 4");
    const rows = within(table).getAllByRole("row").slice(1); // drop the header row
    expect(rows).toHaveLength(4);

    // live first, then the soonest start, then the later start, then finished
    expect(within(rows[0]!).getByRole("link", { name: "Sprint 0012" })).toHaveAttribute("href", `/league/${l.address.toBase58()}`);
    expect(within(rows[0]!).getByText("Live, checkpoint 3 of 4")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("16 of 24 left")).toBeInTheDocument();
    expect(within(rows[0]!).getByText("240 test USDC")).toBeInTheDocument();
    expect(within(rows[0]!).getByRole("link", { name: "Watch Sprint 0012" })).toHaveAttribute("href", `/league/${l.address.toBase58()}`);

    expect(within(rows[1]!).getByRole("link", { name: "Sprint 0013" })).toHaveAttribute("href", `/league/${s.address.toBase58()}`);
    expect(within(rows[1]!).getByText("Starts in 08:12")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("14 joined")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("140 test USDC")).toBeInTheDocument();
    expect(within(rows[1]!).getByRole("link", { name: "Join Sprint 0013" })).toBeInTheDocument();

    expect(within(rows[2]!).getByRole("link", { name: "Marathon 0002" })).toHaveAttribute("href", `/league/${m.address.toBase58()}`);
    expect(within(rows[2]!).getByText("Starts in 1d 00:00:00")).toBeInTheDocument();

    expect(within(rows[3]!).getByRole("link", { name: "Sprint 0011" })).toHaveAttribute("href", `/league/${f.address.toBase58()}`);
    expect(within(rows[3]!).getByText("Finished")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("5 survivors of 30")).toBeInTheDocument();
    expect(within(rows[3]!).getByRole("link", { name: "Results of Sprint 0011" })).toBeInTheDocument();
  });

  it("says a race is starting once registration has closed, and judges it by the chain clock", async () => {
    // The local clock says the start is far off; the chain clock (mocked) says it has passed.
    vi.spyOn(Date, "now").mockReturnValue((NOW - 86_400) * 1000);
    const closed = league({ id: 5n, startTs: NOW - 3, players: slots(3, 3) });
    serve(closed);
    render(<Home />);
    expect(await screen.findByText("Starting now")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Join Sprint 0005" })).not.toBeInTheDocument();
  });

  it("shows the empty state with a way to create the first race", async () => {
    render(<Home />);
    expect(await screen.findByText("No races yet. Create the first one.")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Races" })).not.toBeInTheDocument();
    const create = within(screen.getByRole("region", { name: "Races" })).getByRole("button", { name: "Create a race" });
    fireEvent.click(create);
    expect(screen.getByRole("dialog", { name: "Create a race" })).toBeInTheDocument();
  });

  it("explains a failed load without dumping the error", async () => {
    h.fetchAllLeagues.mockRejectedValue(new Error("403 https://devnet.helius-rpc.com/?api-key=SECRET"));
    render(<Home />);
    expect(await screen.findByText("Races could not be loaded. We will keep trying.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/helius|SECRET|403/);
  });
});

describe("lobby: next race card", () => {
  it("shows the nearest open race with its countdown and details", async () => {
    serve(marathon(), starting(), finished());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByText("08:12")).toBeInTheDocument();
    expect(within(card).getByText("14 of 48")).toBeInTheDocument();
    expect(within(card).getByText("10 test USDC")).toBeInTheDocument();
    expect(within(card).getByText("4, every 10 minutes")).toBeInTheDocument();
    expect(within(card).getByText("Up to 8 runners")).toBeInTheDocument();
  });

  it("counts down from the chain clock, not the local one", async () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByText("08:12")).toBeInTheDocument();
  });

  it("has a card for the empty case that offers to create a race", async () => {
    serve();
    render(<Home />);
    const card = await screen.findByRole("article", { name: "No race is open" });
    expect(within(card).getByText(/No race is open for entry right now/)).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Create a race" }));
    expect(screen.getByRole("dialog", { name: "Create a race" })).toBeInTheDocument();
  });

  it("with no wallet asks to connect, and opens the wallet modal", async () => {
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    fireEvent.click(within(card).getByRole("button", { name: "Connect a wallet to join" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    expect(h.sendTx).not.toHaveBeenCalled();
  });

  it("with no test USDC says to get test USDC first", async () => {
    connect(0n);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    const link = within(card).getByRole("link", { name: "Get test USDC first" });
    expect(link).toHaveAttribute("href", "#get-started");
    expect(within(card).queryByRole("button", { name: /Join for/ })).not.toBeInTheDocument();
  });

  it("with less test USDC than the buy-in also says to get test USDC first", async () => {
    connect(9_999_999n);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByRole("link", { name: "Get test USDC first" })).toBeInTheDocument();
  });

  it("with no SOL links to faucet.solana.com", async () => {
    connect(25_000_000n, 0);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    const link = within(card).getByRole("link", { name: /Get devnet SOL first/ });
    expect(link).toHaveAttribute("href", "https://faucet.solana.com");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(card).queryByRole("button", { name: /Join for/ })).not.toBeInTheDocument();
  });

  it("with neither test USDC nor SOL points at both", async () => {
    connect(0n, 0);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByRole("link", { name: "Get test USDC first" })).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Get devnet SOL" })).toHaveAttribute("href", "https://faucet.solana.com");
  });

  it("waits for the balance instead of guessing", async () => {
    connect(null, 1_000_000_000);
    serve(starting());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByRole("button", { name: "Checking your balance" })).toBeDisabled();
  });

  it("joins with an unpriced join_league transaction and then shows that you are in", async () => {
    connect();
    const s = starting();
    serve(s);
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    fireEvent.click(within(card).getByRole("button", { name: "Join for 10 test USDC" }));

    await within(card).findByText("You are in this race");
    expect(h.sendTx).toHaveBeenCalledTimes(1);
    const [ixs, options] = h.sendTx.mock.calls[0]!;
    expect(ixs).toHaveLength(1);
    const keys = ixs[0].keys.map((k: { pubkey: PublicKey }) => k.pubkey.toBase58());
    expect(keys).toContain(s.address.toBase58());
    expect(keys).toContain(h.wallet.publicKey!.toBase58());
    expect(coder.decode(ixs[0].data)?.name).toBe("joinLeague");
    expect(options.wallet).toBe(h.wallet);
    expect(within(card).getByRole("link", { name: "Watch the race" })).toHaveAttribute("href", `/league/${s.address.toBase58()}`);
    expect(h.refreshUsdc).toHaveBeenCalled();
  });

  it("shows the friendly message when joining fails", async () => {
    connect();
    serve(starting());
    h.sendTx.mockRejectedValue(new UserFacingError("program", "League is full"));
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    fireEvent.click(within(card).getByRole("button", { name: "Join for 10 test USDC" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent("League is full");
    expect(within(card).getByRole("button", { name: "Join for 10 test USDC" })).toBeEnabled();
  });

  it("does not offer a second join to a wallet that is already in", async () => {
    connect();
    const s = starting();
    s.league.players[0]!.owner = h.wallet.publicKey!;
    serve(s);
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(within(card).getByText("You are in this race")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /Join for/ })).not.toBeInTheDocument();
  });

  it("skips a full race for the next open one", async () => {
    const full = league({ id: 1n, startTs: NOW + 60, players: slots(48, 48) });
    serve(full, starting());
    render(<Home />);
    expect(await screen.findByRole("article", { name: "Next race: Sprint 0013" })).toBeInTheDocument();
  });
});

describe("lobby: race spotlight (no race is open)", () => {
  it("shows the live race instead of 'No race is open'", async () => {
    const run = live();
    serve(run, finished());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Live now: Sprint 0012" });
    expect(within(card).getByText("3 of 4")).toBeInTheDocument(); // checkpoint 3 of 4 is the next one
    expect(within(card).getByText("16 of 24")).toBeInTheDocument();
    expect(within(card).getByText("240 test USDC")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Watch the race" })).toHaveAttribute("href", `/league/${run.address.toBase58()}`);
    expect(screen.queryByRole("article", { name: "No race is open" })).not.toBeInTheDocument();
  });

  it("shows the finished race with the biggest pot, with its top stack and trades", async () => {
    const done = finished();
    done.league.players[0].finalEquity = 14_210_000_000n;
    done.league.tradeCount = 212n;
    serve(done);
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Finished race: Sprint 0011" });
    expect(within(card).getByText("5 of 30")).toBeInTheDocument();
    expect(within(card).getByText("14,210 chips")).toBeInTheDocument();
    expect(within(card).getByText("300 test USDC")).toBeInTheDocument();
    expect(within(card).getByText("212")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "See the results" })).toHaveAttribute("href", `/league/${done.address.toBase58()}`);
  });

  it("still offers to create a race", async () => {
    serve(live());
    render(<Home />);
    const card = await screen.findByRole("article", { name: "Live now: Sprint 0012" });
    fireEvent.click(within(card).getByRole("button", { name: "Create a race" }));
    expect(screen.getByRole("dialog", { name: "Create a race" })).toBeInTheDocument();
  });

  it("gives way to a race that is open to join", async () => {
    serve(live(), starting());
    render(<Home />);
    await screen.findByRole("article", { name: "Next race: Sprint 0013" });
    expect(screen.queryByRole("article", { name: /Live now/ })).not.toBeInTheDocument();
  });

  it("tells the visitor who is only watching that they can bet on who survives", async () => {
    serve();
    render(<Home />);
    expect(await screen.findByText(/Bet on who survives/)).toBeInTheDocument();
  });
});

describe("lobby: get started strip", () => {
  const stubFaucet = (response: { status: number; body: unknown }) => {
    const fetchMock = vi.fn(async () => ({ ok: response.status < 400, status: response.status, json: async () => response.body }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("is the target of the header's Get test USDC link and links to the SOL faucet", async () => {
    render(<Home />);
    const strip = screen.getByRole("region", { name: "Get started" });
    expect(strip).toHaveAttribute("id", "get-started");
    expect(within(strip).getByText(/Grab 1,000 test USDC and a little devnet SOL/)).toBeInTheDocument();
    const sol = within(strip).getByRole("link", { name: "Get devnet SOL" });
    expect(sol).toHaveAttribute("href", "https://faucet.solana.com");
    expect(sol).toHaveAttribute("target", "_blank");
  });

  it("asks a visitor without a wallet to connect one", async () => {
    const fetchMock = stubFaucet({ status: 200, body: { ok: true } });
    render(<Home />);
    fireEvent.click(within(screen.getByRole("region", { name: "Get started" })).getByRole("button", { name: "Connect a wallet to get test USDC" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the wallet to /api/faucet and refreshes the balance", async () => {
    connect();
    const fetchMock = stubFaucet({ status: 200, body: { ok: true } });
    render(<Home />);
    const strip = screen.getByRole("region", { name: "Get started" });
    fireEvent.click(within(strip).getByRole("button", { name: "Get test USDC" }));
    expect(await within(strip).findByRole("status")).toHaveTextContent("Test USDC is on its way");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/faucet");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ wallet: h.wallet.publicKey!.toBase58() });
    expect(h.refreshUsdc).toHaveBeenCalled();
  });

  it("shows the faucet's own answer when it refuses", async () => {
    connect();
    stubFaucet({ status: 429, body: { ok: false, error: "Try again in 52 minutes" } });
    render(<Home />);
    const strip = screen.getByRole("region", { name: "Get started" });
    fireEvent.click(within(strip).getByRole("button", { name: "Get test USDC" }));
    expect(await within(strip).findByRole("alert")).toHaveTextContent("Try again in 52 minutes");
  });

  it("says so when the faucet cannot be reached", async () => {
    connect();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    render(<Home />);
    const strip = screen.getByRole("region", { name: "Get started" });
    fireEvent.click(within(strip).getByRole("button", { name: "Get test USDC" }));
    expect(await within(strip).findByRole("alert")).toHaveTextContent("Could not reach the faucet, try again");
  });
});

// ---- the create-race flow ----
function openDialog() {
  fireEvent.click(screen.getAllByRole("button", { name: "Create a race" })[0]!);
  return screen.getByRole("dialog", { name: "Create a race" });
}

describe("CreateRaceDialog", () => {
  it("offers the Sprint and Marathon presets, Sprint first, with the fixed rules spelled out", () => {
    connect();
    render(<Home />);
    const dialog = openDialog();
    const sprint = within(dialog).getByRole("radio", { name: /Sprint/ });
    const marathon = within(dialog).getByRole("radio", { name: /Marathon/ });
    expect(sprint).toBeChecked();
    expect(marathon).not.toBeChecked();
    expect(within(dialog).getByText("4 checkpoints, one every 10 minutes")).toBeInTheDocument();
    expect(within(dialog).getByText("4 checkpoints, one every 24 hours")).toBeInTheDocument();
    for (const text of ["10 test USDC", "20x", "2.5%", "Bottom 25%", "5%", "0.32 SOL"]) {
      expect(within(dialog).getAllByText(text).length).toBeGreaterThan(0);
    }
  });

  it("sends create_league with the Sprint defaults, starts from the chain clock and opens the league page", async () => {
    connect();
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const randomSpy = vi.spyOn(globalThis.crypto, "getRandomValues");
    render(<Home />);
    const dialog = openDialog();
    fireEvent.change(within(dialog).getByLabelText("Start in (minutes)"), { target: { value: "15" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));

    await waitFor(() => expect(h.push).toHaveBeenCalledTimes(1));
    expect(randomSpy).toHaveBeenCalled();
    expect(h.sendTx).toHaveBeenCalledTimes(1);
    const [ixs, options] = h.sendTx.mock.calls[0]!;
    expect(ixs).toHaveLength(1);
    expect(options.wallet).toBe(h.wallet);
    // create_league needs more than the default compute budget (the client builder says about 300k)
    expect(options.before).toHaveLength(1);
    expect(options.before[0].programId.toBase58()).toBe("ComputeBudget111111111111111111111111111111");

    const p = createParams(ixs[0].data);
    expect(p.startTs.toString()).toBe(String(NOW + 15 * 60));
    expect(p.checkpointInterval.toString()).toBe("600");
    expect(p.numCheckpoints).toBe(4);
    expect(p.maxLeverage).toBe(20);
    expect(p.maintBps).toBe(250);
    expect(p.buyIn.toString()).toBe("10000000");
    expect(p.cutBps).toBe(2500);
    expect(p.creatorFeeBps).toBe(500);
    expect(p.marketBudgetLamports.toString()).toBe("320000000");

    const leagueId = BigInt(p.leagueId.toString());
    expect(h.push).toHaveBeenCalledWith(`/league/${leaguePda(h.wallet.publicKey!, leagueId).toBase58()}`);
  });

  it("creates a Marathon with a 24 hour interval", async () => {
    connect();
    h.sendTx.mockResolvedValue({ signature: "sig" });
    render(<Home />);
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("radio", { name: /Marathon/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));
    await waitFor(() => expect(h.sendTx).toHaveBeenCalled());
    const p = createParams(h.sendTx.mock.calls[0]![0][0].data);
    expect(p.checkpointInterval.toString()).toBe("86400");
    expect(p.numCheckpoints).toBe(4);
  });

  it("uses a different random league id each time", async () => {
    connect();
    h.sendTx.mockResolvedValue({ signature: "sig" });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { unmount } = render(<Home />);
      fireEvent.click(within(openDialog()).getByRole("button", { name: "Create race" }));
      await waitFor(() => expect(h.sendTx).toHaveBeenCalledTimes(i + 1));
      ids.push(createParams(h.sendTx.mock.calls[i]![0][0].data).leagueId!.toString());
      unmount();
    }
    expect(new Set(ids).size).toBe(3);
  });

  describe("validation", () => {
    const cases: [string, string, string][] = [
      ["empty", "", "Enter how many minutes until the race starts"],
      ["spaces only", "   ", "Enter how many minutes until the race starts"],
      ["a word", "soon", "Use a whole number of minutes"],
      ["a fraction", "2.5", "Use a whole number of minutes"],
      ["negative", "-5", "Use a whole number of minutes"],
      ["exponent", "1e3", "Use a whole number of minutes"],
      ["zero", "0", "Start at least 2 minutes from now, so runners have time to join"],
      ["one", "1", "Start at least 2 minutes from now, so runners have time to join"],
      ["just over a week", "10081", "Start within 7 days (10,080 minutes)"],
      ["huge", "99999999999999999999", "Start within 7 days (10,080 minutes)"],
    ];

    it.each(cases)("rejects %s with a message and sends nothing", (_name, value, message) => {
      connect();
      render(<Home />);
      const dialog = openDialog();
      const input = within(dialog).getByLabelText("Start in (minutes)");
      fireEvent.change(input, { target: { value } });
      expect(within(dialog).getByRole("alert")).toHaveTextContent(message);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input.getAttribute("aria-describedby")).toBe(within(dialog).getByRole("alert").id);
      fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));
      expect(h.sendTx).not.toHaveBeenCalled();
      expect(input).toHaveFocus();
    });

    it.each(["2", "10", "60", "10080", " 15 "])("accepts %s", (value) => {
      connect();
      render(<Home />);
      const dialog = openDialog();
      fireEvent.change(within(dialog).getByLabelText("Start in (minutes)"), { target: { value } });
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    });

    it("clears the message once the value is fixed", () => {
      connect();
      render(<Home />);
      const dialog = openDialog();
      const input = within(dialog).getByLabelText("Start in (minutes)");
      fireEvent.change(input, { target: { value: "0" } });
      expect(within(dialog).getByRole("alert")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "5" } });
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
      expect(input).not.toHaveAttribute("aria-invalid", "true");
    });
  });

  it("with no wallet asks to connect one", () => {
    render(<Home />);
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Connect a wallet to create" }));
    expect(h.setVisible).toHaveBeenCalledWith(true);
    expect(h.sendTx).not.toHaveBeenCalled();
  });

  it("will not send when the wallet cannot cover the account rent and market budget, and links to the SOL faucet", () => {
    connect(25_000_000n, 100_000_000);
    render(<Home />);
    const dialog = openDialog();
    expect(within(dialog).getByRole("button", { name: "Create race" })).toBeDisabled();
    expect(within(dialog).getByText(/about 0\.38 devnet SOL/)).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "Get devnet SOL" })).toHaveAttribute("href", "https://faucet.solana.com");
  });

  it("shows the friendly message when the wallet or the program says no", async () => {
    connect();
    h.sendTx.mockRejectedValue(new UserFacingError("rejected", "You cancelled the request in your wallet"));
    render(<Home />);
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet");
    expect(h.push).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Create race" })).toBeEnabled();
  });

  it("turns an unexpected error into the generic copy, never the raw text", async () => {
    connect();
    h.sendTx.mockRejectedValue(new Error("RPC https://devnet.helius-rpc.com/?api-key=SECRET exploded"));
    render(<Home />);
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Something went wrong, try again");
    expect(document.body.textContent).not.toMatch(/helius|SECRET|exploded/);
  });

  it("disables the buttons while the wallet and the network work, and shows progress", async () => {
    connect();
    let finish!: (v: { signature: string }) => void;
    h.sendTx.mockImplementation((_ixs, opts) => {
      opts.onStatus?.("signing");
      return new Promise((resolve) => { finish = resolve; });
    });
    render(<Home />);
    const dialog = openDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create race" }));
    const busy = await within(dialog).findByRole("button", { name: "Approve in your wallet" });
    expect(busy).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Create a race" })).toBeInTheDocument();
    await act(async () => finish({ signature: "sig" }));
    await waitFor(() => expect(h.push).toHaveBeenCalled());
  });

  describe("as a dialog", () => {
    it("moves focus in, closes on Escape and gives focus back to the button that opened it", () => {
      render(<Home />);
      const opener = screen.getAllByRole("button", { name: "Create a race" })[0]!;
      opener.focus();
      fireEvent.click(opener);
      const dialog = screen.getByRole("dialog", { name: "Create a race" });
      expect(dialog).toHaveAttribute("aria-modal", "true");
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(opener).toHaveFocus();
    });

    it("closes with Cancel and by clicking the backdrop", () => {
      render(<Home />);
      fireEvent.click(within(openDialog()).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      openDialog();
      fireEvent.mouseDown(screen.getByTestId("modal-backdrop"));
      fireEvent.click(screen.getByTestId("modal-backdrop"));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("keeps Tab inside the dialog", () => {
      connect();
      render(<Home />);
      const dialog = openDialog();
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), a[href]"));
      focusable.at(-1)!.focus();
      fireEvent.keyDown(dialog, { key: "Tab" });
      expect(document.activeElement).toBe(focusable[0]);
      fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(focusable.at(-1));
    });

    it("can be rendered on its own", () => {
      const onClose = vi.fn();
      render(<CreateRaceDialog onClose={onClose} />);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onClose).toHaveBeenCalled();
    });
  });
});
