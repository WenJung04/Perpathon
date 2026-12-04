import Link from "next/link";
import { formatUsdc } from "@perpathon/client";
import { RaceStatusLabel } from "@/components/RaceStatusLabel";
import { raceName, raceStatus, runnersLabel, sortRaces, type LeagueEntry, type RaceStage } from "@/lib/races";
import { outlineButton } from "./Hero";

const COLUMNS = "md:grid-cols-[minmax(160px,1.2fr)_minmax(200px,1.4fr)_150px_130px_120px]";
const ROW = `grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 px-4 md:gap-y-0 md:px-6 ${COLUMNS}`;

/** The action link's visible word and the accessible name that says which race it is for. */
function action(stage: RaceStage, joinable: boolean, name: string): { text: string; label: string; primary: boolean } {
  if (stage === "live") return { text: "Watch", label: `Watch ${name}`, primary: false };
  if (stage === "starting") return joinable ? { text: "Join", label: `Join ${name}`, primary: true } : { text: "Open", label: `Open ${name}`, primary: false };
  if (stage === "finished") return { text: "Results", label: `Results of ${name}`, primary: false };
  return { text: "Details", label: `Details of ${name}`, primary: false };
}

/**
 * The Races section: live races, then the ones about to start, then finished. `races` is `null` until the first read
 * (`failed` says that read did not work); an empty list shows the invitation to create the first race.
 */
export function RacesTable({
  races,
  failed,
  nowSecs,
  onCreate,
}: {
  races: LeagueEntry[] | null;
  failed: boolean;
  nowSecs: number;
  onCreate: () => void;
}) {
  return (
    <section aria-labelledby="races-heading" className="rounded-[14px] bg-panel pb-2 pt-[22px]">
      <h2 id="races-heading" className="m-0 mb-3 px-4 font-display text-[40px] font-bold leading-tight md:px-6">
        Races
      </h2>
      {races === null ? (
        <p className="m-0 px-4 pb-4 text-body md:px-6">{failed ? "Races could not be loaded. We will keep trying." : "Loading races"}</p>
      ) : races.length === 0 ? (
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 pb-4 md:px-6">
          <p className="m-0 text-body">No races yet. Create the first one.</p>
          <button type="button" className={outlineButton} onClick={onCreate}>
            Create a race
          </button>
        </div>
      ) : (
        <div role="table" aria-labelledby="races-heading">
          <div role="rowgroup">
            <div
              role="row"
              className={`${ROW} border-b border-line py-2 text-[13px] text-muted max-md:sr-only md:py-2`}
            >
              <span role="columnheader">Race</span>
              <span role="columnheader">Status</span>
              <span role="columnheader">Runners</span>
              <span role="columnheader" className="text-right">
                Pot
              </span>
              <span role="columnheader">
                <span className="sr-only">Open</span>
              </span>
            </div>
          </div>
          <div role="rowgroup">
            {sortRaces(races, nowSecs).map(({ address, league }) => {
              const status = raceStatus(league, nowSecs);
              const name = raceName(league);
              const href = `/league/${address.toBase58()}`;
              const act = action(status.stage, status.joinable, name);
              return (
                <div key={address.toBase58()} role="row" className={`${ROW} border-b border-[#EEF1F7] py-3`}>
                  <span role="cell">
                    <Link href={href} className="inline-flex min-h-11 items-center text-[17px] font-bold text-ink no-underline hover:text-course hover:underline">
                      {name}
                    </Link>
                  </span>
                  <span role="cell" className="max-md:col-span-2 max-md:row-start-2">
                    <RaceStatusLabel stage={status.stage} label={status.label} />
                  </span>
                  <span role="cell" className="num max-md:row-start-3">
                    {runnersLabel(league)}
                  </span>
                  <span role="cell" className="num font-semibold max-md:row-start-3 max-md:text-right md:text-right">
                    {formatUsdc(league.pot)} mUSDC
                  </span>
                  <span role="cell" className="justify-self-end max-md:col-start-2 max-md:row-start-1">
                    <Link
                      href={href}
                      aria-label={act.label}
                      className={
                        act.primary
                          ? "inline-flex min-h-11 items-center rounded-lg bg-course px-4 font-bold text-white no-underline hover:bg-[#1a43d9] hover:text-white"
                          : "inline-flex min-h-11 items-center rounded-lg border-[1.5px] border-rule bg-panel px-[15px] font-semibold text-ink no-underline hover:bg-ground hover:text-ink"
                      }
                    >
                      {act.text}
                    </Link>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
