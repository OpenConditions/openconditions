import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CONTRACT_MESSAGES, type ContractMessage } from "../contract/index.js";
import { converse, type ExchangeVector, START } from "./exchange-vector.integration.js";
import {
  A,
  B,
  type Clock,
  clockAt,
  type Instance,
  startInstance,
} from "./pull-fixtures.integration.js";

/**
 * The connected vectors are what the publisher says and the receiver takes,
 * not what somebody wrote down: made anew here, and compared. `UPDATE_VECTORS=1`
 * writes them, never under CI.
 */
const CHECKED_IN = new URL("./vectors/exchange.json", import.meta.url);

let a: Instance;
let b: Instance;
let clock: Clock;
let made: ExchangeVector;

beforeAll(async () => {
  clock = clockAt(START);
  [a, b] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
  made = await converse(a, b, clock);
}, 120_000);
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});

it("is what the publisher says and the receiver takes", () => {
  const text = `${JSON.stringify(made, null, 2)}\n`;
  if (process.env["UPDATE_VECTORS"] === "1") {
    if (process.env["CI"]) throw new Error("UPDATE_VECTORS is refused under CI");
    writeFileSync(CHECKED_IN, text);
  }
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(CHECKED_IN, "utf8")));
});

it("has every message of the contract, each way", () => {
  const said = new Set(
    made.steps.flatMap((step) => [step.request?.["type"], step.answer?.["type"]]),
  );
  const missing = (Object.keys(CONTRACT_MESSAGES) as ContractMessage[]).filter((m) => !said.has(m));
  expect(missing).toEqual([]);
});
