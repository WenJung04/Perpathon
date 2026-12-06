"use client";

import { useWallet } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";

/** `7xKpQ…2mW` style: the first four and last four characters. */
export function shortAddress(address: string): string {
  return address.length > 9 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
}

const triggerClass =
  "inline-flex min-h-11 items-center rounded-full bg-course px-3.5 text-sm font-semibold text-onaccent hover:bg-finish";
const itemClass =
  "flex min-h-11 w-full items-center rounded-full px-3 text-left text-sm font-semibold text-ink hover:bg-raised";

/**
 * The header's wallet control. Disconnected it opens the connect-wallet modal; connected it shows the
 * short address and a small menu to copy the address, change wallet or disconnect.
 */
export function WalletButton() {
  const { publicKey, connecting, disconnect } = useWallet();
  const { setVisible } = useWalletModal();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const address = publicKey?.toBase58();

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) trigger.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, close]);

  useEffect(() => {
    if (!address) setOpen(false);
  }, [address]);

  if (!address) {
    return (
      <button type="button" className={triggerClass} onClick={() => setVisible(true)}>
        {connecting ? "Connecting" : "Connect wallet"}
      </button>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be refused; the address is still readable in the button.
    }
  };

  return (
    <div
      ref={root}
      className="relative"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          close(true);
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={triggerClass}
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`Wallet ${address}`}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="num">{shortAddress(address)}</span>
      </button>
      {open && (
        <div
          id={menuId}
          className="absolute right-0 top-full z-50 mt-2 w-52 rounded-xl border border-rule bg-panel p-1 shadow-lg"
        >
          <button type="button" className={itemClass} onClick={copy}>
            {copied ? "Address copied" : "Copy address"}
          </button>
          <button
            type="button"
            className={itemClass}
            onClick={() => {
              close();
              setVisible(true);
            }}
          >
            Change wallet
          </button>
          <button
            type="button"
            className={`${itemClass} text-short`}
            onClick={() => {
              close();
              void disconnect();
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}
