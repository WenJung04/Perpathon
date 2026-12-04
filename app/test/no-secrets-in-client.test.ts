// Server-only secrets must never be named in code the browser can reach: components, hooks, pages and the
// shared lib. Only `lib/server/**` and `app/api/**` (route handlers) may read them.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const SERVER_ONLY = [/^lib[\\/]server[\\/]/, /^app[\\/]api[\\/]/];
const SOURCE = /\.(ts|tsx|css)$/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : SOURCE.test(name) ? [full] : [];
  });
}

describe("client code", () => {
  const files = ["app", "components", "lib"]
    .flatMap((d) => walk(path.join(ROOT, d)))
    .map((f) => path.relative(ROOT, f))
    .filter((f) => !SERVER_ONLY.some((re) => re.test(f)));

  it("finds the client sources", () => {
    expect(files).toContain(path.join("components", "SiteHeader.tsx"));
    expect(files).toContain(path.join("lib", "env.ts"));
  });

  it.each(files)("%s does not reference a server secret", (file) => {
    const text = readFileSync(path.join(ROOT, file), "utf8");
    expect(text).not.toMatch(/PYTH_API_KEY|HELIUS_RPC_URL|NEXT_PUBLIC_PYTH|NEXT_PUBLIC_HELIUS/);
  });
});
