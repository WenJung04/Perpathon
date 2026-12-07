import { act, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The header reads the current path and routes to the faucet; neither exists outside the app router.
const nav = vi.hoisted(() => ({ pathname: "/", push: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push }),
}));

// The strip reads prices and history over fetch, which a header test has no server for.
vi.mock("@/lib/hooks/useMarketStats", () => {
  const view = { price: 152.31, stats: { changePct: 2.4, high: 155.1, low: 148.2, points: [150, 151, 153] } };
  return { useMarketStats: () => ({ SOL: view, BTC: view, ETH: view }) };
});

import { Providers } from "@/components/Providers";
import { SiteHeader } from "@/components/SiteHeader";

function renderHeader(pathname = "/") {
  nav.pathname = pathname;
  return render(
    <Providers>
      <SiteHeader />
    </Providers>,
  );
}

describe("SiteHeader", () => {
  beforeEach(() => {
    nav.pathname = "/";
    nav.push.mockClear();
  });

  it("renders the Perpathon wordmark as the link home", () => {
    renderHeader();
    const home = screen.getByRole("link", { name: "Perpathon" });
    expect(home).toHaveAttribute("href", "/");
    expect(home).toHaveClass("font-display");
  });

  it("renders the Races and Stats links in the main nav", () => {
    renderHeader();
    const main = screen.getByRole("navigation", { name: "Main" });
    expect(within(main).getByRole("link", { name: "Races" })).toHaveAttribute("href", "/");
    expect(within(main).getByRole("link", { name: "Stats" })).toHaveAttribute("href", "/stats");
  });

  it("underlines the current nav item in finish yellow", () => {
    renderHeader("/");
    const races = screen.getByRole("link", { name: "Races" });
    const stats = screen.getByRole("link", { name: "Stats" });
    expect(races).toHaveAttribute("aria-current", "page");
    expect(races.querySelector("span")).toHaveClass("border-finish");
    expect(stats).not.toHaveAttribute("aria-current");
    expect(stats.querySelector("span")).not.toHaveClass("border-finish");
  });

  it("moves the underline to Stats on the stats page", () => {
    renderHeader("/stats");
    expect(screen.getByRole("link", { name: "Stats" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Races" })).not.toHaveAttribute("aria-current");
  });

  it("keeps Races as the current section on a league page", () => {
    renderHeader("/league/7xKpQ2mW");
    expect(screen.getByRole("link", { name: "Races" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("link", { name: "Stats" })).not.toHaveAttribute("aria-current");
  });

  it("has no devnet pill: the header carries the nav, the faucet button and the wallet only", () => {
    renderHeader();
    expect(screen.queryByText(/play money/i)).toBeNull();
    expect(screen.queryByText(/^devnet/i)).toBeNull();
  });

  it("has a light / dark switch that says what a click gives, switches the page and remembers it", () => {
    delete document.documentElement.dataset.theme;
    localStorage.clear();
    renderHeader();
    const toggle = screen.getByRole("button", { name: "Switch to light mode" });
    act(() => toggle.click());
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("perpathon-theme")).toBe("light");
    act(() => screen.getByRole("button", { name: "Switch to dark mode" }).click());
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();
  });

  it("has a Get test USDC button", async () => {
    renderHeader();
    const button = screen.getByRole("button", { name: "Get test USDC" });
    expect(button).toHaveAttribute("type", "button");
    button.click();
    expect(nav.push).toHaveBeenCalledWith("/#get-started");
  });

  it("shows the market strip on every page", () => {
    for (const path of ["/", "/stats", "/league/7xKpQ2mW"]) {
      const { unmount } = renderHeader(path);
      const strip = screen.getByRole("region", { name: "Market prices" });
      expect(within(strip).getAllByText("$152.31")).toHaveLength(3);
      unmount();
    }
  });

  it("has a wallet button that offers to connect when no wallet is connected", () => {
    renderHeader();
    const wallet = screen.getByRole("button", { name: "Connect wallet" });
    expect(wallet).toHaveClass("bg-course");
  });
});
