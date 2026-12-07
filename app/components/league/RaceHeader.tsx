import { formatUsdc, type LeagueView } from "@perpathon/client";
import Link from "next/link";
import { RaceStatusLabel } from "@/components/RaceStatusLabel";
import { cutShare, stageLength } from "@/lib/league";
import { MAX_PLAYERS, raceName, raceStatus } from "@/lib/races";

const bibOf = (index: number) => String(index + 1).padStart(3, "0");

function blurb(league: LeagueView): string {
  if (league.status === "CANCELLED") return "Fewer than two runners joined, so the race never started.";
  const stage = stageLength(league.checkpointInterval);
  return (
    `${stage[0].toUpperCase()}${stage.slice(1)} stages. ` +
    `At every checkpoint the bottom ${cutShare(league.cutBps)} is out. ` +
    `Whoever is still standing after checkpoint ${league.numCheckpoints} splits the pot by final chips.`
  );
}

/** The third figure of the race: runners still in, joined, or surviving, by state. */
function runnersFigure(league: LeagueView): { label: string; value: string } {
  const count = (status: string) => league.players.filter((p) => p.status === status).length;
  switch (league.status) {
    case "LIVE":
      return { label: "Still racing", value: `${count("ALIVE")} of ${league.playerCount}` };
    case "FINISHED":
      return { label: "Survivors", value: `${count("SURVIVOR")} of ${league.playerCount}` };
    case "CANCELLED":
      return { label: "Runners", value: String(league.playerCount) };
    default:
      return { label: "Runners", value: `${league.playerCount} of ${MAX_PLAYERS}` };
  }
}

/** The race's name, status, one-line rules and the four figures: buy-in, pot, runners, and the visitor's own bib. */
export function RaceHeader({ league, myIndex, nowSecs }: { league: LeagueView; /** The visitor's slot index, or `null` when they are not a runner. */ myIndex: number | null; nowSecs: number }) {
  const status = raceStatus(league, nowSecs);
  const runners = runnersFigure(league);
  const figures: [string, string][] = [
    ["Buy-in", `${formatUsdc(league.buyIn)} test USDC`],
    ["Pot", `${formatUsdc(league.pot)} test USDC`],
    [runners.label, runners.value],
    ["Your bib", myIndex === null ? "–" : bibOf(myIndex)],
  ];
  return (
    <div className="min-w-0 flex-[1_1_460px]">
      <div className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
        <Link href="/" className="font-semibold">
          All races
        </Link>
        <RaceStatusLabel stage={status.stage} label={status.label} />
      </div>
      <h1 className="m-0 font-display text-[56px] font-extrabold leading-[0.95] sm:text-[72px]">{raceName(league)}</h1>
      <p className="mb-[18px] mt-2.5 max-w-[620px] text-body">{blurb(league)}</p>
      <dl className="num m-0 flex flex-wrap gap-x-9 gap-y-3">
        {figures.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[13px] text-muted">{label}</dt>
            <dd className="m-0 text-xl font-bold">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
