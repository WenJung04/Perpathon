import type { Metadata } from "next";
import { StatsView } from "@/components/stats/StatsView";

export const metadata: Metadata = {
  title: "Stats",
  description: "Races, players, trades, volume and settled survival markets of Perpathon on Solana devnet, read from the chain.",
};

export default function StatsPage() {
  return <StatsView />;
}
