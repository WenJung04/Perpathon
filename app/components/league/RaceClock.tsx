import type { LeagueView } from "@perpathon/client";
import { checkpointNumber, nextCheckpointTs, spokenDuration } from "@/lib/league";
import { formatCountdown } from "@/lib/races";

/**
 * The big countdown: to the start while registering, to the next checkpoint while live. Both follow the chain clock
 * (`nowSecs`). `cutCount` is how many runners the checkpoint would take out now (`null` while prices load).
 */
export function RaceClock({ league, nowSecs, cutCount }: { league: LeagueView; nowSecs: number; cutCount: number | null }) {
  let label: string;
  let spoken: string;
  let secs: number;
  let note: string | null = null;

  if (league.status === "REGISTRATION") {
    secs = Math.max(0, league.startTs - nowSecs);
    const open = nowSecs < league.startTs;
    label = open ? "Race starts in" : "The start time has passed";
    spoken = open ? `Race starts in ${spokenDuration(secs)}` : label;
  } else {
    const deadline = nextCheckpointTs(league);
    const n = checkpointNumber(league);
    secs = Math.max(0, deadline - nowSecs);
    const due = nowSecs >= deadline;
    label = due ? `Checkpoint ${n} is due` : `Checkpoint ${n} in`;
    spoken = due ? label : `${label} ${spokenDuration(secs)}`;
    if (cutCount !== null) {
      note = cutCount === 0 ? "Nobody is below the cut line" : `${cutCount} ${cutCount === 1 ? "runner" : "runners"} will be cut`;
    }
  }

  const countdown = formatCountdown(secs);
  return (
    <div role="timer" aria-label={spoken} className="min-w-0 sm:text-right">
      <p className="m-0 font-semibold text-body">{label}</p>
      <p
        className={`num m-0 font-display font-extrabold leading-[0.9] text-course ${
          countdown.length > 5 ? "text-[56px] sm:text-[88px]" : "text-[88px] sm:text-[132px]"
        }`}
      >
        {countdown}
      </p>
      {note && <p className="mb-0 mt-1.5 font-semibold text-short">{note}</p>}
    </div>
  );
}
