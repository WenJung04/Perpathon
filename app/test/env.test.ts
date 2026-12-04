import { describe, expect, it } from "vitest";
import { DEFAULT_RPC_URL, publicRpcUrl } from "@/lib/env";

describe("publicRpcUrl", () => {
  it("defaults to the public devnet node", () => {
    expect(DEFAULT_RPC_URL).toBe("https://api.devnet.solana.com");
    expect(publicRpcUrl(undefined)).toBe(DEFAULT_RPC_URL);
    expect(publicRpcUrl("")).toBe(DEFAULT_RPC_URL);
    expect(publicRpcUrl("   ")).toBe(DEFAULT_RPC_URL);
  });

  it("uses an http(s) URL as given", () => {
    expect(publicRpcUrl("https://rpc.example.com/?k=1")).toBe("https://rpc.example.com/?k=1");
    expect(publicRpcUrl("http://127.0.0.1:8899")).toBe("http://127.0.0.1:8899");
  });

  it("falls back to the default for anything else", () => {
    expect(publicRpcUrl("not a url")).toBe(DEFAULT_RPC_URL);
    expect(publicRpcUrl("ws://localhost:8900")).toBe(DEFAULT_RPC_URL);
  });
});
