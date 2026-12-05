// Reading a failed transaction. Custom program errors of every Anchor program start at 6000, so a code means
// nothing without the program that raised it: pm-AMM's 6007 is "Slippage tolerance exceeded", Perpathon's is
// "Checkpoint is not due yet", and the Pyth verifier's codes collide too. The log names the programs in the order
// they failed, and when one program calls another the inner failure comes FIRST, so the first failed program is
// the one whose table the code belongs to. The website and the keeper both read errors through here.
import perpathonIdl from "./idl/perpathon.json" with { type: "json" };
import pmAmmIdl from "./idl/pm_amm.json" with { type: "json" };
import { PM_AMM_PROGRAM_ID, PROGRAM_ID } from "./pda.ts";
import type { PublicKey } from "@solana/web3.js";

type IdlError = { code: number; name: string; msg: string };

const tableOf = (errors: IdlError[]) => new Map<number, IdlError>(errors.map((e) => [e.code, e]));
const PERPATHON_ERRORS = tableOf(perpathonIdl.errors as IdlError[]);
const PM_AMM_ERRORS = tableOf(pmAmmIdl.errors as IdlError[]);

/** The numeric code of a custom program error in `text` (`custom program error: 0x1770` or `{"Custom":6000}`). */
export function customErrorCode(text: string): number | null {
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text);
  if (hex) return parseInt(hex[1]!, 16);
  const json = /"Custom"\s*:\s*(\d+)/.exec(text);
  return json ? Number(json[1]) : null;
}

/** The first program in the log that failed with a custom error, and its code: `Program <id> failed: custom program error: 0x1777`. */
export function failedProgram(text: string): { program: string; code: number } | null {
  const match = /Program (\w{32,44}) failed: custom program error: 0x([0-9a-f]+)/i.exec(text);
  return match ? { program: match[1]!, code: parseInt(match[2]!, 16) } : null;
}

/** A program error: the IDL's code, name (`StalePrice`, `NotLiquidatable`, ...) and message. */
export type ProgramError = { code: number; name: string; message: string };
export type PerpathonError = ProgramError;

type ReadOptions = {
  /**
   * A transaction that landed and failed reports only an instruction error (`{"InstructionError":[1,{"Custom":6000}]}`),
   * with no program in it. This takes such a code as this program's, which is right where the transaction has no
   * other program that can fail with a custom error.
   */
  assumeProgram?: boolean;
};

function errorOf(text: string, program: PublicKey, table: Map<number, IdlError>, options: ReadOptions): ProgramError | null {
  const failed = failedProgram(text);
  let code: number | null;
  if (failed) {
    if (failed.program !== program.toBase58()) return null;
    code = failed.code;
  } else {
    code = options.assumeProgram ? customErrorCode(text) : null;
  }
  const known = code === null ? undefined : table.get(code);
  return known ? { code: known.code, name: known.name, message: known.msg } : null;
}

/**
 * The Perpathon error in a failure text, or null when the text holds none. The program that failed first decides:
 * an error of pm-AMM, of the Pyth verifier or of anything else is never read through Perpathon's table.
 */
export function perpathonError(text: string, options: ReadOptions = {}): PerpathonError | null {
  return errorOf(text, PROGRAM_ID, PERPATHON_ERRORS, options);
}

/** The pm-AMM error in a failure text (`MarketAlreadyResolved`, `MarketNotExpired`, ...), by the same rule. */
export function pmAmmError(text: string, options: ReadOptions = {}): ProgramError | null {
  return errorOf(text, PM_AMM_PROGRAM_ID, PM_AMM_ERRORS, options);
}
