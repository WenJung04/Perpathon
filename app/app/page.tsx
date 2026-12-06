"use client";

import { useState } from "react";
import { CreateRaceDialog } from "@/components/lobby/CreateRaceDialog";
import { BuiltWith } from "@/components/lobby/BuiltWith";
import { GetStarted } from "@/components/lobby/GetStarted";
import { Hero } from "@/components/lobby/Hero";
import { HowItWorks } from "@/components/lobby/HowItWorks";
import { MarketCards } from "@/components/lobby/MarketCards";
import { NextRaceCard } from "@/components/lobby/NextRaceCard";
import { RaceSpotlightCard } from "@/components/lobby/RaceSpotlightCard";
import { RacesTable } from "@/components/lobby/RacesTable";
import { useChainClock } from "@/lib/hooks/useChainClock";
import { useFunds } from "@/lib/hooks/useFunds";
import { useLeagues } from "@/lib/hooks/useLeagues";
import { pickNextRace, pickSpotlight } from "@/lib/races";

/** The lobby: the headline, the next open race, the live markets, how a race works, every race, and where to get test money. */
export default function Home() {
  const { leagues, loading, error, refresh } = useLeagues();
  const clock = useChainClock({ tickMs: 1000 });
  const funds = useFunds();
  const [creating, setCreating] = useState(false);

  // Countdowns and "is registration still open" follow the chain clock, as the program does.
  const nowSecs = clock.nowSecs();
  const next = leagues ? pickNextRace(leagues, nowSecs) : null;
  // With no race to join, the hero shows the live race, else the biggest finished one, rather than "No race is open".
  const spotlight = leagues && !next ? pickSpotlight(leagues, nowSecs) : null;

  return (
    <main className="mx-auto flex w-full max-w-[1360px] flex-col gap-12 px-4 pb-14 pt-8 sm:px-8 sm:pt-12">
      <section aria-label="Intro" className="flex flex-wrap items-center gap-x-14 gap-y-10">
        <Hero next={next} onCreate={() => setCreating(true)} />
        {spotlight ? (
          <RaceSpotlightCard spotlight={spotlight} onCreate={() => setCreating(true)} />
        ) : (
          <NextRaceCard
            entry={next}
            loading={leagues === null}
            nowSecs={nowSecs}
            funds={funds}
            onChanged={() => void refresh()}
            onCreate={() => setCreating(true)}
          />
        )}
      </section>
      <MarketCards />
      <HowItWorks />
      <RacesTable races={leagues} failed={leagues === null && !loading && error !== null} nowSecs={nowSecs} onCreate={() => setCreating(true)} />
      <GetStarted funds={funds} />
      <BuiltWith />
      <footer className="flex flex-wrap gap-x-6 gap-y-1.5 text-[13px] text-muted">
        <span>Prices from Pyth</span>
        <span>Survival markets on PREDICT&apos;s pm-AMM</span>
        <span>Solana devnet</span>
      </footer>
      {creating && <CreateRaceDialog onClose={() => setCreating(false)} />}
    </main>
  );
}
