// Loading the package must not touch the file system: with `fs` rigged to throw, the import still works.
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", () => {
  throw new Error("node:fs was used at module load");
});
vi.mock("fs", () => {
  throw new Error("fs was used at module load");
});
vi.mock("dotenv", () => {
  throw new Error("dotenv was used at module load");
});

describe("@perpathon/client", () => {
  it("loads without fs, dotenv or the environment", async () => {
    const saved = { ...process.env };
    delete process.env.HELIUS_RPC_URL;
    delete process.env.PYTH_API_KEY;
    try {
      const client = await import("@perpathon/client");
      expect(client.PROGRAM_ID.toBase58()).toBe("2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq");
      expect(typeof client.tradeIxs).toBe("function");
      const server = await import("@perpathon/client/server");
      expect(typeof server.fetchProUpdate).toBe("function");
    } finally {
      process.env = saved;
    }
  });
});
