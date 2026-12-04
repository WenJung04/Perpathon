// Shared by the tests: the real Pro response of tests/fixtures, as the response body and as a `ProUpdate`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseProResponse } from "../src/server/pyth.ts";

export const FIXTURE_PATH = fileURLToPath(new URL("../../../tests/fixtures/pyth_pro_message.json", import.meta.url));

/** The body `POST /v1/latest_price` answered with (a real one). */
export const fixtureBody = (): unknown => JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));

export const fixtureText = (): string => readFileSync(FIXTURE_PATH, "utf8");

export const fixtureUpdate = () => parseProResponse(fixtureBody());

/** Reads a repo file (tests only: the package itself never touches the file system). */
export const repoFile = (...parts: string[]): string =>
  readFileSync(fileURLToPath(new URL(`../../../${parts.join("/")}`, import.meta.url)), "utf8");
