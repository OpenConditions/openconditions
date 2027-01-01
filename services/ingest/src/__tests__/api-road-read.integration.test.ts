import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { readCompletePublicSnapshot } from "../api/traff.js";
import { registry, situationDraft, writeSituations } from "./helpers/situations.js";

/**
 * The read a map and a trip make of road situations: none of the hazards stored
 * beside them, and what closes a road before everything else.
 */
type Rec = Record<string, unknown>;
const NOW = "2026-09-06T10:00:00.000Z";
const ROADS = "de-autobahn-events";
const QUAKES = "us-usgs-quakes";

let db: TestDatabase;
let app: ReturnType<typeof Fastify>;

const lanes = (local: string, vehicleImpact: string): Rec => ({
  id: `${local}/lanes`,
  kind: "lane_restriction",
  v: 1,
  vehicleImpact,
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
});
const closure = (local: string): Rec => ({
  id: `${local}/closure`,
  kind: "closure",
  v: 1,
  scope: "road",
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
});
const works = (local: string, effects: Rec[], phases?: Rec[]): Rec =>
  situationDraft(local, {
    kind: "roadworks",
    type: "works",
    subtype: undefined,
    effects,
    details: { kind: "roadworks", v: 1, ...(phases ? { phases } : {}) },
  });

beforeAll(async () => {
  db = await createTestDatabase();
  await syncSources(
    db.sql,
    [
      [ROADS, "roads"],
      [QUAKES, "hazards"],
    ].map(([id, domain]) => ({
      id,
      domain,
      format: "test",
      product: id,
      tier: "authoritative",
      country: "DE",
      operator: id,
      license: "CC0-1.0",
      attribution: id,
      restricted: false,
      cadenceSec: 600,
      freshnessWindowSec: 3600,
    })) as never,
  );
  await writeSituations(
    db.sql,
    ROADS,
    [
      works("a-open", [lanes("a-open", "some_lanes_closed")]),
      works("b-plain", []),
      works("c-shut", [lanes("c-shut", "all_lanes_closed")]),
      works(
        "d-phase",
        [],
        [{ id: "p1", validity: { status: "active" }, effects: [closure("d-phase")] }],
      ),
      works("e-effect", [closure("e-effect")]),
      situationDraft("f-kind", { effects: [] }),
    ],
    NOW,
  );
  const { subtype: _road, ...draft } = situationDraft("q", {}, QUAKES);
  await writeSituations(
    db.sql,
    QUAKES,
    [
      {
        ...draft,
        kind: "natural_hazard",
        type: "earthquake",
        effects: [],
        details: { kind: "natural_hazard", v: 1 },
      },
    ],
    NOW,
  );
  app = Fastify();
  registerApiRoutes(app, db.sql, { registry, now: () => new Date(NOW) });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await db?.close();
}, 30_000);

const get = async (url: string) => {
  const res = await app.inject({ method: "GET", url });
  return { status: res.statusCode, body: res.json() as Rec };
};
const locals = (body: Rec) =>
  (body["records"] as Rec[]).map((r) => String(r["id"]).split(":").at(-1));

const BBOX = "bbox=6.7,51.1,6.9,51.3";
const CLOSED = ["c-shut", "d-phase", "e-effect", "f-kind"];
const OPEN = ["a-open", "b-plain"];

it("holds no hazard when it asks for roads, for any use", async () => {
  expect(locals((await get(`/situations?${BBOX}`)).body)).toContain("q");
  for (const use of ["display", "alerts", "routing"]) {
    const { body } = await get(`/situations?${BBOX}&domain=roads&use=${use}`);
    expect(locals(body), use).toEqual([...OPEN, ...CLOSED]);
  }
});

it("lists whatever closes a road first, by kind, effect, lanes or phase", async () => {
  for (const box of [BBOX, "bbox=0,40,20,60", "source=de-autobahn-events"]) {
    const { body } = await get(`/situations?${box}&domain=roads&order=closures`);
    expect(locals(body), box).toEqual([...CLOSED, ...OPEN]);
    expect(body["next"]).toBeNull();
  }
});

it.each([1, 2, 3, 4, 5])("walks both parts in pages of %i, each record once", async (limit) => {
  const seen: unknown[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const url = `/situations?${BBOX}&domain=roads&order=closures&limit=${limit}${cursor}`;
    const { status, body } = await get(url);
    expect(status, url).toBe(200);
    seen.push(...locals(body));
    if (body["next"] === null) break;
    cursor = `&cursor=${encodeURIComponent(String(body["next"]))}`;
  }
  expect(seen).toEqual([...CLOSED, ...OPEN]);
});

it("refuses a cursor of another order rather than begin somewhere else", async () => {
  const { body } = await get(`/situations?${BBOX}&order=closures&limit=1`);
  const first = encodeURIComponent(String(body["next"]));
  expect((await get(`/situations?${BBOX}&limit=1&cursor=${first}`)).status).toBe(400);
  const plain = encodeURIComponent(`oc:situation:${ROADS}:a-open`);
  expect((await get(`/situations?${BBOX}&order=closures&cursor=${plain}`)).status).toBe(400);
  expect((await get(`/situations?${BBOX}&order=severity`)).status).toBe(400);
  expect((await get(`/situations?${BBOX}&order=closures&cursor=closures:nonsense`)).status).toBe(
    400,
  );
  expect((await get(`/features?cursor=${first}`)).status).toBe(400);
});

it("fills the feeds of navigation apps with road situations alone", async () => {
  for (const format of ["TraFF", "CIFS"] as const) {
    const { records } = await readCompletePublicSnapshot(db.sql, format, { at: new Date(NOW) });
    expect(locals({ records }), format).toEqual([...OPEN, ...CLOSED]);
  }
});
