import { render, screen } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HowItWorks } from "@/components/lobby/HowItWorks";

describe("How a race works", () => {
  it("names no checkpoint number, because races have different numbers of checkpoints", () => {
    render(<HowItWorks />);
    expect(screen.getByText(/After the last checkpoint/)).toBeInTheDocument();
    expect(screen.queryByText(/checkpoint 4/i)).toBeNull();
  });

  it("says what happens to a runner who does not trade in a stage, and who is cut first", () => {
    render(<HowItWorks />);
    expect(screen.getByText(/in every stage, or you are cut first/)).toBeInTheDocument();
    expect(screen.getByText(/idle runners go first, then the bottom quarter/)).toBeInTheDocument();
  });

  it("does not repeat the settlement promise that the hero and the markets panel already make", () => {
    render(<HowItWorks />);
    expect(screen.queryByText(/nobody can/i)).toBeNull();
    expect(screen.queryByText(/fix them/i)).toBeNull();
    expect(screen.getByText(/Bet YES or NO on whether a runner makes it to the finish/)).toBeInTheDocument();
  });
});

/** Every .tsx under components/, as [file, line] for the lines that are code or text a visitor can read (not comments). */
function visibleLines(): [string, string][] {
  const root = path.join(__dirname, "..", "components");
  const out: [string, string][] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx")) {
        for (const line of readFileSync(full, "utf8").split("\n")) {
          const t = line.trim();
          if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
          out.push([path.relative(root, full), line]);
        }
      }
    }
  };
  walk(root);
  return out;
}

describe("the token's name", () => {
  it("is 'mUSDC' wherever a visitor reads it (the name the judges know from PREDICT), never 'test USDC'", () => {
    const offenders = visibleLines().filter(([, line]) => /\btest\s+m?USDC\b/i.test(line));
    expect(offenders).toEqual([]);
  });
});

describe("loading errors", () => {
  it("all end with the same promise, 'We will keep trying', or say nothing will retry", () => {
    const offenders = visibleLines().filter(([, line]) => /trying again/i.test(line));
    expect(offenders).toEqual([]);
  });
});
