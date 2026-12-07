"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { MarketStrip } from "./market/MarketStrip";
import { ThemeToggle } from "./ThemeToggle";
import { WalletButton } from "./WalletButton";

type NavItem = { label: string; href: string; section: (pathname: string) => "exact" | "within" | null };

// Races is the lobby and every race inside it; Stats stands alone.
const NAV: NavItem[] = [
  {
    label: "Races",
    href: "/",
    section: (p) => (p === "/" ? "exact" : p.startsWith("/league/") ? "within" : null),
  },
  { label: "Stats", href: "/stats", section: (p) => (p === "/stats" ? "exact" : null) },
];

/** Where the lobby keeps its test USDC faucet strip. */
export const GET_STARTED_HREF = "/#get-started";

/**
 * The midnight bar: wordmark, Races / Stats (current item underlined in gold), the light / dark switch, "Get test USDC" and the wallet button,
 * and under them the live market strip. Matches the header of the canvas mockups.
 */
export function SiteHeader() {
  const pathname = usePathname() ?? "/";
  const router = useRouter();

  return (
    <header className="border-b border-line bg-ground/80 text-ink backdrop-blur">
      <div className="mx-auto flex max-w-[1360px] flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-7 px-4 py-2 sm:px-8">
        <Link
          href="/"
          className="inline-flex min-h-11 items-center font-display text-[28px] font-semibold uppercase tracking-[0.08em] text-ink no-underline hover:text-ink"
        >
          Perpathon
        </Link>
        <nav aria-label="Main" className="flex flex-1 basis-auto gap-[22px]">
          {NAV.map((item) => {
            const match = item.section(pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={match === "exact" ? "page" : match === "within" ? "true" : undefined}
                className={`inline-flex min-h-11 items-center no-underline hover:text-ink ${
                  match ? "font-semibold text-ink" : "text-muted"
                }`}
              >
                <span className={`border-b-2 pb-0.5 ${match ? "border-finish" : "border-transparent"}`}>
                  {item.label}
                </span>
              </Link>
            );
          })}
        </nav>
        <ThemeToggle />
        <button
          type="button"
          className="inline-flex min-h-11 items-center rounded-full border border-rule bg-transparent px-3.5 text-sm font-semibold text-ink hover:bg-[var(--hover-wash)]"
          onClick={() => router.push(GET_STARTED_HREF)}
        >
          Get test USDC
        </button>
        <WalletButton />
      </div>
      <MarketStrip />
    </header>
  );
}
