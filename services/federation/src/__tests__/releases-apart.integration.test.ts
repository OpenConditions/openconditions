/**
 * A publisher and a subscriber of different releases: the publisher already has a
 * kind and a field the subscriber does not know yet, which is how every update of
 * the two looks for a while.
 */
import { readAgain, storePeerVersions } from "@openconditions/federation";
import {
  buildRegistry,
  type KindEntry,
  type Registry,
  type RegistryEntry,
  schemaVersions,
} from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { PeerPull } from "../peer-pull.js";
import { situationDraft } from "./ndw-fixtures.js";
import {
  EVENTS,
  introduce,
  Network,
  poll,
  prepare,
  publishCatalogue,
  type Service,
  start,
} from "./service-fixtures.integration.js";

const A = "a.example.org";
const B = "b.example.org";

/** The next minor of incidents, with a field more, and a kind nobody had before. */
function nextRelease(): Registry {
  const incident = (entry: RegistryEntry): entry is KindEntry =>
    entry.entry === "kind" && entry.class === "situation" && entry.code === "incident";
  return buildRegistry(
    productionModules.map((module) => ({
      ...module,
      entries: module.entries.flatMap((entry): RegistryEntry[] => {
        if (!incident(entry)) return [entry];
        const { crowd: _crowd, mappings: _mappings, typeMappings: _types, ...rest } = entry;
        return [
          {
            ...entry,
            version: "1.99",
            details: (k: Parameters<NonNullable<KindEntry["details"]>>[0]) => {
              const shape = entry.details?.(k) ?? {};
              return { ...shape, towTrucks: shape["vehiclesInvolved"] };
            },
          } as KindEntry,
          { ...rest, code: "derailment", version: "1.0" } as KindEntry,
        ];
      }),
    })),
  );
}
const newer = nextRelease();

let ahead = 0;
let startAt = 0;
const clock = { now: () => new Date(startAt + ahead * 1000).toISOString() };
let net: Network;
let a: Service;
let b: Service;

beforeEach(async () => {
  net = new Network();
  startAt = Date.now();
  ahead = 0;
  const [pa, pb] = await Promise.all([prepare(A), prepare(B)]);
  a = await start(net, pa, [{ id: B, key: pb.key }], clock);
  const receive = [{ source: EVENTS, coverage: { situation: "current" } }];
  b = await start(net, pb, [{ id: A, key: pa.key, over: { receive } }], clock);
  await publishCatalogue(a);
  await introduce(net, [a, b]);
}, 120_000);

afterEach(async () => {
  for (const service of [a, b]) await service.close();
});

type Draft = ReturnType<typeof situationDraft>;
const plain = situationDraft("plain");
const awaited = (towTrucks = 1): Draft => {
  const draft = situationDraft("awaited");
  return { ...draft, details: { ...draft.details, towTrucks } as Draft["details"] };
};
const derailed = (): Draft => {
  const draft = situationDraft("derailed");
  return { ...draft, kind: "derailment", details: { kind: "derailment", v: 1 } } as never;
};

/** One poll of the updated publisher. */
const publish = (...situations: Draft[]) =>
  poll(a, EVENTS, clock.now(), { situations }, { registry: newer });

const shown = async () => {
  const rows = await b.sql<{ id: string; trucks: string | null }[]>`
    SELECT id, record #>> '{details,towTrucks}' AS trucks
      FROM conditions.peer_situations(${clock.now()}) ORDER BY id`;
  return rows.map(({ id, trucks }) => [id.split(":").at(-1), trucks]);
};

/** Time until the next poll and its check, and rounds until nothing is left to do. */
async function later(pull: PeerPull, seconds = 130): Promise<void> {
  ahead += seconds;
  await b.settle(A, pull);
}

const warnings = () => b.log.filter((line) => line.startsWith("warn"));

it("reads on after an update that takes more of a record than the release before did", async () => {
  await storePeerVersions(b.sql, A, schemaVersions(newer), clock.now());
  await publish(plain, awaited(), derailed());
  await b.settle(A);
  expect(await shown()).toEqual([
    ["awaited", null],
    ["plain", null],
  ]);

  // The updated process reads everything once more, for what it left out before.
  b.log.length = 0;
  const updated = b.pull(A);
  updated.deps.registry = newer;
  await b.settle(A, updated);
  expect(warnings()).toEqual([]);
  // What was held stays as it was taken until its publisher says something new of it.
  expect(await shown()).toEqual([
    ["awaited", null],
    ["derailed", null],
    ["plain", null],
  ]);
  for (let i = 0; i < 10; i += 1) {
    ahead += 600;
    await publish(plain, awaited(), derailed());
    await later(updated);
  }
  expect(await shown()).toHaveLength(3);
  await publish(plain, awaited(2), derailed());
  await later(updated);
  expect(await shown()).toContainEqual(["awaited", "2"]);
});

it("still refuses another record at a version it holds, if only in what this release drops", async () => {
  await storePeerVersions(b.sql, A, schemaVersions(newer), clock.now());
  await publish(plain, awaited());
  const pull = await b.settle(A);
  // A publisher whose record changes without a version of its own.
  await a.sql`
    UPDATE conditions.situation SET record = jsonb_set(record, '{details,towTrucks}', '3')
     WHERE id = ${awaited().id}`;
  await readAgain(b.sql, awaited().id, clock.now());
  b.log.length = 0;
  ahead += 130;
  const known = [...b.peers.forExchange("all")][0] as never;
  await pull.round(known);
  expect(warnings().join()).toContain("different records at the same publication version");
  expect(await shown()).toHaveLength(2);
});

it("takes what it left out once it knows what its peer runs now", async () => {
  await publish(plain, awaited());
  const pull = await b.settle(A);
  // Of an unknown field nobody can say what it changes, before its schema is known to be newer.
  expect(await shown()).toEqual([["plain", null]]);
  await publish(plain, awaited());
  await later(pull);
  expect(await shown()).toEqual([["plain", null]]);

  // The hourly look at the peer's actor document.
  await storePeerVersions(b.sql, A, schemaVersions(newer), clock.now());
  await publish(plain, awaited());
  await later(pull);
  expect(await shown()).toEqual([
    ["awaited", null],
    ["plain", null],
  ]);
  // Once, and not with every round after that.
  const wholeReads = () =>
    net.seen.filter(
      ({ path, body }) => path === "/peer/current" && body.includes('"baseVersion":null'),
    );
  net.seen.length = 0;
  await publish(plain, awaited());
  await later(pull);
  expect(wholeReads()).toEqual([]);
});
