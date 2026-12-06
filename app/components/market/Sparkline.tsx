const WIDTH = 120;
const HEIGHT = 36;
const PAD = 2;

const STROKE = { up: "stroke-long", down: "stroke-short", flat: "stroke-muted" } as const;

/** The path of `points` scaled into the box. A flat series is a straight line through the middle. */
function pathOf(points: number[]): string {
  const min = Math.min(...points);
  const span = Math.max(...points) - min;
  const step = (WIDTH - 2 * PAD) / (points.length - 1);
  return points
    .map((p, i) => {
      const y = span === 0 ? HEIGHT / 2 : HEIGHT - PAD - ((p - min) / span) * (HEIGHT - 2 * PAD);
      return `${(PAD + i * step).toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

/**
 * A tiny line chart of the last 24 hours. With fewer than two points it keeps its size and draws nothing (and hides itself
 * from screen readers: a label with no line behind it would mislead).
 */
export function Sparkline({ points, tone, label }: { points: number[]; tone: "up" | "down" | "flat"; label: string }) {
  const drawn = points.length >= 2;
  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
      preserveAspectRatio="none"
      className="h-9 w-full"
      {...(drawn ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {drawn && <polyline points={pathOf(points)} fill="none" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" className={STROKE[tone]} />}
    </svg>
  );
}
