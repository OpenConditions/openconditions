import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { expect, it } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { stubAuthority } from "../../__tests__/helpers/stub-authority.js";
import { slotOf } from "../../domains.js";
import { fetchDataRoles } from "../run-fetch.js";
import { createRoleState } from "../run-types.js";
import type { SourceStatusUpdate, SweptParts } from "../source-status.js";

const irve = repoFeed("fr-irve-charging");
const reader = "a".repeat(64);
const START = Date.parse("2026-12-30T12:00:00Z");

/** One worker's memory of a feed, whose endpoints answer "not modified" to their validators. */
function worker(src: CatalogFeed) {
  const roles = createRoleState();
  const fetchState = createFetchState();
  const asked: string[] = [];
  let version = 1;
  const poll = async (minute: number, due: string[], swept: SweptParts = {}) => {
    asked.length = 0;
    const statuses: SourceStatusUpdate[] = [];
    const attemptAt = new Date(START + minute * 60_000).toISOString();
    const result = await fetchDataRoles({
      src,
      slot: slotOf(src),
      deps: {
        authority: stubAuthority("primary"),
        sql: {} as never,
        now: () => attemptAt,
        roles,
        fetchState,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: async (input, init) => {
          const [role] = Object.entries(src.endpoints).find(([, e]) => e.url === String(input))!;
          const etag = `"${role}-${role === "status" ? version : 1}"`;
          const conditional = new Headers(init?.headers).get("if-none-match");
          asked.push(conditional ? `${role}?` : role);
          return conditional === etag
            ? new Response(null, { status: 304 })
            : new Response(`${role} ${etag}`, { headers: { etag } });
        },
      },
      importers: {} as never,
      reader,
      credentials: {},
      due,
      attemptAt,
      start: Date.now(),
      httpDeadline: Date.now() + 60_000,
      facts: { fetchedAt: attemptAt },
      statusState: { sourceClockNetworkValidated: false },
      swept,
      recordStatus: async (update) => {
        statuses.push(update);
      },
      failFetch: async (error) => {
        throw error;
      },
    });
    return { result, statuses };
  };
  return {
    roles,
    asked,
    poll,
    changeStatus: () => {
      version++;
    },
  };
}

const everything = ["main", "status", "tariffs"];

it("reads what it holds again once the publisher confirms what the sweep ended", async () => {
  const w = worker(irve);
  const first = await w.poll(0, everything);
  if (first.result.status !== "fetched") throw new Error("expected the first answers");
  first.result.acceptFetch(reader);
  const held = { ...w.roles.payloads };

  // Nothing was ended: the confirmation is all there is to record.
  const unchanged = await w.poll(1440, everything);
  expect(unchanged.result).toMatchObject({ result: { outcome: "validated_unchanged" } });
  expect(unchanged.statuses).toMatchObject([{ publicationFresh: true, basesOnly: false }]);

  const swept = { records: true, offers: true };
  const again = await w.poll(2880, everything, swept);
  expect(w.asked).toEqual(["main?", "status?", "tariffs?"]);
  expect(again.statuses).toEqual([]);
  expect(again.result).toMatchObject({ status: "fetched", fetched: [], reread: true });
  expect(w.roles.payloads).toEqual(held);

  // Its publication failed. The catalogue is not asked for again for a day, and
  // is published with the next states all the same.
  w.changeStatus();
  const retried = await w.poll(2890, ["status"], swept);
  expect(retried.result).toMatchObject({ status: "fetched", fetched: ["status"], reread: true });
  if (retried.result.status === "fetched") retried.result.acceptFetch(reader);
  expect(w.roles.unaccepted).toEqual({});
  expect(w.roles.payloads).toMatchObject({ main: held["main"], tariffs: held["tariffs"] });
  const after = await w.poll(4320, everything);
  expect(after.result).toMatchObject({ result: { outcome: "validated_unchanged" } });
  expect(w.asked).toEqual(["main?", "status?", "tariffs?"]);
});

it("does not take new states for a word on the catalogue the sweep ended", async () => {
  const w = worker(irve);
  const first = await w.poll(0, everything);
  if (first.result.status === "fetched") first.result.acceptFetch(reader);
  w.changeStatus();
  const states = await w.poll(10, ["status"], { records: true });
  expect(states.result).toMatchObject({ status: "fetched", fetched: ["status"], reread: false });
  const same = await w.poll(20, ["tariffs"], { records: true });
  expect(same.result).toMatchObject({ result: { outcome: "validated_unchanged" } });
});

it("asks for the body of what the sweep ended where none is held", async () => {
  const { main } = irve.endpoints;
  const w = worker({ ...irve, endpoints: { main: main! } });
  const first = await w.poll(0, ["main"]);
  if (first.result.status === "fetched") first.result.acceptFetch(reader);
  await w.poll(1440, ["main"]);
  expect(w.asked).toEqual(["main?"]);
  const again = await w.poll(2880, ["main"], { records: true });
  expect(w.asked).toEqual(["main"]);
  expect(again.result).toMatchObject({ status: "fetched", fetched: ["main"], reread: true });
});

it("says that a register answered alone, and heard nothing of the states", async () => {
  const w = worker(irve);
  const first = await w.poll(0, everything);
  if (first.result.status === "fetched") first.result.acceptFetch(reader);
  const daily = await w.poll(1440, ["main", "tariffs"]);
  expect(daily.statuses).toMatchObject([
    { outcome: "validated_unchanged", publicationFresh: false, basesOnly: true },
  ]);
});
