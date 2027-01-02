import { readFileSync } from "node:fs";
import { listSituations } from "@openconditions/core";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

/**
 * Whoever changes the form of one field still lists the entries nobody can read then. What is
 * stored of them stands, what can be read takes effect, and what is gone ends.
 */
const registry = productionRegistry();
const START = Date.parse("2026-06-25T17:00:00Z");
const HOUR = 60;
const DAY = 24 * HOUR;

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../../packages/${path}`, import.meta.url), "utf8"));
const iso = (minute: number) => new Date(START + minute * 60_000).toISOString();

/** A feed of the catalogue under an id of the test's own, polled by the clock the test gives. */
async function harness(
  id: string,
  name: string,
  cls: "situation" | "feature",
  over: Partial<ReturnType<typeof repoFeed>> = {},
) {
  const { endpoints, ...rest } = repoFeed(id);
  const feed = { ...rest, ...over, id: name, endpoints: { main: endpoints["main"]! } };
  const answer = (body: unknown) =>
    typeof body === "string"
      ? new Response(body, { headers: { "content-type": "application/xml" } })
      : Response.json(body);
  await syncSources(db.sql, [feed]);
  const roles = createRoleState();
  const fetchState = createFetchState();
  const live = () =>
    db.sql<{ id: string; until: Date | null }[]>`
      SELECT source_record_id AS id, expires_at AS until FROM ${db.sql(`conditions.${cls}`)}
       WHERE source_id = ${name} AND tombstoned_at IS NULL ORDER BY id`;
  return {
    poll: (minute: number, body: unknown) =>
      runSource(feed, {
        sql: db.sql,
        roles,
        fetchState,
        credentials: { "au-nsw-tfnsw.api_key": "key" },
        // New Zealand's second layer lists nothing here.
        fetch: async (url) =>
          answer(
            String(url).includes("/FeatureServer/1/")
              ? { type: "FeatureCollection", features: [] }
              : body,
          ),
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => iso(minute),
        model: { registry, instanceId: "test.local" },
      }),
    live,
    ids: async () => (await live()).map((row) => row.id),
    status: async () =>
      (
        await db.sql`
          SELECT last_error, last_outcome, consecutive_failures, freshness_deadline
            FROM conditions.source_status WHERE source = ${name}`
      )[0]!,
  };
}

const nzta = fixture("roads/src/__tests__/fixtures/nzta-nz/road-events.geojson") as {
  features: { properties: Record<string, unknown> }[];
};
interface Entry {
  id: string;
  /** Its place has a form nobody reads. */
  unread?: boolean;
  text?: string;
}
/** New Zealand's road events as a list of `entries`. */
const closures = (entries: readonly Entry[]) => ({
  ...nzta,
  features: entries.map(({ id, unread, text }) => {
    const at = [170 + (Number(id) % 100) / 20, -45 + Number(id) / 1000];
    return {
      ...nzta.features[0]!,
      geometry: unread ? { type: "Place", at } : { type: "Point", coordinates: at },
      properties: {
        ...nzta.features[0]!.properties,
        eventId: id,
        ...(text === undefined ? {} : { locationArea: text }),
      },
    };
  }),
});
const named = (from: number, to: number): Entry[] =>
  Array.from({ length: to - from }, (_, i) => ({ id: String(100 + from + i) }));
const unread = (entries: readonly Entry[]) => entries.map((entry) => ({ ...entry, unread: true }));
const idsOf = (...entries: readonly (readonly Entry[])[]) =>
  entries
    .flat()
    .map(({ id }) => id)
    .sort();

describe("events that name themselves", () => {
  it("stand for as long as they are listed, though most of them cannot be read", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "changed-form", "situation");
    await poll(0, closures(named(0, 40)));
    expect((await status())["last_error"]).toBeNull();
    const changed = unread(named(0, 26));
    // Long after as many answers agreed as confirm any other change, and after every bound.
    for (const minute of [5, 10, 15, 20, 25, 6 * HOUR, 4 * DAY, 30 * DAY]) {
      expect(await poll(minute, closures([...changed, ...named(26, 40)]))).toMatchObject({
        outcome: "changed",
        deleted: 0,
        rejected: 26,
      });
      expect(await ids()).toEqual(idsOf(named(0, 40)));
      expect((await status())["last_error"]).toBe(
        "26 entries of the answer cannot be read; 26 stored situation(s) they name stand as they " +
          `were last read (since ${iso(5)})`,
      );
    }
  });

  it("let everything beside them open, change and end at once", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "living-beside", "situation");
    await poll(0, closures(named(0, 40)));
    const changed = unread(named(0, 26));
    await poll(5, closures([...changed, ...named(26, 40)]));
    // Three open, one ends that could be read, and one that could not.
    const next = [...changed.slice(1), ...named(27, 43)];
    expect(await poll(10, closures(next))).toMatchObject({ inserted: 3, deleted: 2 });
    expect(await ids()).toEqual(idsOf(named(1, 26), named(27, 43)));
    // Once they can be read again, nothing is left of it.
    const text = "Another area";
    const all = named(1, 43).map((entry) => ({ ...entry, text }));
    expect(await poll(15, closures(all))).toMatchObject({ inserted: 1, deleted: 0 });
    expect(await ids()).toEqual(idsOf(named(1, 43)));
    expect((await status())["last_error"]).toBeNull();
    expect(
      await db.sql`SELECT 1 FROM conditions.source_unread WHERE source_id = 'living-beside'`,
    ).toHaveLength(0);
  });

  it("stand as well where fewer than half of the list cannot be read", async () => {
    const { poll, ids } = await harness("nz-nzta-events", "few-changed", "situation");
    await poll(0, closures(named(0, 40)));
    for (const minute of [5, 10, 15, 20]) {
      await poll(minute, closures([...unread(named(0, 10)), ...named(10, 40)]));
      expect(await ids()).toEqual(idsOf(named(0, 40)));
    }
  });

  it("stand where nobody can read any of them, and the poll says that it failed", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "all-changed", "situation");
    await poll(0, closures(named(0, 40)));
    const fresh = (await status())["freshness_deadline"];
    const until = async () =>
      (
        await db.sql<{ at: Date }[]>`
          SELECT records_until AS at FROM conditions.source_evidence WHERE source = 'all-changed'`
      )[0]!.at.getTime();
    let before = await until();
    for (const [failures, minute] of [5, 10, 15, 20].entries()) {
      const polled = await poll(minute, closures(unread(named(0, 40))));
      expect(polled).toMatchObject({ outcome: "failed", deleted: 0 });
      expect(polled.error).toMatch(/every usable record of the snapshot was rejected \(40\)/);
      expect(await ids()).toEqual(idsOf(named(0, 40)));
      expect(await status()).toMatchObject({
        last_outcome: "failed",
        consecutive_failures: failures + 1,
        last_error: expect.stringMatching(/rejected \(40\).*40 stored situation\(s\) they name/),
        // It heard nothing of how things are now.
        freshness_deadline: fresh,
      });
      // The source's polls carry them on, or the sweep would end them within the hour.
      const now = await until();
      expect(now).toBeGreaterThan(before);
      before = now;
    }
    // One that is no longer listed is gone, whatever the others are like.
    await poll(25, closures(unread(named(1, 40))));
    expect(await ids()).toEqual(idsOf(named(1, 40)));
  });

  it("do not stand for entries the publisher never writes readably", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "noise", "situation");
    const noise = unread(named(50, 80));
    await poll(0, closures([...named(0, 6), ...noise]));
    expect(await poll(5, closures([...named(0, 1), ...noise]))).toMatchObject({
      outcome: "changed",
      deleted: 5,
    });
    expect(await ids()).toEqual(["100"]);
    expect((await status())["last_error"]).toBeNull();
  });
});

describe("records whose entries do not say which they are", () => {
  const sites = (
    fixture("parking/src/__tests__/fixtures/tfnsw-full-list.json") as Record<string, unknown>[]
  ).slice(0, 3);
  const nameless = (site: Record<string, unknown>) => ({ ...site, facility_id: null });

  it("stay for a week where they are places, and no longer", async () => {
    const { poll, ids, status } = await harness(
      "au-nsw-tfnsw-parking",
      "nameless-sites",
      "feature",
    );
    await poll(0, sites);
    const all = await ids();
    expect(all).toHaveLength(3);
    const [first, ...others] = sites;
    const body = [first, ...others.map(nameless)];
    for (const minute of [5, 10, 15, 6 * DAY, 7 * DAY]) {
      expect(await poll(minute, body)).toMatchObject({ deleted: 0 });
      expect(await ids()).toEqual(all);
      expect((await status())["last_error"]).toContain(
        "2 entries of the answer cannot be read; 2 stored feature(s) it does not name may be " +
          `among them and stand until ${iso(5 + 7 * DAY)} at the latest (since ${iso(5)})`,
      );
    }
    expect(await poll(5 + 7 * DAY, body)).toMatchObject({ deleted: 2 });
    expect(await ids()).toEqual([String(first!["facility_id"])]);
    // What nobody can read now is of nothing that is stored.
    expect((await status())["last_error"]).toBeNull();
    expect(await poll(10 + 7 * DAY, body)).toMatchObject({ deleted: 0 });
  });

  it("stay for three days where they are events, each from when it went missing", async () => {
    const { poll, ids } = await harness("nz-nzta-events", "nameless-events", "situation");
    /** A list with `n` entries that are not even objects. */
    const list = (n: number, rest: Entry[]) => ({
      ...nzta,
      features: [...closures(rest).features, ...Array.from({ length: n }, () => null)],
    });
    await poll(0, list(0, named(0, 40)));
    await poll(5, list(2, named(2, 40)));
    expect(await ids()).toEqual(idsOf(named(0, 40)));
    // As many as before cannot be read, so the next one that is missing is none of them.
    expect(await poll(10, list(2, named(3, 40)))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(idsOf(named(0, 2), named(3, 40)));
    // One more cannot be read, just as another went missing.
    await poll(DAY, list(3, named(4, 40)));
    expect(await ids()).toEqual(idsOf(named(0, 2), named(3, 40)));
    expect(await poll(5 + 3 * DAY, list(3, named(4, 40)))).toMatchObject({ deleted: 2 });
    expect(await poll(4 * DAY - 5, list(3, named(4, 40)))).toMatchObject({ deleted: 0 });
    expect(await poll(4 * DAY, list(3, named(4, 40)))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(idsOf(named(4, 40)));
  });

  it("end as soon as nothing is left that could be them", async () => {
    const { poll, ids } = await harness("au-nsw-tfnsw-parking", "nameless-mended", "feature");
    await poll(0, sites);
    const all = await ids();
    await poll(5, [sites[0], ...sites.slice(1).map(nameless)]);
    expect(await ids()).toEqual(all);
    expect(await poll(10, sites.slice(0, 2))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(sites.slice(0, 2).map((site) => String(site["facility_id"])));
  });
});

it("carries a record whose format gives each answer's records a time of their own", async () => {
  const { poll, live } = await harness("au-wa-mainroads-closures-events", "timed", "situation");
  const list = fixture("roads/src/__tests__/fixtures/wa-webeoc/live.geojson") as {
    features: object[];
  };
  expect((await poll(0, list)).error).toBeUndefined();
  const before = await live();
  expect(before.length).toBeGreaterThan(0);
  const until = before[0]!.until!.getTime();
  const unplaced = {
    ...list,
    features: list.features.map((f) => ({ ...f, geometry: null })),
  };
  expect((await poll(10, unplaced)).error).toBeUndefined();
  const after = await live();
  expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
  expect(after[0]!.until!.getTime()).toBe(until + 10 * 60_000);
});

it("brings back nothing that is past its own time for an entry that does not name it", async () => {
  const { poll, live } = await harness(
    "au-wa-mainroads-closures-events",
    "timed-out",
    "situation",
    { snapshot: { completeness: "complete" } },
  );
  const list = fixture("roads/src/__tests__/fixtures/wa-webeoc/live.geojson") as {
    features: { properties: Record<string, unknown> }[];
  };
  expect((await poll(0, list)).error).toBeUndefined();
  const before = await live();
  const [unplaced, missing, read] = before.map(({ id }) => id);
  const own = before[0]!.until!.getTime();
  const entryOf = (id = "") => {
    const entry = list.features.find(({ properties }) =>
      id.includes(String(properties["GlobalID"])),
    );
    expect(entry).toBeDefined();
    return entry!;
  };
  // One entry has no place, one is readable, and one does not say which record it is of.
  const features = [
    { ...entryOf(unplaced), geometry: null },
    entryOf(read),
    { ...entryOf(missing), properties: {} },
  ];
  const minute = (own - START) / 60_000 + 30;
  expect((await poll(minute, { ...list, features })).error).toBeUndefined();
  const after = new Map((await live()).map(({ id, until }) => [id, until!.getTime()]));
  expect(after.get(unplaced!)).toBeGreaterThan(own);
  expect(after.get(read!)).toBeGreaterThan(own);
  expect(after.get(missing!) ?? own).toBe(own);
});

describe("a situation of several records of which one cannot be read", () => {
  interface Part {
    id: string;
    type?: "Accident" | "PublicEvent" | "VehicleObstruction" | "RoadOrCarriagewayOrLaneManagement";
    does?: "roadClosed" | "laneClosures";
    /** Where it is, and until when. */
    at?: number;
    until?: string;
    text?: string;
    version?: number;
    over?: true;
    unread?: true;
    unplaced?: true;
  }
  const part = ({
    id,
    type,
    does,
    at = 6.1,
    until,
    text,
    version = 1,
    over,
    unread,
    unplaced,
  }: Part) =>
    `<situationRecord xsi:type="${type ?? "RoadOrCarriagewayOrLaneManagement"}" id="${id}" version="${version}">
      <situationRecordCreationTime>2026-06-25T10:00:00Z</situationRecordCreationTime>
      <situationRecordVersionTime>${unread ? "<form/>soon" : "2026-06-25T10:00:00Z"}</situationRecordVersionTime>
      <probabilityOfOccurrence>certain</probabilityOfOccurrence>
      <validity><validityStatus>${over ? "suspended" : "active"}</validityStatus><validityTimeSpecification>
        <overallStartTime>2026-06-25T10:00:00Z</overallStartTime>
        ${until === undefined ? "" : `<overallEndTime>${until}</overallEndTime>`}
      </validityTimeSpecification></validity>
      ${text === undefined ? "" : `<generalPublicComment><comment><values><value lang="en">${text}</value></values></comment></generalPublicComment>`}
      ${
        unplaced
          ? ""
          : `<groupOfLocations xsi:type="Point"><pointByCoordinates><pointCoordinates>
        <latitude>49.6</latitude><longitude>${at}</longitude>
      </pointCoordinates></pointByCoordinates></groupOfLocations>`
      }
      ${type === "Accident" ? "<accidentType>collision</accidentType>" : ""}
      ${type === "PublicEvent" ? "<publicEventType>sportsMeeting</publicEventType>" : ""}
      ${type === "VehicleObstruction" ? "<vehicleObstructionType>vehicleOnFire</vehicleObstructionType>" : ""}
      ${does === undefined ? "" : `<roadOrCarriagewayOrLaneManagementType>${does}</roadOrCarriagewayOrLaneManagementType>`}
    </situationRecord>`;
  const body = (...situations: Part[][]) =>
    `<d2LogicalModel xmlns="http://datex2.eu/schema/2/2_0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" modelBaseVersion="2">
      <exchange><supplierIdentification><country>lu</country><nationalIdentifier>T</nationalIdentifier></supplierIdentification></exchange>
      <payloadPublication xsi:type="SituationPublication" lang="en"><publicationTime>2026-06-25T16:59:00Z</publicationTime>
      <publicationCreator><country>lu</country><nationalIdentifier>T</nationalIdentifier></publicationCreator>
      ${situations.map((parts, i) => `<situation id="S${i || ""}" version="1">${parts.map(part).join("")}</situation>`).join("")}
      </payloadPublication></d2LogicalModel>`;
  /** A situation that none of this is about, so that the list is never short of everything. */
  const OTHER: Part = { id: "other", does: "roadClosed", at: 6.5 };

  type Rec = Record<string, unknown>;
  async function situations(name: string, complete = true) {
    const h = complete
      ? await harness("lu-cita-events", name, "situation", {
          snapshot: { completeness: "complete" },
        })
      : await harness("es-dgt-events", name, "situation");
    return {
      ...h,
      poll: async (minute: number, ...parts: Part[]) => {
        const polled = await h.poll(minute, body(parts, [OTHER]));
        expect(polled.error).toBeUndefined();
        return polled;
      },
      stored: async () =>
        Object.fromEntries(
          (
            await db.sql<{ id: string; record: Rec; revision: number }[]>`
              SELECT source_record_id AS id, record, revision FROM conditions.situation
               WHERE source_id = ${name} AND tombstoned_at IS NULL AND source_record_id <> 'S1'`
          ).map(({ id, record, revision }) => [
            id,
            {
              ...record,
              revision,
              effects: Object.fromEntries(
                (record["effects"] as Rec[]).map((e) => [e["id"] as string, e]),
              ),
            } as Rec & { revision: number; effects: Record<string, Rec> },
          ]),
        ),
    };
  }
  const CLOSED: Part = { id: "A", does: "roadClosed", text: "Closed" };
  const LANE: Part = { id: "B", does: "laneClosures", at: 6.2, until: "2026-12-01T00:00:00Z" };
  const lost = (one: Part): Part => ({ ...one, unread: true });

  it("says what the others say now, and keeps the effects of that one alone", async () => {
    const { poll, stored, status } = await situations("parts-beside");
    await poll(0, CLOSED, LANE);
    const before = (await stored())["S"]!;
    expect(Object.keys(before.effects)).toEqual(["A/closure", "B/lane_restriction"]);

    // Nothing else changed, so nothing is written.
    expect(await poll(5, CLOSED, lost(LANE))).toMatchObject({ updated: 0, deleted: 0 });
    expect((await stored())["S"]).toEqual(before);
    expect((await status())["last_error"]).toMatch(/1 entry .* 1 stored situation/);

    // The road is open but for a lane, elsewhere and for a shorter time.
    const now: Part = {
      ...CLOSED,
      does: "laneClosures",
      text: "Partly open",
      at: 6.3,
      until: "2026-07-01T00:00:00Z",
      version: 2,
    };
    expect(await poll(10, now, lost(LANE))).toMatchObject({ updated: 1 });
    const after = (await stored())["S"]!;
    expect(Object.keys(after.effects).sort()).toEqual(["A/lane_restriction", "B/lane_restriction"]);
    expect(after.effects["B/lane_restriction"]).toEqual(before.effects["B/lane_restriction"]);
    expect(after).toMatchObject({
      type: "closure",
      subtype: "lane",
      headline: [{ text: "Partly open" }],
      validity: { end: "2026-07-01T00:00:00Z" },
      location: { geometry: { coordinates: [6.3, 49.6] } },
    });
    for (const minute of [15, 20])
      expect(await poll(minute, now, lost(LANE))).toMatchObject({ updated: 0, deleted: 0 });

    // Read again, over, or no longer listed, nothing old is left of it.
    await poll(25, now, { ...LANE, at: 6.25, version: 2 });
    const read = (await stored())["S"]!.effects["B/lane_restriction"]!;
    expect(read).toMatchObject({ location: { geometry: { coordinates: [6.25, 49.6] } } });
    await poll(30, now, lost(LANE));
    expect((await stored())["S"]!.effects).toHaveProperty("B/lane_restriction");
    await poll(35, now, { ...lost(LANE), over: true });
    expect(Object.keys((await stored())["S"]!.effects)).toEqual(["A/lane_restriction"]);
    await poll(40, now, LANE);
    await poll(45, now);
    expect(Object.keys((await stored())["S"]!.effects)).toEqual(["A/lane_restriction"]);
    expect((await status())["last_error"]).toBeNull();
  });

  it("keeps the time and place an effect had from the situation, and its severity", async () => {
    const { poll, stored } = await situations("parts-moved");
    const same = { at: 6.1, until: "2026-12-01T00:00:00Z" };
    const lane: Part = { id: "A", does: "laneClosures", ...same };
    const closure: Part = { id: "B", does: "roadClosed", ...same };
    await poll(0, lane, closure);
    const before = (await stored())["S"]!;
    expect(before).toMatchObject({ subtype: "lane", severity: { label: "major" } });
    expect(before.effects["B/closure"]).not.toHaveProperty("location");

    const elsewhere = { ...lane, at: 6.4, until: "2026-08-01T00:00:00Z", version: 2 };
    await poll(5, elsewhere, lost(closure));
    const after = (await stored())["S"]!;
    expect(after).toMatchObject({
      location: { geometry: { coordinates: [6.4, 49.6] } },
      // By the lane alone it would be less.
      severity: { label: "major", source: "derived" },
    });
    expect(after.effects["B/closure"]).toMatchObject({
      validity: { end: same.until },
      location: { geometry: { coordinates: [same.at, 49.6] } },
    });
    expect(after.effects["A/lane_restriction"]).not.toHaveProperty("location");
    expect(await poll(10, elsewhere, lost(closure))).toMatchObject({ updated: 0 });
    await poll(15, lane, closure);
    expect((await stored())["S"]!.effects).toEqual(before.effects);
  });

  it("leaves what a situation is to that one where it is led by it, and takes what the others do now", async () => {
    const { poll, stored } = await situations("parts-led");
    const accident: Part = { id: "A", type: "Accident", text: "Collision" };
    await poll(0, accident, LANE);
    expect((await stored())["S"]).toMatchObject({ kind: "incident" });

    // Nothing else changed, so nothing is written, and nothing is there twice.
    const before = await stored();
    expect(await poll(5, lost(accident), LANE)).toMatchObject({ inserted: 0, updated: 0 });
    expect(await stored()).toEqual(before);

    const closed: Part = { ...LANE, does: "roadClosed", until: "2026-09-01T00:00:00Z", version: 2 };
    expect(await poll(10, lost(accident), closed)).toMatchObject({ inserted: 0, updated: 1 });
    const now = (await stored())["S"]!;
    expect(now).toMatchObject({
      kind: "incident",
      headline: before["S"]!["headline"],
      validity: before["S"]!["validity"],
      location: { geometry: { coordinates: [6.1, 49.6] } },
    });
    expect(Object.keys(now.effects)).toEqual(["B/closure"]);
    expect(now.effects["B/closure"]).toMatchObject({
      validity: { end: closed.until },
      location: { geometry: { coordinates: [6.2, 49.6] } },
    });
    expect(await poll(15, lost(accident), closed)).toMatchObject({ updated: 0 });
    // The publisher's word ends it at once, and what is left is led by the closure.
    await poll(20, { ...lost(accident), over: true }, closed);
    expect(await stored()).toMatchObject({ S: { kind: "closure" } });
  });

  it("raises and lowers the severity of a situation that is led by that one", async () => {
    const { poll, stored } = await situations("parts-severity");
    const works: Part = { id: "A", does: "laneClosures" };
    const severity = async () => ((await stored())["S"]!["severity"] as Rec)["label"];
    await poll(0, works, LANE);
    const lower = await severity();
    await poll(5, lost(works), { ...LANE, does: "roadClosed", version: 2 });
    expect(await severity()).toBe("major");
    await poll(10, lost(works), { ...LANE, version: 3 });
    expect(await severity()).toBe(lower);
    expect(lower).not.toBe("major");
  });

  it("keeps the effects of a record that lost its id, until it is there again", async () => {
    const { poll, stored } = await situations("parts-nameless");
    await poll(0, CLOSED, LANE);
    const before = await stored();
    expect(await poll(5, CLOSED, { ...LANE, id: "" })).toMatchObject({ updated: 0 });
    expect(await stored()).toEqual(before);
    await poll(10, CLOSED);
    expect(Object.keys((await stored())["S"]!.effects)).toEqual(["A/closure"]);
  });

  it("keeps two natures of one situation apart while the first cannot be read", async () => {
    const { poll, stored } = await situations("parts-natures");
    const accident: Part = { id: "A", type: "Accident" };
    const fire: Part = { id: "B", type: "VehicleObstruction", at: 6.2 };
    await poll(0, accident, fire);
    const before = await stored();
    expect(Object.keys(before).sort()).toEqual(["B", "S"]);
    await poll(5, lost(accident), fire);
    const after = await stored();
    expect(after["S"]).toMatchObject({ kind: "incident", type: "accident" });
    expect(after["B"]).toMatchObject({ type: before["B"]!["type"], groupId: "S" });
  });

  it("ends with the last of its records but for what nobody can read of it", async () => {
    const { poll, stored } = await situations("parts-over");
    await poll(0, CLOSED, LANE);
    await poll(5, { ...CLOSED, over: true }, lost(LANE));
    expect(Object.keys((await stored())["S"]!.effects)).toEqual(["B/lane_restriction"]);
    await poll(10, { ...CLOSED, over: true }, { ...lost(LANE), over: true });
    expect(await stored()).toEqual({});
  });

  it("is as severe as what is left of it", async () => {
    const { poll, stored } = await situations("parts-lowered");
    const severity = async () => (await stored())["S"]!["severity"];
    for (const [i, first] of (
      [
        { id: "A", does: "laneClosures" },
        // Of this kind alone nobody can say how severe it is.
        { id: "A", type: "PublicEvent" },
      ] satisfies Part[]
    ).entries()) {
      await poll(i * 20, first);
      const alone = await severity();
      await poll(i * 20 + 5, first, { ...LANE, does: "roadClosed" });
      expect(await severity()).toEqual({ label: "major", source: "derived" });
      await poll(i * 20 + 10, lost(first));
      expect(await severity()).toEqual(alone);
      expect(alone).toEqual(
        i === 0 ? { label: "moderate", source: "derived" } : { label: "unknown" },
      );
    }
  });

  it.each([
    ["has ended", "parts-lead-over", true],
    ["is gone", "parts-lead-gone", false],
  ])("says nothing of its first record once that %s", async (_, name, listed) => {
    const { poll, stored } = await situations(name);
    const accident: Part = {
      id: "A",
      type: "Accident",
      text: "Collision",
      until: "2026-06-26T10:00:00Z",
    };
    // One effect has the time and the place of the accident, and one its own.
    const same: Part = { ...accident, id: "C", type: undefined, text: undefined };
    const closed: Part = { ...same, does: "roadClosed" };
    await poll(0, accident, LANE, closed);
    const before = (await stored())["S"]!;
    expect(before.effects["C/closure"]).not.toHaveProperty("location");

    const ended = listed ? [{ ...accident, over: true as const }] : [];
    await poll(5, ...ended, lost(LANE), lost(closed));
    const after = (await stored())["S"]!;
    expect(after).toMatchObject({
      kind: "other",
      type: "other",
      severity: { label: "major", source: "derived" },
      validity: before.effects["B/lane_restriction"]!["validity"],
      location: before.effects["B/lane_restriction"]!["location"],
      provenance: { recordId: "S", recordVersion: "B/1" },
      effects: {
        "C/closure": { validity: before["validity"], location: before["location"] },
      },
    });
    expect(after.effects["B/lane_restriction"]).not.toHaveProperty("location");
    expect(after.effects["B/lane_restriction"]).not.toHaveProperty("validity");
    expect(after).not.toHaveProperty("headline");
    expect(after["provenance"]).not.toHaveProperty("sourceUpdatedAt");

    // It stands like that, and is led by what can be read of it again.
    expect(await poll(10, ...ended, lost(LANE), lost(closed))).toMatchObject({
      updated: 0,
      deleted: 0,
    });
    await poll(15, lost(LANE));
    expect((await stored())["S"]).toMatchObject({
      kind: "other",
      severity: { label: "moderate" },
      validity: { end: LANE.until },
    });
    await poll(20, LANE);
    expect((await stored())["S"]).toMatchObject({ kind: "closure", subtype: "lane" });
    await poll(25);
    expect(await stored()).toEqual({});
  });

  it("is in force no longer than it says itself", async () => {
    const { poll, stored } = await situations("parts-past");
    const today: Part = { ...CLOSED, until: "2026-06-25T18:00:00Z" };
    const shown = async (minute: number) => {
      const execute = async (query: string, params?: unknown[]) =>
        (await db.sql.unsafe(query, params as never)) as never;
      const { records } = await listSituations(
        { execute },
        { at: new Date(iso(minute)), scope: "operator", sources: ["parts-past"], limit: 10 },
      );
      return records.map((record) => (record["provenance"] as Rec)["recordId"]);
    };
    await poll(0, today);
    expect((await shown(0)).sort()).toEqual(["S", "S1"]);
    await poll(70, lost(today));
    expect(Object.keys(await stored())).toEqual(["S"]);
    expect(await shown(70)).toEqual(["S1"]);
  });

  it.each(["18811074", "REC/1"])(
    "stands for its first record whatever form that one's id has: %s",
    async (id) => {
      const { poll, stored } = await situations(`parts-id-${id.length}`, false);
      const accident: Part = { id, type: "Accident", text: "Collision" };
      await poll(0, accident);
      const before = await stored();
      expect(before).toMatchObject({ S: { kind: "incident", effects: {} } });
      await poll(5, { ...accident, unplaced: true });
      expect(await stored()).toEqual(before);
      // Beside one that can be read it keeps what it says as a whole.
      await poll(10, { ...accident, unplaced: true }, LANE);
      expect(await stored()).toMatchObject({
        S: { kind: "incident", headline: before["S"]!["headline"] },
      });
      await poll(15, LANE);
      expect(await stored()).toMatchObject({ S: { kind: "closure" } });
    },
  );

  it("ends although a record of it was never read", async () => {
    const { poll, stored } = await situations("parts-never");
    const never = lost({ id: "C", does: "laneClosures" });
    await poll(0, CLOSED, never);
    expect(Object.keys(await stored())).toEqual(["S"]);
    await poll(5, never);
    expect(await stored()).toEqual({});
  });
});
