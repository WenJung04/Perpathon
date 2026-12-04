// The ed25519 verify instruction that goes in front of every price-taking instruction.
//
// Written out here instead of calling `createEd25519Instruction` of `@pythnetwork/pyth-lazer-solana-sdk`:
// that package loads its IDL through `node:module` at import time, which a browser bundle cannot have. A
// test pins this to the SDK's output byte for byte.
import { Ed25519Program, TransactionInstruction } from "@solana/web3.js";

// Offsets in the Solana-format message: magic 4 | signature 64 | public key 32 | payload size u16 | payload.
const SIGNATURE_OFFSET = 4;
const PUBLIC_KEY_OFFSET = 68;
const PAYLOAD_SIZE_OFFSET = 100;
const PAYLOAD_OFFSET = 102;

/**
 * The ed25519 instruction that verifies `message`, to sit immediately before the program instruction
 * that carries it as `price_message`.
 *
 * - `programIxIndex`: the index, in the transaction, of that program instruction (the ed25519
 *   instruction is at `programIxIndex - 1`).
 * - `messageOffset`: where the message starts in the program instruction's data, i.e.
 *   `data.length - message.length`, since it is the last argument (21 for trade, 13 for liquidate, 12
 *   for run_checkpoint).
 *
 * The instruction's offsets all point into the program instruction's own data, so the signature that
 * is verified and the bytes the program reads are the same bytes: signature at `offset + 4`, public
 * key at `+ 68`, payload at `+ 102`, and every instruction index set to `programIxIndex`.
 */
export function ed25519IxFor(message: Uint8Array, programIxIndex: number, messageOffset: number): TransactionInstruction {
  if (message.length < PAYLOAD_OFFSET) throw new Error(`the price message is too short (${message.length} bytes)`);
  const bytes = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  const data = Buffer.alloc(16);
  data.writeUInt8(1, 0); // number of signatures
  data.writeUInt8(0, 1); // padding
  data.writeUInt16LE(messageOffset + SIGNATURE_OFFSET, 2);
  data.writeUInt16LE(programIxIndex, 4);
  data.writeUInt16LE(messageOffset + PUBLIC_KEY_OFFSET, 6);
  data.writeUInt16LE(programIxIndex, 8);
  data.writeUInt16LE(messageOffset + PAYLOAD_OFFSET, 10);
  data.writeUInt16LE(bytes.readUInt16LE(PAYLOAD_SIZE_OFFSET), 12);
  data.writeUInt16LE(programIxIndex, 14);
  return new TransactionInstruction({ programId: Ed25519Program.programId, keys: [], data });
}

/** An instruction that takes a Pro price, plus its verify instruction: `[ed25519, programIx]`. */
export type PriceIxs = TransactionInstruction[];

/**
 * `[ed25519 verify, programIx]` for a price-taking instruction.
 *
 * The program reads the verify instruction at `its own index - 1`, so the pair must stay adjacent.
 * `precedingIxs` is how many instructions come before the pair in the transaction (a compute-budget
 * instruction, say); the verify instruction's offsets name the program instruction's index, which is
 * `precedingIxs + 1`. The message is the last argument of all three instructions, so it starts at
 * `data.length - message.length`.
 */
export function withVerifyIx(programIx: TransactionInstruction, message: Uint8Array, precedingIxs = 0): PriceIxs {
  const messageOffset = programIx.data.length - message.length;
  if (messageOffset < 8 || !programIx.data.subarray(messageOffset).equals(message)) {
    throw new Error("the instruction does not end with the price message");
  }
  return [ed25519IxFor(message, precedingIxs + 1, messageOffset), programIx];
}
