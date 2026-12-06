import { changeLabel } from "@/lib/marketStats";

const WORD = { up: "up", down: "down", flat: "no change" } as const;

/**
 * A 24h change: an arrow and its size, with the direction also in words for screen readers, so colour is never the only
 * signal. `onDark` picks the lighter tints that keep their contrast on the navy header.
 */
export function Change({ changePct, onDark = false }: { changePct: number | null; onDark?: boolean }) {
  const { tone, arrow, text } = changeLabel(changePct);
  const colour = onDark
    ? { up: "text-[#5ee0a0]", down: "text-[#ff8a80]", flat: "text-mist" }[tone]
    : { up: "text-long", down: "text-short", flat: "text-muted" }[tone];
  return (
    <span className={`num inline-flex items-baseline gap-1 font-semibold ${colour}`}>
      <span className="sr-only">{changePct === null ? "no data" : WORD[tone]}</span>
      {arrow && <span aria-hidden="true">{arrow}</span>}
      <span>{text}</span>
    </span>
  );
}
