// Offline tests of the retry logic, with a stubbed `fetch` and a stubbed
// connection (no network, no key, no SOL):
//
//   npm run test:scripts
//
// - the Pyth Pro request (`fetchProUpdate`): a network error, a 5xx and a 429
//   are tried again, up to 3 tries; a 4xx is not
// - `confirmSignature`: a failed status read is tried again (5 in a row at most)
//   until the blockhash expires; a failed or expired transaction is final
// - `sendPriced`: a fresh price per attempt, retried only when a test of the whole log says so
// - `mask`: the whole RPC URL, its key and the Pro key
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { perpathonError, PM_AMM_PROGRAM_ID, PROGRAM_ID, startLeagueIx, type ProUpdate } from "@perpathon/client";
import { Keypair, type Connection } from "@solana/web3.js";
import { confirmSignature, CONFIRM_MAX_READ_FAILURES, sendPriced } from "./client.ts";
import { fetchProUpdate, marksE6, mask, REPO_ROOT } from "./pyth.ts";

const PRO_KEY = "test-pro-key-0123456789";
const RPC_KEY = "rpc-secret-key-9876543210";
const RPC_URL = `https://devnet.example.invalid/?api-key=${RPC_KEY}`;

describe("fetchProUpdate", () => {
  // A real response (tests/fixtures/pyth_pro_message.json): the update parses.
  const body = readFileSync(path.join(REPO_ROOT, "tests", "fixtures", "pyth_pro_message.json"), "utf8");
  const realFetch = globalThis.fetch;
  let calls = 0;

  /** `fetch` that answers with the next entry of `script` (an Error is thrown, a number is an HTTP status). */
  function stubFetch(script: (Error | number)[], answer: (status: number) => string = () => "{}"): void {
    calls = 0;
    globalThis.fetch = (async () => {
      const next = script[Math.min(calls++, script.length - 1)]!;
      if (next instanceof Error) throw next;
      return new Response(next === 200 ? body : answer(next), { status: next });
    }) as typeof fetch;
  }

  beforeEach(() => {
    process.env.PYTH_API_KEY = PRO_KEY;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("tries a network error again", async () => {
    stubFetch([new TypeError("fetch failed"), new TypeError("fetch failed"), 200]);
    const update = await fetchProUpdate();
    assert.equal(calls, 3);
    assert.ok(update.prices.SOL > 0 && marksE6(update).BTC > 0n);
  });

  it("tries a 503 and a 429 again", async () => {
    stubFetch([503, 429, 200]);
    await fetchProUpdate();
    assert.equal(calls, 3);
  });

  it("gives up after 3 tries on a 5xx", async () => {
    stubFetch([500]);
    await assert.rejects(fetchProUpdate(), /HTTP 500 after 3 tries/);
    assert.equal(calls, 3);
  });

  it("gives up after 3 network errors", async () => {
    stubFetch([new TypeError("fetch failed")]);
    await assert.rejects(fetchProUpdate(), /failed after 3 tries: fetch failed/);
    assert.equal(calls, 3);
  });

  it("never tries a 4xx again, and the error does not carry the key", async () => {
    stubFetch([401], () => `bad key ${PRO_KEY}`);
    await assert.rejects(fetchProUpdate(), (error: Error) => {
      assert.match(error.message, /HTTP 401/);
      assert.ok(!error.message.includes(PRO_KEY), "the key is masked");
      assert.match(error.message, /\*\*\*/);
      return true;
    });
    assert.equal(calls, 1);
  });
});

describe("confirmSignature", () => {
  const SIGNATURE = "5sig";
  const confirmed = { err: null, confirmationStatus: "confirmed" };

  /** A connection whose status reads follow `reads` (an Error is thrown, null is "not seen yet"). */
  function stubConnection(reads: (Error | null | object)[], blockHeight = 100) {
    let index = 0;
    const stub = {
      reads: 0,
      async getSignatureStatuses() {
        stub.reads++;
        const next = reads[Math.min(index++, reads.length - 1)];
        if (next instanceof Error) throw next;
        return { value: [next] };
      },
      async getBlockHeight() {
        return blockHeight;
      },
    };
    return stub;
  }
  const confirm = (connection: ReturnType<typeof stubConnection>, lastValid = 1_000) =>
    confirmSignature(connection as unknown as Connection, SIGNATURE, lastValid, 1);
  const rpcError = () => new Error("fetch failed");

  it("keeps polling through failed reads", async () => {
    const connection = stubConnection([rpcError(), rpcError(), null, confirmed]);
    await confirm(connection);
    assert.equal(connection.reads, 4);
  });

  it("counts failures in a row: a good read starts the count again", async () => {
    const failures = Array.from({ length: CONFIRM_MAX_READ_FAILURES - 1 }, rpcError);
    const connection = stubConnection([...failures, null, ...failures, confirmed]);
    await confirm(connection);
    assert.equal(connection.reads, 2 * failures.length + 2);
  });

  it("gives up after 5 failed reads in a row and says the transaction may have landed", async () => {
    const connection = stubConnection([rpcError()]);
    await assert.rejects(confirm(connection), (error: Error) => {
      assert.match(error.message, /5sig was sent, but its status cannot be read/);
      assert.match(error.message, /check it on the explorer/);
      return true;
    });
    assert.equal(connection.reads, CONFIRM_MAX_READ_FAILURES);
  });

  it("reports a transaction that failed on chain at once", async () => {
    const connection = stubConnection([{ err: { InstructionError: [1, { Custom: 6000 }] }, confirmationStatus: "confirmed" }]);
    await assert.rejects(confirm(connection), /failed: .*"Custom":6000/);
    assert.equal(connection.reads, 1);
  });

  it("reports an expired blockhash only when the transaction never showed up", async () => {
    const connection = stubConnection([null], 2_000);
    await assert.rejects(confirm(connection, 1_000), /expired/);
  });

  it("keeps polling while the blockhash is still valid", async () => {
    const connection = stubConnection([null, null, null, confirmed], 500);
    await confirm(connection, 1_000);
    assert.equal(connection.reads, 4);
  });
});

describe("mask", () => {
  it("hides the whole RPC URL, its key and the Pro key", () => {
    process.env.HELIUS_RPC_URL = RPC_URL;
    process.env.PYTH_API_KEY = PRO_KEY;
    const text = mask(`GET ${RPC_URL} failed; key ${RPC_KEY}; bearer ${PRO_KEY}; other https://x.invalid/?api-key=ZZZZZZZZZZ&a=b`);
    assert.ok(!text.includes(RPC_KEY) && !text.includes(PRO_KEY) && !text.includes("ZZZZZZZZZZ"), text);
    assert.ok(!text.includes("devnet.example.invalid"), text);
    assert.match(text, /<rpc url>/);
  });
});

describe("sendPriced with a test for the retry", () => {
  // The keeper tells programs apart: pm-AMM's and the Pyth verifier's codes also start at 6000.
  const PERPATHON = PROGRAM_ID.toBase58();
  const PM_AMM = PM_AMM_PROGRAM_ID.toBase58();
  const failedLog = (...programs: string[]) => programs.map((p) => `Program ${p} failed: custom program error: 0x1770`);

  /** A connection whose sends fail with the next entry of `script` (logs), then succeed; the signature confirms at once. */
  function sendingConnection(script: (string[] | "ok")[]) {
    let sends = 0;
    const stub = {
      get sends() {
        return sends;
      },
      getLatestBlockhash: async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1_000 }),
      sendRawTransaction: async () => {
        const next = script[Math.min(sends++, script.length - 1)]!;
        if (next === "ok") return "sig";
        throw Object.assign(new Error("Transaction simulation failed"), { logs: next });
      },
      getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }),
      getBlockHeight: async () => 1,
    };
    return stub;
  }

  const payer = Keypair.generate();
  const build = () => [startLeagueIx({ league: payer.publicKey })];
  let updates = 0;
  const options = (retryOn: (text: string) => boolean) => ({
    retries: 3,
    retryOn,
    fetchUpdate: async () => {
      updates++;
      return {} as ProUpdate;
    },
  });
  const stale = (text: string) => perpathonError(text)?.name === "StalePrice";

  it("fetches a fresh price and tries again when Perpathon refused the price", async () => {
    updates = 0;
    const connection = sendingConnection([failedLog(PERPATHON), failedLog(PERPATHON), "ok"]);
    const result = await sendPriced(connection as unknown as Connection, payer, build, options(stale));
    assert.equal(result.signature, "sig");
    assert.equal(connection.sends, 3);
    assert.equal(updates, 3, "one update per attempt, never reused");
  });

  it("does not try again when pm-AMM or the verifier failed first with the same code, and stops after 3 retries", async () => {
    updates = 0;
    const other = sendingConnection([failedLog(PM_AMM, PERPATHON)]);
    await assert.rejects(sendPriced(other as unknown as Connection, payer, build, options(stale)));
    assert.equal(other.sends, 1);
    assert.equal(updates, 1);

    const always = sendingConnection([failedLog(PERPATHON)]);
    await assert.rejects(sendPriced(always as unknown as Connection, payer, build, options(stale)));
    assert.equal(always.sends, 4, "the first try and 3 retries");
  });

  it("reads the whole log, not just the tail the message keeps", async () => {
    // The failure of the first program is more than 6 lines above the end of the log.
    const log = [...failedLog(PM_AMM), ...Array.from({ length: 10 }, (_, i) => `Program log: line ${i}`), ...failedLog(PERPATHON)];
    const connection = sendingConnection([log]);
    await assert.rejects(sendPriced(connection as unknown as Connection, payer, build, options(stale)));
    assert.equal(connection.sends, 1);
  });
});
