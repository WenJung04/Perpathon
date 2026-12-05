// Failure classification shared by the website and the keeper. pm-AMM's custom error codes also start at 6000, so a
// code only means something together with the program that failed FIRST in the log.
import { describe, expect, it } from "vitest";
import { customErrorCode, failedProgram, PM_AMM_PROGRAM_ID, perpathonError, pmAmmError, PROGRAM_ID } from "../src/index.ts";

const PERPATHON = PROGRAM_ID.toBase58();
const PM_AMM = PM_AMM_PROGRAM_ID.toBase58();
const PYTH = "pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt";

/** A log of a failed instruction: `failures` are `[program, hexCode]` in the order they were logged. */
function log(...failures: [string, string][]): string {
  return [
    `Program ${PERPATHON} invoke [1]`,
    "Program log: Instruction: Liquidate",
    ...failures.map(([program, code]) => `Program ${program} failed: custom program error: 0x${code}`),
  ].join("\n");
}

describe("failedProgram", () => {
  it("reads the first program that failed with a custom error, and its code", () => {
    expect(failedProgram(log([PM_AMM, "1777"], [PERPATHON, "1777"]))).toEqual({ program: PM_AMM, code: 6007 });
    expect(failedProgram(log([PERPATHON, "1770"]))).toEqual({ program: PERPATHON, code: 6000 });
  });

  it("is null without such a line", () => {
    expect(failedProgram("Transaction simulation failed: custom program error: 0x1770")).toBeNull();
    expect(failedProgram("")).toBeNull();
  });
});

describe("customErrorCode", () => {
  it("reads a hex code or a JSON Custom code", () => {
    expect(customErrorCode("Error processing Instruction 1: custom program error: 0x1770")).toBe(6000);
    expect(customErrorCode('{"InstructionError":[1,{"Custom":6008}]}')).toBe(6008);
    expect(customErrorCode("blockhash not found")).toBeNull();
  });
});

describe("perpathonError", () => {
  it("names a Perpathon error by the program that failed first", () => {
    expect(perpathonError(log([PERPATHON, "1770"]))).toMatchObject({ code: 6000, name: "StalePrice" });
    expect(perpathonError(log([PERPATHON, "1777"]))).toMatchObject({ code: 6007, name: "CheckpointNotDue" });
    expect(perpathonError(log([PERPATHON, "1779"]))).toMatchObject({ name: "NotLiquidatable" });
  });

  it("does not read a pm-AMM error through Perpathon's table", () => {
    // pm-AMM 6007 is its slippage error, 6000 its "already resolved": neither is Perpathon's.
    expect(perpathonError(log([PM_AMM, "1777"], [PERPATHON, "1777"]))).toBeNull();
    expect(perpathonError(log([PM_AMM, "1770"], [PERPATHON, "1770"]))).toBeNull();
  });

  it("does not read the Pyth verifier's error as Perpathon's either (the CPI failure is logged first)", () => {
    expect(perpathonError(log([PYTH, "1770"], [PERPATHON, "1770"]))).toBeNull();
  });

  it("is null for an unknown code, a text with no code and a failure without custom error", () => {
    expect(perpathonError(log([PERPATHON, "ffff"]))).toBeNull();
    expect(perpathonError("blockhash not found")).toBeNull();
    expect(perpathonError("")).toBeNull();
  });

  it("without a failed-program line, takes the code as Perpathon's only when told to", () => {
    const landed = 'transaction sig failed: {"InstructionError":[1,{"Custom":6000}]}';
    expect(perpathonError(landed)).toBeNull();
    expect(perpathonError(landed, { assumeProgram: true })).toMatchObject({ code: 6000, name: "StalePrice" });
    // ...but a line that names another program still wins.
    expect(perpathonError(log([PM_AMM, "1770"]), { assumeProgram: true })).toBeNull();
  });
});

describe("pmAmmError", () => {
  it("names a pm-AMM error by the program that failed first, never a Perpathon one", () => {
    expect(pmAmmError(log([PM_AMM, "1770"], [PERPATHON, "1770"]))).toMatchObject({ code: 6000, name: "MarketAlreadyResolved" });
    expect(pmAmmError(log([PM_AMM, "1773"], [PERPATHON, "1773"]))).toMatchObject({ name: "MarketNotExpired" });
    expect(pmAmmError(log([PERPATHON, "1770"]))).toBeNull();
    expect(pmAmmError("")).toBeNull();
  });
});
