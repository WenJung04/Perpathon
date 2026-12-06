import type { LeagueView } from "@perpathon/client";
import { courseProgress, courseStops, type CourseStop } from "@/lib/league";

const DOT: Record<CourseStop["state"], string> = {
  passed: "border-course bg-course",
  current: "border-finish bg-ground",
  upcoming: "border-rule bg-panel",
};

/** Start, each checkpoint and the finish on one line, with the runners left at the checkpoints that are behind. */
export function CourseLine({ league, nowSecs }: { league: LeagueView; nowSecs: number }) {
  const stops = courseStops(league, nowSecs);
  const n = stops.length;
  const progress = courseProgress(league, nowSecs);
  const trackLeft = `${50 / n}%`;
  const trackWidth = `${(100 * (n - 1)) / n}%`;
  return (
    <section aria-label="Course" className="area-course rounded-2xl bg-panel px-4 pb-4 pt-5 sm:px-7">
      <div role="group" aria-label="Course stops" tabIndex={0} className="overflow-x-auto">
        <div className="relative" style={{ minWidth: `${n * 64}px` }}>
          <div
            aria-hidden="true"
            className="absolute top-[7px] h-2 bg-[repeating-linear-gradient(90deg,#2f3850_0_14px,transparent_14px_22px)]"
            style={{ left: trackLeft, width: trackWidth }}
          />
          <div
            aria-hidden="true"
            className="absolute top-[7px] h-2 rounded bg-course"
            style={{ left: trackLeft, width: `${progress * ((100 * (n - 1)) / n)}%` }}
          />
          <ol className="relative m-0 grid list-none p-0" style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
            {stops.map((stop) => (
              <li key={stop.name} aria-current={stop.state === "current" ? "step" : undefined} className="flex flex-col items-center gap-1.5 text-center">
                <span aria-hidden="true" className={`box-border h-[22px] w-[22px] rounded-full border-4 ${DOT[stop.state]}`} />
                <span className="text-[12px] font-bold leading-tight sm:text-base">{stop.name}</span>
                <span className="num text-[11px] text-muted sm:text-[13px]">{stop.note}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}
