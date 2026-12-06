import { describe, expect, it } from "vitest";
import { DEFAULT_RPC_URL, explicitRpcUrl, rpcEndpoint } from "@/lib/env";

describe("explicitRpcUrl", () => {
  it("is nothing when NEXT_PUBLIC_RPC_URL is unset or blank", () => {
    expect(explicitRpcUrl(undefined)).toBeNull();
    expect(explicitRpcUrl("")).toBeNull();
    expect(explicitRpcUrl("   ")).toBeNull();
  });

  it("uses an http(s) URL as given", () => {
    expect(explicitRpcUrl("https://rpc.example.com/?k=1")).toBe("https://rpc.example.com/?k=1");
    expect(explicitRpcUrl("http://127.0.0.1:8899")).toBe("http://127.0.0.1:8899");
  });

  it("is nothing for anything else", () => {
    expect(explicitRpcUrl("not a url")).toBeNull();
    expect(explicitRpcUrl("ws://localhost:8900")).toBeNull();
  });
});

describe("rpcEndpoint", () => {
  it("is the relay on the page's own origin, so no RPC key ever reaches the browser", () => {
    expect(rpcEndpoint(undefined, "https://perpathon.vercel.app")).toBe("https://perpathon.vercel.app/api/rpc");
    expect(rpcEndpoint(undefined, "http://localhost:3000")).toBe("http://localhost:3000/api/rpc");
  });

  it("is NEXT_PUBLIC_RPC_URL when one is set (it is public: a throwaway key only)", () => {
    expect(rpcEndpoint("https://rpc.example.com/?k=1", "https://perpathon.vercel.app")).toBe("https://rpc.example.com/?k=1");
  });

  it("ignores a NEXT_PUBLIC_RPC_URL that is not an http(s) URL", () => {
    expect(rpcEndpoint("ws://localhost:8900", "https://perpathon.vercel.app")).toBe("https://perpathon.vercel.app/api/rpc");
  });

  it("is the public devnet node while the page is rendered on the server (nothing is read there)", () => {
    expect(DEFAULT_RPC_URL).toBe("https://api.devnet.solana.com");
    expect(rpcEndpoint(undefined, null)).toBe(DEFAULT_RPC_URL);
  });
});
