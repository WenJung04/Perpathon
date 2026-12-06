import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DayStats } from "@/lib/marketStats";

type View = { price: number | null; stats: DayStats | null };
const h = vi.hoisted(() => ({ views: {} as Record<"SOL" | "BTC" | "ETH", { price: number | null; stats: unknown }> }));
vi.mock("@/lib/hooks/useMarketStats", () => ({ useMarketStats: () => h.views }));

import { DayStatsLine } from "@/components/market/DayStatsLine";
import { MarketStrip } from "@/components/market/MarketStrip";
import { Sparkline } from "@/components/market/Sparkline";
import { MarketCards } from "@/components/lobby/MarketCards";

const stats = (changePct: number, high = 155.1, low = 148.2, points = [150, 151, 153]): DayStats => ({ changePct, high, low, points });
const EMPTY: View = { price: null, stats: null };

beforeEach(() => {
  h.views = { SOL: { price: 152.31, stats: stats(2.44) }, BTC: { price: 97_210, stats: stats(-0.64) }, ETH: { price: 3_580, stats: stats(0.02) } };
});

describe("MarketStrip", () => {
  it("shows each market's price and 24h change with an arrow", () => {
    render(<MarketStrip />);
    const strip = screen.getByRole("region", { name: "Market prices" });
    expect(within(strip).getByText("SOL")).toBeInTheDocument();
    expect(within(strip).getByText("$152.31")).toBeInTheDocument();
    expect(within(strip).getByText("$97,210")).toBeInTheDocument();
    expect(within(strip).getByText("▲")).toBeInTheDocument();
    expect(within(strip).getByText("2.4%")).toBeInTheDocument();
    expect(within(strip).getByText("▼")).toBeInTheDocument();
    expect(within(strip).getByText("0.6%")).toBeInTheDocument();
  });

  it("shows a change that rounds to nothing as flat, without an arrow", () => {
    render(<MarketStrip />);
    expect(screen.getByText("0.0%")).toBeInTheDocument();
    expect(screen.getAllByText(/^[▲▼]$/)).toHaveLength(2);
  });

  it("keeps its three items and shows dashes while nothing has loaded or when the requests fail", () => {
    h.views = { SOL: EMPTY, BTC: EMPTY, ETH: EMPTY };
    render(<MarketStrip />);
    const strip = screen.getByRole("region", { name: "Market prices" });
    expect(within(strip).getByText("SOL")).toBeInTheDocument();
    expect(within(strip).getByText("BTC")).toBeInTheDocument();
    expect(within(strip).getByText("ETH")).toBeInTheDocument();
    expect(within(strip).getAllByText("–")).toHaveLength(6);
  });

  it("scrolls inside its own row when it is too narrow", () => {
    render(<MarketStrip />);
    expect(screen.getByRole("region", { name: "Market prices" }).firstElementChild).toHaveClass("overflow-x-auto");
  });
});

describe("Sparkline", () => {
  it("draws one point per value and is labelled for screen readers", () => {
    render(<Sparkline points={[1, 3, 2]} tone="up" label="SOL last 24 hours" />);
    const svg = screen.getByRole("img", { name: "SOL last 24 hours" });
    expect(svg.querySelector("polyline")?.getAttribute("points")?.trim().split(/\s+/)).toHaveLength(3);
  });

  it("keeps its size and draws nothing when it has no data", () => {
    const { container } = render(<Sparkline points={[]} tone="flat" label="SOL last 24 hours" />);
    expect(container.querySelector("svg")).toHaveAttribute("viewBox");
    expect(container.querySelector("polyline")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("draws a flat series as a straight line, with no NaN", () => {
    const { container } = render(<Sparkline points={[5, 5, 5]} tone="flat" label="flat" />);
    expect(container.querySelector("polyline")?.getAttribute("points")).not.toMatch(/NaN/);
  });
});

describe("DayStatsLine", () => {
  it("gives the 24h change, high and low", () => {
    render(<DayStatsLine stats={stats(2.44)} />);
    expect(screen.getByText("24h")).toBeInTheDocument();
    expect(screen.getByText("▲")).toBeInTheDocument();
    expect(screen.getByText("2.4%")).toBeInTheDocument();
    expect(screen.getByText("High $155.10")).toBeInTheDocument();
    expect(screen.getByText("Low $148.20")).toBeInTheDocument();
  });

  it("shows only a dash when there are no stats", () => {
    render(<DayStatsLine stats={null} />);
    expect(screen.getByText("24h")).toBeInTheDocument();
    expect(screen.getByText("–")).toBeInTheDocument();
    expect(screen.queryByText(/High/)).toBeNull();
  });
});

describe("MarketCards", () => {
  it("has a card for each market with its sparkline", () => {
    render(<MarketCards />);
    const section = screen.getByRole("region", { name: "Markets" });
    expect(within(section).getAllByRole("article")).toHaveLength(3);
    expect(within(section).getByText("SOL/USD")).toBeInTheDocument();
    expect(within(section).getByText("$152.31")).toBeInTheDocument();
    expect(within(section).getByRole("img", { name: "SOL last 24 hours" })).toBeInTheDocument();
    expect(within(section).getByRole("img", { name: "ETH last 24 hours" })).toBeInTheDocument();
  });

  it("keeps three cards with dashes and no sparkline while nothing has loaded", () => {
    h.views = { SOL: EMPTY, BTC: EMPTY, ETH: EMPTY };
    render(<MarketCards />);
    const section = screen.getByRole("region", { name: "Markets" });
    expect(within(section).getAllByRole("article")).toHaveLength(3);
    expect(within(section).queryByRole("img")).toBeNull();
    expect(within(section).getAllByText("–").length).toBeGreaterThanOrEqual(6);
  });
});
