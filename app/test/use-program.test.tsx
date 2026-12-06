import { PROGRAM_ID } from "@perpathon/client";
import { Keypair } from "@solana/web3.js";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const wallet = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@solana/wallet-adapter-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@solana/wallet-adapter-react")>()),
  useAnchorWallet: () => wallet.current,
}));

import { Providers } from "@/components/Providers";
import { useProgram } from "@/lib/hooks/useProgram";

const wrapper = ({ children }: { children: ReactNode }) => <Providers>{children}</Providers>;

describe("useProgram", () => {
  it("is the Perpathon program, read-only with no wallet", () => {
    wallet.current = undefined;
    const { result } = renderHook(() => useProgram(), { wrapper });
    expect(result.current.programId.equals(PROGRAM_ID)).toBe(true);
    // the relay on the page's own origin, never an RPC provider's address
    expect(result.current.provider.connection.rpcEndpoint).toBe(`${window.location.origin}/api/rpc`);
    // a throwaway key stands in for the wallet; it never signs anything
    expect(result.current.provider.publicKey).toBeDefined();
  });

  it("is bound to the connected wallet and keeps one instance per wallet", () => {
    const key = Keypair.generate().publicKey;
    wallet.current = {
      publicKey: key,
      signTransaction: async (tx: unknown) => tx,
      signAllTransactions: async (txs: unknown[]) => txs,
    };
    const { result, rerender } = renderHook(() => useProgram(), { wrapper });
    expect(result.current.provider.publicKey?.equals(key)).toBe(true);
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
