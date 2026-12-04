import { createEd25519Instruction } from "@pythnetwork/pyth-lazer-solana-sdk";
import { Ed25519Program } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { ed25519IxFor, messageBytes, withVerifyIx } from "../src/index.ts";
import { fixtureUpdate } from "./helpers.ts";

/** The 16-byte ed25519 instruction of the Task 10a convention, field by field. */
function layout(data: Buffer) {
  return {
    numSignatures: data.readUInt8(0),
    padding: data.readUInt8(1),
    signatureOffset: data.readUInt16LE(2),
    signatureInstructionIndex: data.readUInt16LE(4),
    publicKeyOffset: data.readUInt16LE(6),
    publicKeyInstructionIndex: data.readUInt16LE(8),
    messageDataOffset: data.readUInt16LE(10),
    messageDataSize: data.readUInt16LE(12),
    messageInstructionIndex: data.readUInt16LE(14),
  };
}

describe("ed25519IxFor", () => {
  const message = messageBytes(fixtureUpdate());

  it("points every offset into the program instruction's own data (Task 10a)", () => {
    // trade: the message starts at byte 21 of the data; the pair is at indexes 0 and 1
    const ix = ed25519IxFor(message, 1, 21);
    expect(ix.programId.equals(Ed25519Program.programId)).toBe(true);
    expect(ix.keys).toEqual([]);
    expect(ix.data.length).toBe(16);
    expect(layout(ix.data)).toEqual({
      numSignatures: 1,
      padding: 0,
      signatureOffset: 21 + 4,
      signatureInstructionIndex: 1,
      publicKeyOffset: 21 + 68,
      publicKeyInstructionIndex: 1,
      messageDataOffset: 21 + 102,
      messageDataSize: message.readUInt16LE(100),
      messageInstructionIndex: 1,
    });
  });

  it("follows the instruction index and the message offset (liquidate 13, checkpoint 12, behind a compute-budget ix)", () => {
    expect(layout(ed25519IxFor(message, 2, 13).data)).toMatchObject({ signatureOffset: 17, publicKeyOffset: 81, messageDataOffset: 115, messageInstructionIndex: 2 });
    expect(layout(ed25519IxFor(message, 2, 12).data)).toMatchObject({ signatureOffset: 16, publicKeyOffset: 80, messageDataOffset: 114, signatureInstructionIndex: 2 });
  });

  it("produces the bytes of Pyth's own createEd25519Instruction", () => {
    for (const [index, offset] of [[1, 21], [2, 13], [3, 12]] as const) {
      const ours = ed25519IxFor(message, index, offset);
      const theirs = createEd25519Instruction(message, index, offset);
      expect(ours.data.equals(theirs.data)).toBe(true);
      expect(ours.programId.equals(theirs.programId)).toBe(true);
      expect(ours.keys).toEqual(theirs.keys);
    }
  });
});

describe("withVerifyIx", () => {
  const message = messageBytes(fixtureUpdate());
  const programIx = (prefix: number[]) => ({ data: Buffer.concat([Buffer.from(prefix), message]) }) as never;

  it("puts the verify instruction first and names the program instruction's index", () => {
    const ix = programIx(new Array(21).fill(7));
    const [verify, program] = withVerifyIx(ix, message, 0);
    expect(program).toBe(ix);
    expect(layout(verify!.data)).toMatchObject({ messageInstructionIndex: 1, signatureOffset: 21 + 4 });
    // with a compute-budget instruction before the pair, the program instruction is at index 2
    expect(layout(withVerifyIx(ix, message, 1)[0]!.data)).toMatchObject({ messageInstructionIndex: 2 });
  });

  it("refuses an instruction that does not end with the message", () => {
    const wrong = { data: Buffer.concat([Buffer.alloc(21), Buffer.alloc(message.length)]) } as never;
    expect(() => withVerifyIx(wrong, message)).toThrow(/does not end with the price message/);
  });
});
