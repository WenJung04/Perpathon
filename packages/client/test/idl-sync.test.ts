// `scripts/build.sh` copies the IDL and the types into the package. A program change without a rebuild, or a
// rebuild whose copy was not committed, shows up here.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { repoFile } from "./helpers.ts";

const built = existsSync(fileURLToPath(new URL("../../../target/idl/perpathon.json", import.meta.url)));
const normalise = (text: string) => text.replaceAll("\r\n", "\n");

describe.skipIf(!built)("the committed IDL and types", () => {
  it("equal the program build in target/ (run ./scripts/build.sh to refresh them)", () => {
    expect(JSON.parse(repoFile("packages", "client", "src", "idl", "perpathon.json"))).toEqual(JSON.parse(repoFile("target", "idl", "perpathon.json")));
    expect(normalise(repoFile("packages", "client", "src", "idl", "perpathon.ts"))).toBe(normalise(repoFile("target", "types", "perpathon.ts")));
  });
});
