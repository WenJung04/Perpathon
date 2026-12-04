// The package carries committed copies of the IDLs, so that nothing reads target/ or the repo root at run time.
// - Perpathon's: `scripts/build.sh` copies `target/idl/perpathon.json` and `target/types/perpathon.ts` in. A program
//   change without a rebuild, or a rebuild whose copy was not committed, shows up here.
// - pm-AMM's: `idls/pm_amm.json` at the repo root is the source of truth (the program's `declare_program!(pm_amm)`
//   reads it there); `scripts/build.sh` copies it in.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { repoFile } from "./helpers.ts";

const repoPath = (...parts: string[]) => fileURLToPath(new URL(`../../../${parts.join("/")}`, import.meta.url));
const built = existsSync(repoPath("target", "idl", "perpathon.json"));
const normalise = (text: string) => text.replaceAll("\r\n", "\n");

describe("the committed IDL copies", () => {
  it("pm_amm.json is byte-identical to idls/pm_amm.json (run ./scripts/build.sh to refresh it)", () => {
    const source = readFileSync(repoPath("idls", "pm_amm.json"));
    const copy = readFileSync(repoPath("packages", "client", "src", "idl", "pm_amm.json"));
    expect(source.length).toBeGreaterThan(1_000);
    expect(copy.equals(source)).toBe(true);
  });

  it.skipIf(!built)("perpathon.json and perpathon.ts equal the program build in target/ (run ./scripts/build.sh)", () => {
    expect(JSON.parse(repoFile("packages", "client", "src", "idl", "perpathon.json"))).toEqual(JSON.parse(repoFile("target", "idl", "perpathon.json")));
    expect(normalise(repoFile("packages", "client", "src", "idl", "perpathon.ts"))).toBe(normalise(repoFile("target", "types", "perpathon.ts")));
  });
});
