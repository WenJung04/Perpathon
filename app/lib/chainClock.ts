// The cluster's clock, as the program sees it. The program judges a price's age and a checkpoint's deadline against the
// clock sysvar's `unix_timestamp` (whole seconds), not against Pyth's clock or this machine's, and the three disagree by
// a second or two (a live call saw Pyth 1 s ahead of a laptop). So anything about freshness or deadlines is decided on
// "local time + offset", where the offset comes from here. Pure and network-light: the React hook is `useChainClock`.
import { SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";

/** `Clock { slot: u64, epoch_start_timestamp: i64, epoch: u64, leader_schedule_epoch: u64, unix_timestamp: i64 }`. */
export const CLOCK_UNIX_TIMESTAMP_OFFSET = 32;
/** Offset samples kept per connection. */
export const CLOCK_SAMPLES = 6;

/** `unix_timestamp` of a Clock sysvar account's data, in seconds. */
export function parseClockUnixTimestamp(data: Uint8Array): number {
  if (data.length < CLOCK_UNIX_TIMESTAMP_OFFSET + 8) throw new Error("clock sysvar data is too short");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return Number(view.getBigInt64(CLOCK_UNIX_TIMESTAMP_OFFSET, true));
}

const windows = new WeakMap<object, number[]>();

/**
 * Reads the clock sysvar once and returns the best estimate of `chain time - local time` in milliseconds.
 *
 * One reading is `unix_timestamp * 1000` (whole seconds, so up to 1 s behind the true cluster time) against the middle of
 * the request (so the network delay cancels to first order). Every error in a sample makes it read low, never high (the
 * floor, a late answer, a node a little behind), so the estimate is the largest of the last `CLOCK_SAMPLES` samples of
 * this connection.
 */
export async function sampleChainOffset(
  connection: Pick<Connection, "getAccountInfo">,
  nowMs: () => number = Date.now,
): Promise<number> {
  const before = nowMs();
  const info = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, "confirmed");
  const after = nowMs();
  if (!info) throw new Error("clock sysvar not found");
  const sample = parseClockUnixTimestamp(info.data) * 1000 - (before + after) / 2;
  const window = windows.get(connection) ?? [];
  window.push(sample);
  if (window.length > CLOCK_SAMPLES) window.shift();
  windows.set(connection, window);
  return Math.max(...window);
}

const recent = new WeakMap<object, { at: number; promise: Promise<number> }>();
/** Components that ask within this window of each other share one sysvar read. */
const SHARE_MS = 2_000;

/** `sampleChainOffset`, with one read serving every caller within 2 s, so any number of components can poll it. */
export function sharedChainOffset(connection: Pick<Connection, "getAccountInfo">, nowMs: () => number = Date.now): Promise<number> {
  const now = nowMs(); // throttling only
  const last = recent.get(connection);
  if (last && now - last.at < SHARE_MS) return last.promise;
  const promise = sampleChainOffset(connection, nowMs);
  recent.set(connection, { at: now, promise });
  promise.catch(() => {
    if (recent.get(connection)?.promise === promise) recent.delete(connection); // a failure is not shared
  });
  return promise;
}
