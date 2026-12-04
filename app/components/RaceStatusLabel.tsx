import type { RaceStage } from "@/lib/races";

const DOT: Record<RaceStage, string> = {
  live: "bg-long",
  starting: "bg-finish",
  finished: "bg-[#9AA3BD]",
  cancelled: "bg-rule",
};

/** The status dot and text of a race (the dot is decoration: the text carries the meaning). Shared by the lobby and the league page. */
export function RaceStatusLabel({ stage, label }: { stage: RaceStage; label: string }) {
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-full ${DOT[stage]}`} />
      <span className="num">{label}</span>
    </span>
  );
}
