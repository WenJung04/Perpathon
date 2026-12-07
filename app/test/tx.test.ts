// @vitest-environment node
import type { ProUpdate } from "@perpathon/client";
import { computeLimitIx } from "@perpathon/client";
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CRANK_MAX_AGE_US,
  PRICE_FETCH_TIMEOUT_MS,
  TRADE_MAX_AGE_US,
  UserFacingError,
  fetchPriceUpdate,
  sendPriced,
  sendTx,
  toUserFacing,
  type PricedWallet,
  type TxConnection,
} from "@/lib/tx";
import { jsonResponse } from "./pro-fixture";

const payer = Keypair.generate();
const to = Keypair.generate().publicKey;
const transferIx = (lamports = 1): TransactionInstruction =>
  SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports });

const CHAIN_NOW_MS = 1_800_000_000_000;
const updateAt = (timestampUs: number): ProUpdate => ({
  messageHex: "00",
  timestampUs: String(timestampUs),
  prices: { SOL: 100, BTC: 100_000, ETH: 4_000 },
  feeds: {
    SOL: { price: "10000000000", exponent: -8 },
    BTC: { price: "10000000000000", exponent: -8 },
    ETH: { price: "400000000000", exponent: -8 },
  },
});
/** An update stamped `agoMs` before the chain's `CHAIN_NOW_MS`. */
const fresh = (agoMs = 500): ProUpdate => updateAt((CHAIN_NOW_MS - agoMs) * 1_000);
const chainClock = { nowMs: () => CHAIN_NOW_MS };

function stubWallet(over: Partial<PricedWallet> = {}) {
  const signTransaction = vi.fn(async (tx: Transaction) => {
    tx.partialSign(payer);
    return tx;
  });
  const wallet = { publicKey: payer.publicKey, signTransaction, ...over } as unknown as PricedWallet;
  return { wallet, signTransaction };
}

type Statuses = Awaited<ReturnType<TxConnection["getSignatureStatuses"]>>;
const confirmed: Statuses = { context: { slot: 1 }, value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }] };
function stubConnection() {
  return {
    getLatestBlockhash: vi.fn<TxConnection["getLatestBlockhash"]>(async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 1_000,
    })),
    sendRawTransaction: vi.fn<TxConnection["sendRawTransaction"]>(async () => "SIGNATURE"),
    getSignatureStatuses: vi.fn<TxConnection["getSignatureStatuses"]>(async () => confirmed),
    getBlockHeight: vi.fn<TxConnection["getBlockHeight"]>(async () => 10),
  } satisfies TxConnection;
}

/** What web3.js throws when the simulation of a send fails: a message and the program log. */
const simulationError = (message: string, logs: string[] = []) => Object.assign(new Error(message), { logs });
const STALE = () => simulationError("Simulation failed. Error processing Instruction 1: custom program error: 0x1770", ["Program log: AnchorError ... Error Code: StalePrice. Error Number: 6000."]);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => jsonResponse(fresh()));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const base = () => {
  const { wallet, signTransaction } = stubWallet();
  const connection = stubConnection();
  return { wallet, signTransaction, connection, options: { wallet, connection, clock: chainClock, fetch: fetchMock as unknown as typeof fetch, pollMs: 0, refetchPauseMs: 0 } };
};

describe("fetchPriceUpdate", () => {
  it("asks /api/price, with notBeforeUs when given, and returns the update", async () => {
    const update = fresh();
    fetchMock.mockResolvedValueOnce(jsonResponse(update)).mockResolvedValueOnce(jsonResponse(update));
    await expect(fetchPriceUpdate({ fetch: fetchMock as unknown as typeof fetch })).resolves.toEqual(update);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/price");
    await fetchPriceUpdate({ notBeforeUs: 1_796_364_519_600_000n, fetch: fetchMock as unknown as typeof fetch });
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/price?notBeforeUs=1796364519600000");
  });

  it("gives up after the timeout and aborts the request (a hanging Pyth must not hold the route)", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hanging = vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    });
    expect(PRICE_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(8_000);
    expect(PRICE_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
    const result = fetchPriceUpdate({ fetch: hanging as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(PRICE_FETCH_TIMEOUT_MS - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    const error = (await result) as UserFacingError;
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.code).toBe("timeout");
    expect(error.message).toMatch(/too long|slow/i);
  });

  it.each([
    [502, "prices-unavailable", "Prices are unavailable, try again"],
    [429, "rate-limited", "Too many price requests, wait a moment and try again"],
    [400, "prices-unavailable", "Prices are unavailable, try again"],
  ])("maps HTTP %i to a short message", async (status, code, message) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "UPSTREAM-DETAIL https://example.test/?key=abc" }, status));
    const error = (await fetchPriceUpdate({ fetch: fetchMock as unknown as typeof fetch }).catch((e: unknown) => e)) as UserFacingError;
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.code).toBe(code);
    expect(error.message).toBe(message);
  });

  it("treats a network failure or a malformed body as prices unavailable", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(fetchPriceUpdate({ fetch: fetchMock as unknown as typeof fetch })).rejects.toMatchObject({ code: "prices-unavailable" });
    fetchMock.mockResolvedValueOnce(jsonResponse({ hello: "world" }));
    await expect(fetchPriceUpdate({ fetch: fetchMock as unknown as typeof fetch })).rejects.toMatchObject({ code: "prices-unavailable" });
  });
});

describe("sendTx", () => {
  it("signs with the wallet, sends the signed transaction and waits for confirmation", async () => {
    const { wallet, signTransaction, connection } = base();
    const { signature } = await sendTx([transferIx(7)], { wallet, connection, pollMs: 0 });
    expect(signature).toBe("SIGNATURE");
    expect(signTransaction).toHaveBeenCalledTimes(1);
    const sent = Transaction.from(connection.sendRawTransaction.mock.calls[0]![0] as Buffer);
    expect(sent.feePayer?.equals(payer.publicKey)).toBe(true);
    expect(sent.instructions).toHaveLength(1);
    expect(sent.verifySignatures()).toBe(true);
    expect(connection.sendRawTransaction.mock.calls[0]![1]).toMatchObject({ preflightCommitment: "confirmed" });
  });

  it("puts the instructions in `before` first, then signs with extra signers too", async () => {
    const { wallet, connection } = base();
    const extra = Keypair.generate();
    const ix = SystemProgram.transfer({ fromPubkey: extra.publicKey, toPubkey: to, lamports: 1 });
    await sendTx([ix], { wallet, connection, pollMs: 0, before: [computeLimitIx(400_000)], extraSigners: [extra] });
    const sent = Transaction.from(connection.sendRawTransaction.mock.calls[0]![0] as Buffer);
    expect(sent.instructions.map((i) => i.programId.toBase58())).toEqual([
      "ComputeBudget111111111111111111111111111111",
      SystemProgram.programId.toBase58(),
    ]);
    expect(sent.signatures.some((s) => s.publicKey.equals(extra.publicKey) && s.signature)).toBe(true);
  });

  it("needs a connected wallet that can sign", async () => {
    const connection = stubConnection();
    await expect(sendTx([transferIx()], { wallet: { publicKey: null } as PricedWallet, connection })).rejects.toMatchObject({
      code: "no-wallet",
      message: "Connect a wallet first",
    });
    await expect(sendTx([transferIx()], { wallet: { publicKey: payer.publicKey } as PricedWallet, connection })).rejects.toMatchObject({
      code: "no-wallet",
    });
    expect(connection.getLatestBlockhash).not.toHaveBeenCalled();
  });

  it("puts up with failing status reads while the transaction confirms", async () => {
    const { wallet, connection } = base();
    connection.getSignatureStatuses.mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503"));
    await expect(sendTx([transferIx()], { wallet, connection, pollMs: 0 })).resolves.toEqual({ signature: "SIGNATURE" });
    expect(connection.getSignatureStatuses).toHaveBeenCalledTimes(3);
  });

  it("keeps polling until the status shows up", async () => {
    const { wallet, connection } = base();
    connection.getSignatureStatuses
      .mockResolvedValueOnce({ context: { slot: 1 }, value: [null] })
      .mockResolvedValueOnce({ context: { slot: 2 }, value: [{ slot: 2, confirmations: 0, err: null, confirmationStatus: "processed" }] });
    await expect(sendTx([transferIx()], { wallet, connection, pollMs: 0 })).resolves.toEqual({ signature: "SIGNATURE" });
    expect(connection.getSignatureStatuses).toHaveBeenCalledTimes(3);
  });

  it("says so, with the signature, when the status cannot be read five times in a row", async () => {
    const { wallet, connection } = base();
    connection.getSignatureStatuses.mockRejectedValue(new Error("RPC down at https://rpc.example/?api-key=SECRET"));
    const error = (await sendTx([transferIx()], { wallet, connection, pollMs: 0 }).catch((e: unknown) => e)) as UserFacingError;
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.code).toBe("not-confirmed");
    expect(error.signature).toBe("SIGNATURE");
    expect(error.message).not.toContain("SECRET");
    expect(connection.getSignatureStatuses).toHaveBeenCalledTimes(5);
  });

  it("reports a transaction whose blockhash expired without landing", async () => {
    const { wallet, connection } = base();
    connection.getSignatureStatuses.mockResolvedValue({ context: { slot: 1 }, value: [null] });
    connection.getBlockHeight.mockResolvedValue(1_001);
    await expect(sendTx([transferIx()], { wallet, connection, pollMs: 0 })).rejects.toMatchObject({ code: "expired" });
  });

  it("reports a transaction that landed and failed", async () => {
    const { wallet, connection } = base();
    connection.getSignatureStatuses.mockResolvedValue({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: { InstructionError: [0, { Custom: 6010 }] }, confirmationStatus: "confirmed" }],
    });
    await expect(sendTx([transferIx()], { wallet, connection, pollMs: 0 })).rejects.toMatchObject({
      code: "program",
      message: "Trade exceeds the maximum leverage",
    });
  });
});

describe("sendPriced", () => {
  it("fetches a price, builds with it, signs, sends and confirms", async () => {
    const { signTransaction, connection, options } = base();
    const build = vi.fn((_update: ProUpdate) => [transferIx(3)]);
    const result = await sendPriced(build, { ...options, notBeforeUs: 42n });
    expect(result.signature).toBe("SIGNATURE");
    expect(result.update.timestampUs).toBe(fresh().timestampUs);
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0]![0].timestampUs).toBe(fresh().timestampUs);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/price?notBeforeUs=42");
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(connection.sendRawTransaction).toHaveBeenCalledTimes(1);
  });

  it("retries once on a stale-price error 6000 with a fresh price and a new signature", async () => {
    const { signTransaction, connection, options } = base();
    connection.sendRawTransaction.mockRejectedValueOnce(STALE());
    const build = vi.fn((_update: ProUpdate) => [transferIx()]);
    await expect(sendPriced(build, { ...options, retries: 1 })).resolves.toMatchObject({ signature: "SIGNATURE" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(build).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledTimes(2);
    expect(connection.sendRawTransaction).toHaveBeenCalledTimes(2);
  });

  it("retries on 6000 reported by the confirmation too", async () => {
    const { connection, options } = base();
    connection.getSignatureStatuses.mockResolvedValueOnce({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: { InstructionError: [1, { Custom: 6000 }] }, confirmationStatus: "confirmed" }],
    });
    await expect(sendPriced(() => [transferIx()], options)).resolves.toMatchObject({ signature: "SIGNATURE" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces 'Prices moved, try again' once the retries are used up", async () => {
    const { signTransaction, connection, options } = base();
    connection.sendRawTransaction.mockRejectedValue(STALE());
    const error = (await sendPriced(() => [transferIx()], { ...options, retries: 1 }).catch((e: unknown) => e)) as UserFacingError;
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error.message).toBe("Prices moved, try again");
    expect(error.code).toBe("prices-moved");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });

  it("retries once by default, and not at all with retries: 0", async () => {
    const first = base();
    first.connection.sendRawTransaction.mockRejectedValue(STALE());
    await expect(sendPriced(() => [transferIx()], first.options)).rejects.toThrow("Prices moved, try again");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    const second = base();
    second.connection.sendRawTransaction.mockRejectedValue(STALE());
    await expect(sendPriced(() => [transferIx()], { ...second.options, retries: 0 })).rejects.toThrow("Prices moved, try again");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry other program errors, and shows the program's own message", async () => {
    const { connection, options } = base();
    connection.sendRawTransaction.mockRejectedValue(simulationError("Simulation failed: custom program error: 0x177a"));
    const error = (await sendPriced(() => [transferIx()], options).catch((e: unknown) => e)) as UserFacingError;
    expect(error.message).toBe("Trade exceeds the maximum leverage");
    expect(error.code).toBe("program");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry or send when the wallet rejects the request", async () => {
    const { connection, options, signTransaction } = base();
    signTransaction.mockRejectedValue(Object.assign(new Error("User rejected the request."), { name: "WalletSignTransactionError" }));
    const error = (await sendPriced(() => [transferIx()], options).catch((e: unknown) => e)) as UserFacingError;
    expect(error.code).toBe("rejected");
    expect(error.message).toBe("You cancelled the request in your wallet");
    expect(connection.sendRawTransaction).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("tells a wallet without SOL from a wallet without test USDC", async () => {
    const sol = base();
    sol.connection.sendRawTransaction.mockRejectedValue(
      simulationError("Simulation failed", ["Attempt to debit an account but found no record of a prior credit."]),
    );
    await expect(sendPriced(() => [transferIx()], sol.options)).rejects.toMatchObject({ code: "insufficient-sol" });

    const usdc = base();
    usdc.connection.sendRawTransaction.mockRejectedValue(
      simulationError("Simulation failed: custom program error: 0x1", ["Program log: Error: insufficient funds"]),
    );
    const error = (await sendPriced(() => [transferIx()], usdc.options).catch((e: unknown) => e)) as UserFacingError;
    expect(error.code).toBe("insufficient-usdc");
    expect(error.message).toMatch(/test USDC/);
  });

  it("surfaces a hanging price fetch as a timeout, without signing", async () => {
    vi.useFakeTimers();
    const { signTransaction, options } = base();
    const hanging = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    const result = sendPriced(() => [transferIx()], { ...options, fetch: hanging as unknown as typeof fetch }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(PRICE_FETCH_TIMEOUT_MS);
    expect(await result).toMatchObject({ code: "timeout" });
    expect(signTransaction).not.toHaveBeenCalled();
  });

  describe("freshness is judged by the chain clock, not Date.now()", () => {
    it("fetches again, without using a retry, when the price is older than the program's window on chain time", async () => {
      const { signTransaction, options } = base();
      fetchMock.mockResolvedValueOnce(jsonResponse(fresh(TRADE_MAX_AGE_US / 1_000 + 20_000)));
      await sendPriced(() => [transferIx()], { ...options, retries: 0 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signTransaction).toHaveBeenCalledTimes(1);
    });

    it("uses the crank window (5 s) when asked", async () => {
      const { options } = base();
      fetchMock.mockResolvedValueOnce(jsonResponse(fresh(7_000)));
      await sendPriced(() => [transferIx()], { ...options, maxAgeUs: CRANK_MAX_AGE_US });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // the same 7 s old price is fine for a trade
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(jsonResponse(fresh(7_000)));
      await sendPriced(() => [transferIx()], options);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("ignores a local clock that disagrees with the chain's", async () => {
      // This machine thinks it is 2030, long after the price; the chain clock says the price is half a second old.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      const { options } = base();
      await sendPriced(() => [transferIx()], options);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("does not call a price from slightly ahead of the chain stale (Pyth runs ahead of the cluster)", async () => {
      const { options } = base();
      fetchMock.mockResolvedValueOnce(jsonResponse(fresh(-1_500)));
      await sendPriced(() => [transferIx()], options);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("lets the chain decide after two extra fetches: a clock that is wrong must not block sending", async () => {
      const { signTransaction, connection, options } = base();
      fetchMock.mockImplementation(async () => jsonResponse(fresh(60_000)));
      await expect(sendPriced(() => [transferIx()], { ...options, retries: 0 })).resolves.toMatchObject({ signature: "SIGNATURE" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(signTransaction).toHaveBeenCalledTimes(1);
      expect(connection.sendRawTransaction).toHaveBeenCalledTimes(1);
    });

    it("fetches again when the update is from before notBeforeUs", async () => {
      const { options } = base();
      const deadlineUs = (CHAIN_NOW_MS - 800) * 1_000;
      fetchMock.mockResolvedValueOnce(jsonResponse(fresh(1_000)));
      await sendPriced(() => [transferIx()], { ...options, notBeforeUs: deadlineUs });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![0]).toBe(`/api/price?notBeforeUs=${deadlineUs}`);
    });

    it("skips the chain check when no clock is given", async () => {
      const { options } = base();
      const { clock: _clock, ...withoutClock } = options;
      fetchMock.mockResolvedValue(jsonResponse(fresh(120_000)));
      await sendPriced(() => [transferIx()], withoutClock);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe("toUserFacing", () => {
  it("passes a UserFacingError through", () => {
    const original = new UserFacingError("timeout", "slow");
    expect(toUserFacing(original)).toBe(original);
  });

  it("never shows an unknown error's own text (it may hold an RPC URL)", () => {
    const error = toUserFacing(new Error("fetch failed for https://rpc.example/?api-key=SECRET123"));
    expect(error.code).toBe("unknown");
    expect(error.message).not.toContain("SECRET123");
    expect(error.message).toBe("Something went wrong, try again");
  });

  it.each([
    ["User rejected the request.", "rejected"],
    ["Transaction was not confirmed in 30.00 seconds", "not-confirmed"],
    ["Blockhash not found", "expired"],
    ["failed to send transaction: Transaction simulation failed: Error processing Instruction 0: insufficient lamports 100, need 5000", "insufficient-sol"],
  ])("recognises %j as %s", (message, code) => {
    expect(toUserFacing(new Error(message)).code).toBe(code);
  });

  it("maps the program's error codes through its IDL", () => {
    expect(toUserFacing(new Error("custom program error: 0x1770")).code).toBe("prices-moved");
    expect(toUserFacing(new Error('{"InstructionError":[0,{"Custom":6006}]}')).message).toBe("The current stage is closed for trading");
    expect(toUserFacing(new Error("custom program error: 0x1777")).message).toBe("Checkpoint is not due yet");
  });
});
