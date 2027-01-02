import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ChecksAnswer,
  CONTRACT_MESSAGES,
  type ContractMessage,
  ControlsPage,
  ControlsRequest,
  CurrentPage,
  CurrentRequest,
  EventsPage,
  EventsRequest,
  GrantRefusal,
  GrantsAnswer,
} from "../contract/index.js";
import {
  landControlsPage,
  landEventsPage,
  nextPageRequest,
  takeChecks,
  takeGrants,
  takeRefusal,
} from "../receive/index.js";
import { converse, type ExchangeVector, START } from "./exchange-vector.integration.js";
import {
  A,
  B,
  type Clock,
  clear,
  clockAt,
  EVENTS,
  Exchange,
  type Instance,
  publisherOf,
  type Rec,
  receiverOf,
  startInstance,
} from "./pull-fixtures.integration.js";
import convergence from "./vectors/convergence.json" with { type: "json" };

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

it("reaches the same visible records, history and cursors as the independent subscriber", async () => {
  // Replay the alternative ending against the real receiver. Only the local
  // random walk IDs differ from the stand-ins in the connected conversation.
  await clear(b);
  const ctx = receiverOf(b, clock);
  const exchange = new Exchange(publisherOf(a, clock), ctx);
  const grant = () => exchange.grant(EVENTS);
  async function replay(step: { at: string; request?: Rec; answer?: Rec }) {
    clock.now = step.at;
    const { request, answer } = step;
    switch (answer?.["type"]) {
      case "ProductsPage":
        return;
      case "GrantsAnswer":
        await takeGrants(
          ctx,
          A,
          made.selections.map((selection) => ({ selection })),
          await exchange.heard(GrantsAnswer.parse(answer)),
        );
        return;
      case "ChecksAnswer":
        await takeChecks(
          ctx,
          await exchange.grants(),
          await exchange.heard(ChecksAnswer.parse(answer)),
        );
        return;
      case "EventsPage": {
        const page = await exchange.heard(EventsPage.parse(answer));
        expect(
          await landEventsPage(ctx, await grant(), EventsRequest.parse(request), page),
        ).toMatchObject({ status: "landed", refused: [] });
        return;
      }
      case "ControlsPage": {
        const page = await exchange.heard(ControlsPage.parse(answer));
        expect(
          await landControlsPage(ctx, await grant(), ControlsRequest.parse(request), page),
        ).toEqual({ status: "landed", erased: 1, unknown: [] });
        return;
      }
      case "GrantRefusal":
      case "CurrentPage": {
        const asked = CurrentRequest.parse(request);
        const next = await nextPageRequest(ctx, await grant());
        if (!next) throw new Error("no current request");
        expect({ ...next.request, walk: asked.walk }).toEqual(asked);
        if (answer["type"] === "GrantRefusal") {
          await takeRefusal(ctx, next.grant, await exchange.heard(GrantRefusal.parse(answer)));
          return;
        }
        const page = await exchange.heard(CurrentPage.parse(answer));
        expect(
          await exchange.land(next.grant, next.request, { ...page, walk: next.request.walk }),
        ).toMatchObject({ status: "landed", refused: [], withheld: page.withheld?.length ?? 0 });
        return;
      }
      default:
        throw new Error("unexpected answer");
    }
  }
  const start = made.steps.findIndex((s) => s.name === convergence.after);
  expect(start).toBeGreaterThan(0);
  for (const step of made.steps.slice(0, start + 1)) await replay(step);
  let controls: number | null = null;
  for (const step of convergence.steps) {
    await replay(step);
    if (step.answer.type === "ControlsPage") controls = 100;
    const shown = await b.sql<{ headline: string }[]>`
      SELECT record #>> '{headline,0,text}' AS headline FROM conditions.peer_records(${clock.now})`;
    expect(shown.map((row) => row.headline).sort(), step.name).toEqual(step.headlines);
    expect(await grant(), step.name).toMatchObject({
      base_version: step.baseVersion,
      control_version: controls,
      control_ordinal: controls && 2147483647,
      event_version: step.gaps ? 99 : 98,
      event_ordinal: 2147483647,
    });
    const events = await b.sql`SELECT record_id FROM conditions.peer_event`;
    expect(events, step.name).toHaveLength(step.events);
    if (controls) expect(events.some((row) => row["record_id"].endsWith(":erased"))).toBe(false);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`, step.name).toHaveLength(
      step.baseVersion === null ? 0 : step.events,
    );
    const gaps = await b.sql`
      SELECT reason, jsonb_build_object('version', after_version, 'ordinal', after_ordinal) AS "after",
             jsonb_build_object('version', through_version, 'ordinal', through_ordinal) AS through
        FROM conditions.peer_event_gap`;
    expect([...gaps], step.name).toEqual(step.gaps ? convergence.steps[1]!.answer!.gaps : []);
  }
});
