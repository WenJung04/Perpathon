"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useState } from "react";
import { FaucetError, FAUCET_UNREACHABLE, requestTestUsdc } from "@/lib/faucet";
import type { Funds } from "@/lib/hooks/useFunds";

export const SOL_FAUCET_URL = "https://faucet.solana.com";

type Notice = { kind: "ok" | "error"; text: string } | null;

/**
 * The navy "Get started" strip. It is the target of the header's "Get test USDC" link (`#get-started`):
 * one click asks the faucet route for test mUSDC for the connected wallet; devnet SOL comes from faucet.solana.com.
 */
export function GetStarted({ funds }: { funds: Pick<Funds, "refresh"> }) {
  const { publicKey } = useWallet();
  const { setVisible } = useWalletModal();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);

  const onClick = async () => {
    if (!publicKey) {
      setVisible(true);
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await requestTestUsdc(publicKey.toBase58());
      setNotice({ kind: "ok", text: "Test USDC is on its way. It shows up in a few seconds." });
      void funds.refresh();
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof FaucetError ? error.message : FAUCET_UNREACHABLE });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      id="get-started"
      aria-label="Get started"
      className="flex flex-wrap items-center gap-x-6 gap-y-4 rounded-[14px] border border-line bg-panel px-5 py-[22px] text-ink sm:px-6"
    >
      <p className="m-0 flex-[1_1_360px] text-[17px]">New here? Grab 1,000 test USDC and a little devnet SOL, then join any race.</p>
      <button
        type="button"
        disabled={busy}
        aria-busy={busy}
        onClick={onClick}
        className="inline-flex min-h-11 items-center rounded-full bg-course px-[18px] py-3 font-bold text-onaccent hover:bg-finish disabled:opacity-60"
      >
        {busy ? "Asking the faucet" : publicKey ? "Get test USDC" : "Connect a wallet to get test USDC"}
      </button>
      <a
        href={SOL_FAUCET_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex min-h-11 items-center font-semibold text-ink underline hover:text-finish"
      >
        Get devnet SOL
      </a>
      {notice && (
        <p role={notice.kind === "ok" ? "status" : "alert"} className={`m-0 basis-full font-semibold ${notice.kind === "ok" ? "text-ink" : "text-finish"}`}>
          {notice.text}
        </p>
      )}
    </section>
  );
}
