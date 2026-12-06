import Link from "next/link";
import type { LeagueEntry } from "@/lib/races";
import { raceName } from "@/lib/races";

export const primaryButton =
  "inline-flex min-h-11 items-center justify-center rounded-[10px] bg-course px-[22px] py-3 text-base font-bold text-white no-underline hover:bg-[#1a43d9] hover:text-white";
export const outlineButton =
  "inline-flex min-h-11 items-center justify-center rounded-[10px] border-2 border-ink bg-panel px-5 py-2.5 text-base font-bold text-ink no-underline hover:bg-ground hover:text-ink";

/** "Outlast the market." with the canvas copy, a way into the next open race and the create-a-race button. */
export function Hero({ next, onCreate }: { next: LeagueEntry | null; onCreate: () => void }) {
  return (
    <div className="min-w-0 flex-[1_1_560px]">
      <h1 className="m-0 font-display text-[56px] font-extrabold leading-[0.9] tracking-[-0.01em] sm:text-[88px] lg:text-[112px]">
        Outlast <span className="block">the market.</span>
      </h1>
      <p className="mb-3 mt-[22px] max-w-[600px] text-lg text-body">
        Everyone gets the same 10,000 chips. Trade SOL, BTC and ETH with up to 20x. At every checkpoint the bottom quarter is out, and
        whoever is left splits the pot. The most you can lose is your buy-in.
      </p>
      <p className="mb-7 mt-0 max-w-[600px] text-lg font-semibold text-ink">
        Don&apos;t want to trade? Bet on who survives. The markets settle themselves from the race result.
      </p>
      <div className="flex flex-wrap gap-3">
        {next && (
          <Link href={`/league/${next.address.toBase58()}`} className={primaryButton}>
            Join {raceName(next.league)}
          </Link>
        )}
        <button type="button" className={outlineButton} onClick={onCreate}>
          Create a race
        </button>
      </div>
    </div>
  );
}
