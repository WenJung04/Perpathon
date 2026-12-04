// Shared by the route tests: the real Pyth Pro response of tests/fixtures, optionally re-stamped.
import { readFileSync } from "node:fs";
import path from "node:path";

const FIXTURE = path.resolve(import.meta.dirname, "../../tests/fixtures/pyth_pro_message.json");

/** A fake Pro key. The tests assert it never shows up in a response, a header or a log line. */
export const FAKE_KEY = "FAKE-pro-key-7f3a9c2e51d84b60";

/** The timestamp, in microseconds, the fixture's signed message carries. */
export const FIXTURE_TS_US = 1_796_364_519_600_000n;

type ProBody = { solana: { data: string }; parsed: { timestampUs: string } };

/** The body `POST /v1/latest_price` answers with, re-stamped to `timestampUs` (offset 106 of the message, as u64 LE). */
export function proBody(timestampUs: bigint = FIXTURE_TS_US): ProBody {
  const body = JSON.parse(readFileSync(FIXTURE, "utf8")) as ProBody;
  if (timestampUs !== FIXTURE_TS_US) {
    const message = Buffer.from(body.solana.data, "hex");
    message.writeBigUInt64LE(timestampUs, 106);
    body.solana.data = message.toString("hex");
    body.parsed.timestampUs = timestampUs.toString();
  }
  return body;
}

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
