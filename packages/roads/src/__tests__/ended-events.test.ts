import { drainSkipped, drainUnread, type ParseContext } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, it } from "vitest";
import { parseCarsSnapshot } from "../cars.js";
import { parseDatexSnapshot } from "../datex.js";
import { parseDigitrafficSnapshot } from "../digitraffic.js";
import { type EventFormat, events } from "../events.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { parseGeoJson } from "../geojson.js";
import { parseIbi511 } from "../ibi511.js";
import { parseOpen511 } from "../open511.js";
import { parseTrafikverket } from "../trafikverket.js";
import type { SourceDescriptor } from "../types.js";
import { parseVicDisruptions } from "../vic-disruptions.js";
import { parseWaWebeocSnapshot } from "../wa-webeoc.js";
import { parseWzdx } from "../wzdx.js";

/**
 * The publisher's own word that something is over outweighs whatever else of the entry cannot
 * be read. A status nobody can read is no such word, and neither is an older version of one.
 */
const FEED = {
  id: "xx-events",
  format: "test",
  attribution: "test",
  license: "CC0-1.0",
  freshnessWindowSec: 600,
};
const stored = (id: string) => `oc:situation:${FEED.id}:${id}`;

function read(format: EventFormat, bodies: string[], complete = true) {
  const feed = { ...FEED, ...(complete ? { snapshot: { completeness: "complete" } } : {}) };
  const main = bodies.map((body) => Buffer.from(body));
  const ctx = { fetchedAt: "2026-11-10T12:01:00Z", reference: {} } as unknown as ParseContext;
  const out = events(format)(feed as unknown as RoadReaderFeed, { main }, ctx);
  return { out, unread: drainUnread(FEED.id), skipped: drainSkipped(FEED.id) };
}

beforeEach(() => {
  drainUnread(FEED.id);
  drainSkipped(FEED.id);
});

interface Datex {
  /** The record's own id; none where "". */
  id: string;
  status?: string;
  version?: number | string;
  /** Its window ends before it begins. */
  inverted?: true;
  unplaced?: true;
}
/** One situation's records; those that are neither inverted nor nameless can be read. */
const situation = (id: string, records: Datex[]) =>
  `<situation id="${id}">${records
    .map(
      (r) => `<situationRecord xsi:type="RoadOrCarriagewayOrLaneManagement"${
        r.id === "" ? "" : ` id="${r.id}"`
      } version="${r.version ?? 1}">
        <situationRecordVersionTime>2026-11-10T11:00:00Z</situationRecordVersionTime>
        <validity><validityStatus>${r.status ?? "active"}</validityStatus><validityTimeSpecification>
          <overallStartTime>2026-11-10T10:00:00Z</overallStartTime>
          ${r.inverted ? "<overallEndTime>2026-11-10T09:00:00Z</overallEndTime>" : ""}
        </validityTimeSpecification></validity>
        ${
          r.unplaced
            ? ""
            : `<groupOfLocations xsi:type="Point"><pointByCoordinates><pointCoordinates>
          <latitude>52.37</latitude><longitude>4.89</longitude>
        </pointCoordinates></pointByCoordinates></groupOfLocations>`
        }
        <roadOrCarriagewayOrLaneManagementType>roadClosed</roadOrCarriagewayOrLaneManagementType>
      </situationRecord>`,
    )
    .join("")}</situation>`;
const datexBody = (...situations: string[]) =>
  `<d2LogicalModel xmlns="http://datex2.eu/schema/2/2_0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" modelBaseVersion="2">
    <payloadPublication xsi:type="SituationPublication"><publicationTime>2026-11-10T12:00:00Z</publicationTime>
    ${situations.join("")}</payloadPublication></d2LogicalModel>`;
const DATEX: EventFormat = { report: parseDatexSnapshot };

const announcement = (id: string, more: object = {}, details: object = {}) => ({
  type: "Feature",
  geometry: null,
  properties: {
    situationId: id,
    version: 2,
    versionTime: "2026-11-10T11:00:00Z",
    announcements: [{ title: "Road closed", ...details }],
    ...more,
  },
});
const announcements = (...features: object[]) =>
  JSON.stringify({
    type: "FeatureCollection",
    dataUpdatedTime: "2026-11-10T12:00:00Z",
    features,
  });
const DIGITRAFFIC: EventFormat = { report: parseDigitrafficSnapshot };

const carsEvent = (id: string, more: object) => ({
  "event-id": id,
  "update-number": 2,
  "update-time": { time: 1_794_312_000_000 },
  headline: { category: "closure", code: "closed" },
  geometry: { type: "Point", coordinates: [-93, 45] },
  ...more,
});
const CARS: EventFormat = { report: parseCarsSnapshot };

const INVERTED = {
  timeAndDuration: { startTime: "2026-11-10T14:00:00Z", endTime: "2026-11-10T12:00:00Z" },
};
const form = (value: unknown) => ({ form: value });

describe.each([
  ["a complete snapshot", true],
  ["any other answer", false],
])("an event that is over in %s", (_, complete) => {
  it.each<[string, EventFormat, string]>([
    [
      "DATEX II, with a window that ends before it begins",
      DATEX,
      datexBody(situation("E", [{ id: "E", status: "suspended", inverted: true }])),
    ],
    [
      "DATEX II, without a place",
      DATEX,
      datexBody(situation("E", [{ id: "E", status: "cancelled" }])).replace(
        /<groupOfLocations.*<\/groupOfLocations>/s,
        "",
      ),
    ],
    [
      "Digitraffic, with a window that ends before it begins",
      DIGITRAFFIC,
      announcements(announcement("E", { earlyClosing: "CLOSED" }, INVERTED)),
    ],
    [
      "Digitraffic, without a version that can be read",
      DIGITRAFFIC,
      announcements(
        announcement("E", { version: form(2), versionTime: "soon" }, { earlyClosing: "CANCELED" }),
      ),
    ],
    [
      "CARS, with a headline in another form",
      CARS,
      JSON.stringify([
        carsEvent("E", { status: "ENDED", headline: { category: form("closure") } }),
      ]),
    ],
    [
      "CARS, with an access in another form",
      CARS,
      JSON.stringify([carsEvent("E", { status: "DELETED", details: [{ access: form("x") }] })]),
    ],
    [
      "CARS, no longer for the public, with a headline in another form",
      CARS,
      JSON.stringify([
        carsEvent("E", { details: [{ access: "INTERNAL" }], headline: { code: form("closed") } }),
      ]),
    ],
  ])("ends: %s", (name, format, body) => {
    const { out, unread, skipped } = read(format, [body], complete);
    // What the other answers of DATEX II still can read of it is a situation that is over.
    if (!complete && name.includes("window") && format === DATEX)
      expect(out.situations).toMatchObject([
        { id: stored("E"), validity: { status: "suspended" } },
      ]);
    else expect(out.situations).toEqual([]);
    expect(unread).toBeUndefined();
    expect(skipped).toEqual({});
  });
});

describe("an event whose status nobody can read", () => {
  it.each<[string, EventFormat, string]>([
    [
      "DATEX II",
      DATEX,
      datexBody(situation("E", [{ id: "E", status: "<form>suspended</form>", inverted: true }])),
    ],
    [
      "Digitraffic",
      DIGITRAFFIC,
      announcements(announcement("E", { earlyClosing: form("CLOSED") }, INVERTED)),
    ],
    ["CARS", CARS, JSON.stringify([carsEvent("E", { status: form("ENDED") })])],
  ])("is still listed: %s", (_, format, body) => {
    expect(read(format, [body]).unread).toMatchObject({
      ids: [stored("E")],
      unnamed: 0,
      settled: [],
    });
  });
});

describe("an older version that is over", () => {
  it.each<[string, EventFormat, string, string]>([
    [
      "DATEX II",
      DATEX,
      datexBody(situation("S", [{ id: "E", status: "cancelled", version: 1 }])),
      datexBody(situation("S", [{ id: "E", version: 2, inverted: true }])),
    ],
    [
      "Digitraffic",
      DIGITRAFFIC,
      announcements(announcement("E", { version: 1, earlyClosing: "CLOSED" })),
      announcements(announcement("E", { version: 2 }, INVERTED)),
    ],
    [
      "CARS",
      CARS,
      JSON.stringify([carsEvent("E", { "update-number": 1, status: "ENDED" })]),
      JSON.stringify([carsEvent("E", { headline: { category: form("closure") } })]),
    ],
  ])("ends no newer one that nobody can read: %s", (_, format, older, newer) => {
    for (const bodies of [
      [older, newer],
      [newer, older],
    ]) {
      const { unread } = read(format, bodies);
      expect(unread?.ids).toContain(stored("E"));
      expect(unread?.settled).toEqual([]);
    }
  });
});

/** Two copies of an event, each in a body of its own: one that is over, and one nobody can read. */
const copies = {
  "DATEX II": (over: string, unread: string): [EventFormat, string, string] => [
    DATEX,
    datexBody(situation("S", [{ id: "E", status: "cancelled", version: over, unplaced: true }])),
    datexBody(situation("S", [{ id: "E", version: unread, inverted: true, unplaced: true }])),
  ],
  Digitraffic: (over: string, unread: string): [EventFormat, string, string] => [
    DIGITRAFFIC,
    announcements(announcement("E", { version: Number(over), earlyClosing: "CLOSED" })),
    announcements(
      announcement(
        "E",
        { version: Number(unread) || unread },
        { roadWorkPhases: [{ workTypes: form("x") }] },
      ),
    ).replace('"geometry":null', '"geometry":{"type":"Point","coordinates":[25,60]}'),
  ],
  CARS: (over: string, unread: string): [EventFormat, string, string] => [
    CARS,
    JSON.stringify([carsEvent("E", { "update-number": Number(over), status: "ENDED" })]),
    JSON.stringify([
      carsEvent("E", {
        "update-number": Number(unread) || unread,
        headline: { category: form("closure") },
      }),
    ]),
  ],
};

describe.each(Object.entries(copies))("%s: an event of which one copy is over", (_, of) => {
  describe.each([
    ["a complete snapshot", true],
    ["any other answer", false],
  ])("in %s", (__, complete) => {
    it.each([
      ["a later version", "1", "2"],
      ["a version that cannot be read", "1", "2a"],
      ["the same version", "2", "2"],
    ])("stands for another with %s", (___, over, unread) => {
      const [format, first, second] = of(over, unread);
      for (const bodies of [
        [first, second],
        [second, first],
      ]) {
        const answer = read(format, bodies, complete);
        expect(answer.unread?.ids).toContain(stored("E"));
        expect(answer.unread?.settled).toEqual([]);
      }
    });

    it("has ended where the other is an older version", () => {
      const [format, first, second] = of("2", "1");
      for (const bodies of [
        [first, second],
        [second, first],
      ])
        expect(read(format, bodies, complete).unread?.settled).toContain(stored("E"));
    });
  });
});

describe.each([
  ["a complete snapshot", true],
  ["any other answer", false],
])("a DATEX II situation of %s, one record of which is over", (_, complete) => {
  const over: Datex = { id: "A", status: "suspended", unplaced: true };
  it.each<[string, Datex]>([
    ["has no id", { id: "" }],
    ["has no place", { id: "B", unplaced: true }],
  ])("has not ended while another %s, in whichever body", (__, other) => {
    for (const bodies of [
      [datexBody(situation("S", [over, other]))],
      [datexBody(situation("S", [over])), datexBody(situation("S", [other]))],
      [datexBody(situation("S", [other])), datexBody(situation("S", [over]))],
    ]) {
      const { unread } = read(DATEX, bodies, complete);
      expect(unread?.ids).toContain(stored("S"));
      expect(unread?.settled).toEqual([stored("A")]);
    }
  });
});

describe("a DATEX II situation of several records", () => {
  const over = { status: "cancelled" };
  const nameless = situation("X", [{ id: "" }]);

  it("has ended once every record of it has", () => {
    const body = datexBody(
      situation("S", [
        { id: "A", ...over },
        { id: "B", ...over },
      ]),
      nameless,
    );
    expect(read(DATEX, [body]).unread).toMatchObject({
      unnamed: 1,
      settled: [stored("A"), stored("S"), stored("B")],
    });
  });

  it.each<[string, Datex]>([
    ["can be read", { id: "B" }],
    ["cannot be read", { id: "B", inverted: true }],
    ["does not say which it is", { id: "" }],
  ])("has not while one that %s is not over", (_, other) => {
    const body = datexBody(situation("S", [{ id: "A", ...over }, other]), nameless);
    const { unread } = read(DATEX, [body]);
    expect(unread?.settled).toEqual([stored("A")]);
    expect(unread?.ids.includes(stored("S"))).toBe(other.id === "" || other.inverted === true);
    expect(unread?.parts).not.toContain("A");
  });

  it("is not ended by a record of its own name", () => {
    const body = datexBody(situation("S", [{ id: "S", ...over }, { id: "B" }]), nameless);
    expect(read(DATEX, [body]).unread?.settled).toEqual([]);
  });
});

/** What a reader says of a list whose one entry has no place, with what the entry tells of itself. */
function unplaced(
  parse: (body: string, src: SourceDescriptor) => unknown,
  doc: unknown,
  more = {},
) {
  parse(JSON.stringify(doc), { ...FEED, country: "XX", ...more });
  const unread = drainUnread(FEED.id);
  drainSkipped(FEED.id);
  return unread;
}
const features = (...list: object[]) => ({ type: "FeatureCollection", features: list });
const wzdx = (core: object, more: object = {}, feature: object = {}) => ({
  feed_info: { version: "4.2" },
  ...features({
    type: "Feature",
    id: "F",
    geometry: null,
    properties: { core_details: { event_type: "work-zone", ...core }, ...more },
    ...feature,
  }),
});
const open511 = (more: object) => ({ events: [{ id: "x/E", ...more }] });
const trafikverket = (situation: object) => ({
  RESPONSE: { RESULT: [{ Situation: [{ Id: "S", ...situation }] }] },
});

describe("an entry without a place that says it is over", () => {
  it.each<[string, ReturnType<typeof unplaced>, string[]]>([
    ["WZDx, completed", unplaced(parseWzdx, wzdx({}, { event_status: "completed" })), ["F"]],
    ["WZDx, cancelled", unplaced(parseWzdx, wzdx({}, { event_status: "cancelled" })), ["F"]],
    ["Open511", unplaced(parseOpen511, open511({ status: "ARCHIVED" })), ["E"]],
    [
      "Trafikverket, its only deviation",
      unplaced(parseTrafikverket, trafikverket({ Deviation: [{ Id: "D", Suspended: true }] })),
      ["D", "S"],
    ],
    [
      "Trafikverket, one deviation of two",
      unplaced(
        parseTrafikverket,
        trafikverket({ Deviation: [{ Id: "D", Suspended: true }, { Id: "D2" }] }),
      ),
      ["D"],
    ],
    [
      "Trafikverket, deleted",
      unplaced(parseTrafikverket, {
        RESPONSE: {
          RESULT: [
            {
              Situation: [
                { Id: "S", Deleted: true },
                { Id: "S2", Deviation: [{}] },
              ],
            },
          ],
        },
      }),
      ["S"],
    ],
  ])("ends: %s", (_, unread, over) => {
    expect(unread?.settled).toEqual(over.map(stored));
    for (const id of over) expect(unread?.ids).not.toContain(stored(id));
  });

  it.each([
    ["WZDx", unplaced(parseWzdx, wzdx({}, { event_status: form("completed") })), "F"],
    ["Open511", unplaced(parseOpen511, open511({ status: form("ARCHIVED") })), "E"],
    [
      "Trafikverket",
      unplaced(parseTrafikverket, trafikverket({ Deviation: [{ Id: "D", Suspended: "true" }] })),
      "D",
    ],
  ])("does not where nobody can read that: %s", (_, unread, id) => {
    expect(unread?.settled).toEqual([]);
    expect(unread?.ids).toContain(stored(id));
  });
});

describe("an entry without a place is named", () => {
  const geojson = (properties: object, mapping: object, feature: object = {}) =>
    unplaced(parseGeoJson, features({ type: "Feature", geometry: null, properties, ...feature }), {
      geojson: mapping,
    });
  const two = { idFields: ["a", "b"] };

  it.each<[string, ReturnType<typeof unplaced>, string[]]>([
    ["GeoJSON, by its id", geojson({ eventId: 7 }, { idField: "eventId" }), ["7"]],
    ["GeoJSON, by its feature's", geojson({}, { featureId: true }, { id: "f" }), ["f"]],
    [
      "Trafikverket",
      unplaced(parseTrafikverket, trafikverket({ Deviation: [{ Id: "D" }] })),
      ["D", "S"],
    ],
    ["WZDx, by its source", unplaced(parseWzdx, wzdx({ data_source_id: "d" })), ["d:F"]],
  ])("by what it is stored under: %s", (_, unread, ids) => {
    expect(unread).toMatchObject({ entries: 1, unnamed: 0, ids: ids.map(stored) });
  });

  it.each([
    ["GeoJSON without its id", geojson({}, { idField: "eventId" })],
    ["GeoJSON with an id in another form", geojson({ eventId: form("7") }, { idField: "eventId" })],
    ["GeoJSON with one of several fields in another form", geojson({ a: "1", b: form("2") }, two)],
    [
      "GeoJSON with a feature id in another form",
      geojson({ eventId: "7" }, { featureId: true, idField: "eventId" }, { id: form("f") }),
    ],
    ["IBI 511 without its id", unplaced(parseIbi511, [{}])],
    ["IBI 511 with an id in another form", unplaced(parseIbi511, [{ ID: form(1) }])],
    ["WZDx with an id in another form", unplaced(parseWzdx, wzdx({ id: form("E") }))],
    [
      "WZDx with a source in another form",
      unplaced(parseWzdx, wzdx({ data_source_id: form("d") })),
    ],
    [
      "Victoria with an id in another form",
      unplaced(parseVicDisruptions, features({ id: "f", properties: { id: form("e") } })),
    ],
  ])("by nothing that it may not be stored under: %s", (_, unread) => {
    expect(unread).toMatchObject({ entries: 1, unnamed: 1, ids: [] });
  });

  it("by the situation alone where Trafikverket's deviation has an id in another form", () => {
    const body = trafikverket({ Deviation: [{ Id: form("D") }] });
    expect(unplaced(parseTrafikverket, body)).toMatchObject({
      unnamed: 1,
      ids: [stored("S")],
      parts: ["S"],
    });
  });

  it("where it says so, though nobody can read whether the feed is for it", () => {
    const filter = [{ field: "active", include: ["1"] }];
    const of = (active: unknown) => geojson({ id: "E", active }, { idField: "id", filter });
    expect(of(form("1"))).toMatchObject({ unnamed: 0, ids: [stored("E")] });
    expect(of("0")).toBeUndefined();
  });

  it("by no other id of a feature of Western Australia than its first", () => {
    const body = features({ type: "Feature", properties: { GlobalID: form("g"), Id: 7 } });
    const { errors } = parseWaWebeocSnapshot(JSON.stringify(body), { ...FEED, country: "AU" });
    expect(errors).toMatchObject([{ id: null }]);
  });
});

describe("a list with two copies of an entry, one that is over and one nobody can read", () => {
  const DELETED = { RESPONSE: { RESULT: [{ Situation: [{ Id: "S", Deleted: true }] }] } };
  it.each<[string, EventFormat, unknown, unknown, string]>([
    ["WZDx", { parse: parseWzdx }, wzdx({}, { event_status: "completed" }), wzdx({}), "F"],
    ["Open511", { parse: parseOpen511 }, open511({ status: "ARCHIVED" }), open511({}), "E"],
    [
      "Trafikverket, a deviation",
      { parse: parseTrafikverket },
      trafikverket({ Deviation: [{ Id: "D", Suspended: true }] }),
      trafikverket({ Deviation: [{ Id: "D" }] }),
      "D",
    ],
    [
      "Trafikverket, a situation by its deviations",
      { parse: parseTrafikverket },
      trafikverket({ Deviation: [{ Id: "D", Suspended: true }] }),
      trafikverket({ Deviation: [{ Id: "D2" }] }),
      "S",
    ],
    [
      "Trafikverket, a situation that is deleted",
      { parse: parseTrafikverket },
      DELETED,
      trafikverket({ Deviation: [{}] }),
      "S",
    ],
  ])("leaves the event as it stands: %s", (_, format, over, unread, id) => {
    for (const bodies of [
      [over, unread],
      [unread, over],
    ]) {
      const answer = read(
        format,
        bodies.map((body) => JSON.stringify(body)),
        false,
      );
      expect(answer.unread?.ids).toContain(stored(id));
      expect(answer.unread?.settled).not.toContain(stored(id));
    }
  });
});

it("ends a situation of Trafikverket by the deviations that the feed is for", () => {
  const unread = unplaced(
    parseTrafikverket,
    trafikverket({
      Deviation: [
        { Id: "D1", MessageType: "Olycka", Suspended: true },
        { Id: "D2", MessageType: "Vägarbete", Suspended: false },
      ],
    }),
    { excludeMessageTypes: ["Vägarbete"] },
  );
  expect(unread).toMatchObject({ ids: [], parts: [], settled: ["D1", "S"].map(stored) });
});

describe("a WZDx entry whose data source nobody can read", () => {
  const readable = (core: object = {}) =>
    wzdx({ data_source_id: "cdot", ...core }, {}, { id: "CO-1" }).features[0]!;
  const broken: [string, object][] = [
    ["no properties", { properties: null }],
    ["core details in another form", { properties: { core_details: "broken" } }],
    ["no data source", { properties: { core_details: { event_type: "work-zone" } } }],
  ];
  const sources = (ids: string[]) => ({
    version: "4.2",
    data_sources: ids.map((data_source_id) => ({ data_source_id })),
  });
  const of = (feed_info: object, ...list: object[]) =>
    unplaced(parseWzdx, { feed_info, ...features(...list) });
  const lost = (more: object) => ({ type: "Feature", id: "CO-123", geometry: null, ...more });

  it.each(broken)("names no record where the others state theirs: %s", (_, more) => {
    // The other one has no place, and is named.
    expect(of({ version: "4.2" }, lost(more), readable())).toMatchObject({
      unnamed: 1,
      ids: [stored("cdot:CO-1")],
    });
  });

  it.each(broken)("names no record where the feed alone states them: %s", (_, more) => {
    expect(of(sources(["cdot"]), lost(more))).toMatchObject({ unnamed: 1, ids: [] });
  });

  it.each(broken)("has its plain id where nothing states any: %s", (_, more) => {
    const plain = readable({ data_source_id: undefined });
    expect(of({ version: "4.2" }, lost(more), plain)).toMatchObject({
      unnamed: 0,
      ids: [stored("CO-123"), stored("CO-1")],
    });
  });
});
