// The package must load in a browser: no fs, dotenv, path, process.env or import.meta.dirname, and nothing
// that bundles a Node built-in. Checked on the sources and on a real browser bundle.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : full.endsWith(".ts") ? [full] : [];
  });
}

describe("browser safety of the sources", () => {
  const files = sources(SRC);

  it("finds the modules of the layout", () => {
    const names = files.map((f) => path.relative(SRC, f).replaceAll("\\", "/")).sort();
    for (const expected of ["index.ts", "builders.ts", "accounts.ts", "pda.ts", "pmAmm.ts", "ed25519.ts", "types.ts", "server/pyth.ts", "idl/perpathon.ts"]) {
      expect(names).toContain(expected);
    }
  });

  it.each(files.map((f) => [path.relative(SRC, f).replaceAll("\\", "/"), f]))("%s has no Node-only API", (_name, file) => {
    // comments do not count
    const code = readFileSync(file!, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
    expect(code).not.toMatch(/from\s+["'](node:)?(fs|path|os|child_process|url|module|crypto)(\/\w+)?["']/);
    expect(code).not.toMatch(/from\s+["']dotenv["']/);
    expect(code).not.toMatch(/\bprocess\.env\b/);
    expect(code).not.toMatch(/import\.meta\.(dirname|filename)/);
    expect(code).not.toMatch(/\breadFileSync\b|\bwriteFileSync\b/);
  });
});

// Anchor's browser build keeps `NodeWallet.local()`, which does `require("fs")` and `require("process")` inside a
// function that nothing here calls; bundlers stub those (Next.js maps fs to false). They are the only Node
// built-ins allowed, and only from that file.
const ALLOWED_EXTERNAL = new Set(["fs", "process"]);

describe("a browser bundle", () => {
  for (const entry of ["index.ts", "server/pyth.ts"]) {
    it(`of ${entry} resolves without any Node built-in of its own`, async () => {
      const result = await build({
        entryPoints: [path.join(SRC, entry)],
        bundle: true,
        write: false,
        platform: "browser",
        format: "esm",
        logLevel: "silent",
        metafile: true,
        external: [...ALLOWED_EXTERNAL],
        define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
      });
      expect(result.errors).toEqual([]);
      const inputs = Object.keys(result.metafile.inputs);
      for (const [file, input] of Object.entries(result.metafile.inputs)) {
        for (const imported of input.imports.filter((i) => i.external)) {
          expect(ALLOWED_EXTERNAL.has(imported.path), `${file} imports ${imported.path}`).toBe(true);
          expect(file.replaceAll("\\", "/"), `${imported.path} from ${file}`).toContain("node_modules/@anchor-lang/core/dist/browser/");
        }
      }
      expect(inputs.some((i) => /node:|dotenv|pyth-lazer-solana-sdk/.test(i))).toBe(false);
      const text = result.outputFiles[0]!.text;
      expect(text).not.toMatch(/import\.meta\.dirname/);
      expect(text).not.toMatch(/require\(["']node:/);
    });
  }
});
