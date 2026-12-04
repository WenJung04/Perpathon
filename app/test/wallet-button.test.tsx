import { PublicKey } from "@solana/web3.js";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  publicKey: null as unknown,
  connecting: false,
  disconnect: vi.fn(async () => {}),
  setVisible: vi.fn(),
}));
vi.mock("@solana/wallet-adapter-react", () => ({
  useWallet: () => ({
    publicKey: state.publicKey,
    connecting: state.connecting,
    disconnect: state.disconnect,
  }),
}));
vi.mock("@solana/wallet-adapter-react-ui", () => ({
  useWalletModal: () => ({ setVisible: state.setVisible }),
}));

import { shortAddress, WalletButton } from "@/components/WalletButton";

const ADDRESS = "2GzUApfadEVe7pDQsm4we1oKt2r6HkgdSMkAQiYA3pVq";

describe("shortAddress", () => {
  it("keeps the first and last four characters", () => {
    expect(shortAddress(ADDRESS)).toBe("2GzU…3pVq");
    expect(shortAddress(ADDRESS)).toBe(`${ADDRESS.slice(0, 4)}…${ADDRESS.slice(-4)}`);
  });
});

describe("WalletButton", () => {
  beforeEach(() => {
    state.publicKey = null;
    state.connecting = false;
    state.disconnect.mockClear();
    state.setVisible.mockClear();
  });

  it("opens the wallet modal when nothing is connected", () => {
    render(<WalletButton />);
    fireEvent.click(screen.getByRole("button", { name: "Connect wallet" }));
    expect(state.setVisible).toHaveBeenCalledWith(true);
  });

  it("says Connecting while a wallet is connecting", () => {
    state.connecting = true;
    render(<WalletButton />);
    expect(screen.getByRole("button", { name: "Connecting" })).toBeInTheDocument();
  });

  it("shows the short address once connected, with a menu", () => {
    state.publicKey = new PublicKey(ADDRESS);
    render(<WalletButton />);
    const trigger = screen.getByRole("button", { name: `Wallet ${ADDRESS}` });
    expect(trigger).toHaveTextContent(shortAddress(ADDRESS));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Copy address" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Change wallet" }));
    expect(state.setVisible).toHaveBeenCalledWith(true);
  });

  it("disconnects from the menu", () => {
    state.publicKey = new PublicKey(ADDRESS);
    render(<WalletButton />);
    fireEvent.click(screen.getByRole("button", { name: `Wallet ${ADDRESS}` }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(state.disconnect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();
  });

  it("closes the menu on Escape and returns focus to the trigger", () => {
    state.publicKey = new PublicKey(ADDRESS);
    render(<WalletButton />);
    const trigger = screen.getByRole("button", { name: `Wallet ${ADDRESS}` });
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("button", { name: "Copy address" }), { key: "Escape" });
    expect(screen.queryByRole("button", { name: "Copy address" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
