/* eslint-disable @next/next/no-img-element -- fixed-size local logo files: next/image would add nothing. */

type Item = {
  name: string;
  href: string;
  /** The official file under `public/logos/` (see SOURCES.md there). */
  logo: string;
  /** The logo already contains the company's name, so no name is written beside it. */
  wordmark?: boolean;
  /** The official file is white or black (the globals.css rules invert it where it would vanish); coloured files are left alone. */
  tone?: "white" | "black";
  height: number;
};

/** What Perpathon is actually built with, and nothing else. */
export const BUILT_WITH: readonly Item[] = [
  { name: "Solana", href: "https://solana.com", logo: "/logos/solana.svg", height: 24 },
  { name: "Anchor", href: "https://www.anchor-lang.com", logo: "/logos/anchor.png", height: 26 },
  { name: "Pyth", href: "https://pyth.network", logo: "/logos/pyth.svg", tone: "white", height: 26 },
  { name: "PREDICT pm-AMM", href: "https://predict-pm-amm.dev", logo: "/logos/predict.png", height: 26 },
  { name: "Helius", href: "https://www.helius.dev", logo: "/logos/helius.svg", wordmark: true, tone: "white", height: 22 },
  { name: "Vercel", href: "https://vercel.com", logo: "/logos/vercel.svg", tone: "white", height: 20 },
  { name: "TradingView", href: "https://www.tradingview.com/lightweight-charts/", logo: "/logos/tradingview.svg", wordmark: true, tone: "black", height: 20 },
  { name: "Next.js", href: "https://nextjs.org", logo: "/logos/nextjs.svg", height: 26 },
  { name: "Rust", href: "https://www.rust-lang.org", logo: "/logos/rust.svg", tone: "white", height: 28 },
];

function Items({ copy }: { copy: boolean }) {
  return (
    <ul className="built-list" aria-hidden={copy ? "true" : undefined}>
      {BUILT_WITH.map((item) => (
        <li key={item.name}>
          <a
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
            tabIndex={copy ? -1 : undefined}
            className="built-item"
          >
            <img
              src={item.logo}
              alt={item.name}
              height={item.height}
              data-tone={item.tone}
              style={{ height: item.height, width: "auto" }}
            />
            {!item.wordmark && <span aria-hidden="true">{item.name}</span>}
          </a>
        </li>
      ))}
    </ul>
  );
}

/**
 * The lobby's "Built with" strip: logos that slide left in a seamless loop (the list twice in one track, moved by half of
 * its width), faded at both edges, still while hovered or focused, and not moving at all for people who ask for less
 * motion. The second copy is for the loop only, so assistive technology and the tab key skip it.
 */
export function BuiltWith() {
  return (
    <section aria-label="Built with" className="flex flex-col gap-3">
      <p className="m-0 text-xs font-semibold uppercase tracking-[0.18em] text-muted">Built with</p>
      <div className="built-mask">
        <div className="built-track">
          <Items copy={false} />
          <Items copy />
        </div>
      </div>
    </section>
  );
}
