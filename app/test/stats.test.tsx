import { Keypair, type PublicKey } from "@solana/web3.js";
import { act, render, screen, within } from "@testing-library/react";
import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom swaps in its own Uint8Array, which Buffer (and so web3.js) does not extend: put Node's back so the real PDA
// derivations and the account encoder of the fixtures run.
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;

const h = vi.hoisted(() => ({
  fetchAllLeagues: vi.fn(),
  getMultipleAccountsInfo: vi.fn(),
}));

vi.mock("@/lib/hooks/useProgram", () => ({ useProgram: () => ({ provider: { connection: { getMultipleAccountsInfo: h.getMultipleAccountsInfo } } }) }));
vi.mock("@perpathon/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@perpathon/client")>()),
  fetchAllLeagues: h.fetchAllLeagues,
}));

import StatsPage, { metadata } from "@/app/stats/page";
import { STATS_POLL_MS } from "@/lib/hooks/useStats";
import { leagueView, marketAccountData, poolFixture } from "./markets-fixtures";

type Entry = { address: PublicKey; league: ReturnType<typeof leagueView> };

/** Resolves pending promises (the poll's reads) without moving the clock. */
const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));

/** A finished race with two runners, both with a market, and a live race with one runner. */
async function world(): Promise<{ entries: Entry[]; accounts: Map<string, Buffer> }> {
  const yes = poolFixture({ marketId: 7n, resolved: true, winner: "YES" });
  const no = poolFixture({ marketId: 8n, resolved: true, winner: "NO" });
  const finished: Entry = {
    address: Keypair.generate().publicKey,
    league: leagueView(
      { leagueId: 12n, startTs: 1_800_000_000, tradeCount: 31n, volumeNotional: 2_000_500_000_000n },
      [{ spectatorMarket: yes.market, status: "SURVIVOR" }, { spectatorMarket: no.market, status: "CUT" }],
    ),
  };
  const live: Entry = {
    address: Keypair.generate().publicKey,
    league: leagueView({ leagueId: 13n, startTs: 1_800_005_000, status: "LIVE", numCheckpoints: 4, checkpointsDone: 1, tradeCount: 4n, volumeNotional: 50_000_000_000n }, [{}]),
  };
  return {
    entries: [finished, live],
    accounts: new Map([
      [yes.market.toBase58(), await marketAccountData(yes)],
      [no.market.toBase58(), await marketAccountData(no)],
    ]),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  h.fetchAllLeagues.mockReset();
  h.getMultipleAccountsInfo.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the stats page", () => {
  it("has a title for the browser tab", () => {
    expect(metadata.title).toBe("Stats");
  });

  it("loads, then shows the totals, one row per race and the settled markets with explorer links", async () => {
    const { entries, accounts } = await world();
    h.fetchAllLeagues.mockResolvedValue(entries);
    h.getMultipleAccountsInfo.mockImplementation(async (keys: PublicKey[]) =>
      keys.map((k) => (accounts.has(k.toBase58()) ? { data: accounts.get(k.toBase58()), executable: false, lamports: 1, owner: Keypair.generate().publicKey } : null)),
    );
    render(<StatsPage />);
    expect(screen.getByText("Loading stats")).toBeInTheDocument();
    await settle();

    const tile = (label: string) => screen.getByText(label, { selector: "dt" }).closest("div")!;
    expect(within(tile("Races")).getByText("2")).toBeInTheDocument();
    expect(within(tile("Races")).getByText("1 live, 1 finished")).toBeInTheDocument();
    expect(within(tile("Players")).getByText("3")).toBeInTheDocument();
    expect(within(tile("Players")).getByText("3 distinct wallets")).toBeInTheDocument();
    expect(within(tile("Trades")).getByText("35")).toBeInTheDocument();
    expect(within(tile("Volume")).getByText("2,050,500")).toBeInTheDocument();
    expect(within(tile("Survival markets")).getByText("2")).toBeInTheDocument();
    expect(within(tile("Survival markets")).getByText("settled, of 2 made")).toBeInTheDocument();

    const races = screen.getByRole("table", { name: "Races" });
    const rows = within(races).getAllByRole("row");
    expect(rows).toHaveLength(3); // the header and two races, the live one (newer) first
    expect(within(rows[1]!).getByText("Sprint 0013")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Live, checkpoint 2 of 4")).toBeInTheDocument();
    expect(within(rows[2]!).getByText("Sprint 0012")).toBeInTheDocument();
    expect(within(rows[2]!).getByText("2 of 2")).toBeInTheDocument();
    expect(within(rows[2]!).getByRole("link", { name: "Sprint 0012" })).toHaveAttribute("href", `/league/${entries[0]!.address.toBase58()}`);
    expect(within(rows[2]!).getByRole("link", { name: "Sprint 0012 account on Solana Explorer" })).toHaveAttribute(
      "href",
      `https://explorer.solana.com/address/${entries[0]!.address.toBase58()}?cluster=devnet`,
    );

    const settled = within(screen.getByRole("table", { name: "Settled survival markets" }));
    expect(settled.getAllByRole("row")).toHaveLength(3);
    expect(settled.getByText("YES won: the runner survived")).toBeInTheDocument();
    expect(settled.getByText("NO won: the runner was out")).toBeInTheDocument();
    for (const link of settled.getAllByRole("link", { name: /Solana Explorer/ })) {
      const href = link.getAttribute("href")!;
      expect(href).toMatch(/^https:\/\/explorer\.solana\.com\/address\/[1-9A-HJ-NP-Za-km-z]{32,44}\?cluster=devnet$/);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
    // The markets of the live race are not read: only those of races that are over.
    expect(h.getMultipleAccountsInfo).toHaveBeenCalledTimes(1);
    expect(h.getMultipleAccountsInfo.mock.calls[0]![0]).toHaveLength(2);
  });

  it("links the program, pm-AMM and the test USDC mint", async () => {
    h.fetchAllLeagues.mockResolvedValue([]);
    render(<StatsPage />);
    await settle();
    const links = within(screen.getByRole("region", { name: "On-chain addresses" })).getAllByRole("link");
    expect(links).toHaveLength(3);
    for (const link of links) expect(link.getAttribute("href")).toContain("?cluster=devnet");
  });

  it("says so when there is nothing yet", async () => {
    h.fetchAllLeagues.mockResolvedValue([]);
    render(<StatsPage />);
    await settle();
    expect(screen.getByText("No races yet.")).toBeInTheDocument();
    expect(screen.getByText(/No survival market has settled yet/)).toBeInTheDocument();
    expect(h.getMultipleAccountsInfo).not.toHaveBeenCalled();
  });

  it("says so when the first read fails", async () => {
    h.fetchAllLeagues.mockRejectedValue(new Error("429 Too Many Requests"));
    render(<StatsPage />);
    await settle();
    expect(screen.getByRole("status")).toHaveTextContent("Stats could not be loaded. We will keep trying.");
    expect(screen.queryByText("Loading stats")).not.toBeInTheDocument();
  });

  it("keeps the last numbers when a refresh fails, and says they may be old", async () => {
    h.fetchAllLeagues.mockResolvedValueOnce([]);
    render(<StatsPage />);
    await settle();
    expect(screen.getByText("No races yet.")).toBeInTheDocument();
    h.fetchAllLeagues.mockRejectedValue(new Error("boom"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(STATS_POLL_MS)));
    expect(screen.getByText("No races yet.")).toBeInTheDocument();
    expect(screen.getByText(/last refresh failed/)).toBeInTheDocument();
  });

  it("reads the chain once at first and then no more than every 30 seconds", async () => {
    expect(STATS_POLL_MS).toBeGreaterThanOrEqual(30_000);
    h.fetchAllLeagues.mockResolvedValue([]);
    render(<StatsPage />);
    await settle();
    expect(h.fetchAllLeagues).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(STATS_POLL_MS - 1)));
    expect(h.fetchAllLeagues).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(h.fetchAllLeagues).toHaveBeenCalledTimes(2);
  });
});

describe("the stats page and a league on another token", () => {
  it("counts only the races played on the official mUSDC", async () => {
    const { entries, accounts } = await world();
    const fake: Entry = {
      address: Keypair.generate().publicKey,
      league: { ...leagueView({ leagueId: 99n, startTs: 1_800_000_000, tradeCount: 5_000n, volumeNotional: 9_000_000_000_000_000n }, []), mint: Keypair.generate().publicKey },
    };
    vi.setSystemTime(new Date(1_800_010_000_000));
    h.fetchAllLeagues.mockResolvedValue([fake, ...entries]);
    h.getMultipleAccountsInfo.mockImplementation(async (keys: PublicKey[]) =>
      keys.map((k) => (accounts.has(k.toBase58()) ? { data: accounts.get(k.toBase58()), executable: false, lamports: 1, owner: Keypair.generate().publicKey } : null)),
    );
    render(<StatsPage />);
    await settle();
    // The bogus league made 5,000 trades with a huge volume: none of it may reach the totals.
    expect(document.body.textContent).not.toMatch(/5,000/);
    expect(document.body.textContent).not.toMatch(/9,000,000/);
  });
});
