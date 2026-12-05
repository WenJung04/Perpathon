// @perpathon/client: the browser-safe client of Perpathon. No fs, dotenv, process.env or import.meta.dirname
// anywhere in this tree; the IDLs are committed under ./idl (scripts/build.sh refreshes them).
// The Pyth Pro fetch needs a secret key and lives in `@perpathon/client/server`.
export * from "./accounts.ts";
export * from "./builders.ts";
export * from "./ed25519.ts";
export * from "./errors.ts";
export * from "./pda.ts";
export * from "./pmAmm.ts";
export * from "./types.ts";
export type { Perpathon } from "./idl/perpathon.ts";
export { default as PERPATHON_IDL } from "./idl/perpathon.json" with { type: "json" };
export { default as PM_AMM_IDL } from "./idl/pm_amm.json" with { type: "json" };
