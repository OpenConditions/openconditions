import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readCatalogDir, toCatalogFeed } from "@openconditions/ingest-framework";
import { type Effect, isValidityInEffectAt, type Validity } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { roadsDomain } from "../descriptor.js";
import type { RoadReaderFeed } from "../feed-schema.js";
import { feedToSourceDescriptor } from "../feeds.js";
import { parseGeoJson } from "../geojson.js";
import { type SituationDraft, situationDrafts } from "../situation/assemble.js";

/**
 * What the catalogue's GeoJSON feeds state of a closed road, each in its own
 * words. The words are those the publishers write: of the captured payloads, or
 * as the catalogue's notes record them where the repository keeps no payload.
 */

const feeds = new Map(
  readCatalogDir(resolve(import.meta.dirname, "../../../../feeds"), [roadsDomain], {
    otherDomains: "ignore",
  }).files.flatMap((file) =>
    file.feeds.map((definition) => {
      const feed = toCatalogFeed(definition, {
        domain: file.domain,
        region: file.region,
        file: file.path,
        maintainers: file.maintainers,
      });
      return [feed.id, feed as unknown as RoadReaderFeed] as const;
    }),
  ),
);

const FETCHED = "2026-08-10T10:00:00Z";

function read(feedId: string, body: string | Buffer, fetchedAt = FETCHED): SituationDraft[] {
  const source = feedToSourceDescriptor(feeds.get(feedId) as RoadReaderFeed, new Date(fetchedAt));
  return situationDrafts(parseGeoJson(body, source), { source, fetchedAt });
}

/** The one situation of a record with these properties. */
function situation(feedId: string, properties: Record<string, unknown>): SituationDraft {
  const geometry = { type: "Point", coordinates: [13.4, 51.3] };
  const feature = { type: "Feature", id: "layer.1", geometry, properties };
  const drafts = read(feedId, JSON.stringify({ type: "FeatureCollection", features: [feature] }));
  expect(drafts, feedId).toHaveLength(1);
  return drafts[0] as SituationDraft;
}

const effects = (draft: SituationDraft) => draft["effects"] as (Effect & { scope?: string })[];
const closure = (draft: SituationDraft) => effects(draft).find(({ kind }) => kind === "closure");

describe("a closure a GeoJSON feed states", () => {
  it.each<[string, string, closed: string[], open: string[]]>([
    [
      "de-nw-aachen-events",
      "symbol",
      ["Vollsperrung - aktuell", "Vollsperrung - zukünftig"],
      ["Teilsperrung - aktuell", "starke Verkehrsbehinderung - aktuell"],
    ],
    [
      "de-bb-cottbus-events",
      "art_sperru",
      ["Vollsperrung"],
      ["halbseitige Sperrung", "halbseitige Sperrung mit Einbahnstraßenregelung"],
    ],
    [
      "de-bw-trk-events",
      "sperrung",
      ["mit Vollsperrung"],
      ["mit Sperrung in eine Fahrtrichtung", "mit Verkehrsbehinderung"],
    ],
    ["de-by-ingolstadt-events", "SPERR_ART", ["13", "23"], ["12", "22", "11"]],
    [
      "de-mv-rostock-events",
      "verkehrsbeeintraechtigungen",
      [
        "Sicherungsmaßnahmen entlang der Straße, Vollsperrung",
        "Sicherungsmaßnahmen entlang der Straße, Verkehrsraumeinschränkungen, Vollsperrung",
      ],
      [
        // Staged works: when which of the two holds is not said.
        "halbseitige Sperrung, Sicherungsmaßnahmen entlang der Straße, Vollsperrung",
        "halbseitige Sperrung, Sicherungsmaßnahmen entlang der Straße",
      ],
    ],
    [
      "de-nw-bochum-events",
      "BEEINTRAEC",
      ["Vollsperrung Fahrbahn", "Vollsperrung Fahrbahn, Vollsperrung Gehweg"],
      [
        "Einsatz Lichtsignalanlage, Vollsperrung Gehweg",
        "Vollsperrung einer Richtungsfahrbahn, Spurverlegung",
        "Vollsperrung Fahrbahn, Einsatz Lichtsignalanlage, Halbseitige Sperrung Fahrbahn",
      ],
    ],
    [
      "de-nw-dortmund-events",
      "art_der_baumassnahme",
      ["Hofgerichtsweg - Sondierung // Vollsperrung", "Gasse - Kanal // VSP"],
      [
        "Gasse - Kanal // halbs. Sp.",
        "Gasse - Kanal // VSP Gehweg",
        "Gasse - Kanal // Vollsperrung Fußweg",
        "Gasse - Kanal // Vollsperrung, halbseitig",
        "Vollsperrung der Gasse - Kanal",
      ],
    ],
    [
      "de-nw-herne-events",
      "einschr",
      ["Vollsperrung", "Vollsperrung Fahrbahn", "Vollsperrung Fahrbahn/Gehweg"],
      ["Teil/Vollsperrung Fahrbahn, Einbahnreglung", "Teilsperrung mit LSA"],
    ],
    [
      "de-rp-lbm-events",
      "art_der_arbeiten",
      ["Vollsperrung"],
      ["Sperrung einer Fahrtrichtung", "Sperrung für LKW", "Halbseitige Sperrungen"],
    ],
    ["de-sh-kiel-events", "Legende", ["Voll_Aktuell", "Voll_Zukunft"], ["Einschr_Aktuell"]],
    [
      "de-sh-norderstedt-events",
      "Stbl_Ausd",
      ["Vollsperrung"],
      ["halbseitige Sperrung", "starke Einschränkung"],
    ],
    ["de-sn-chemnitz-events", "SPUR", ["Vollsperrung"], ["Verkehrsraumeinschränkung"]],
    [
      "de-sn-dresden-events",
      "typ",
      ["Vollsperrung"],
      ["FB-teilweise mit erheblichen Einschränkungen"],
    ],
    [
      "de-sn-leipzig-events",
      "sperrart",
      ["Vollsperrung"],
      ["halbseitige Sperrung", "Einschränkungen"],
    ],
    [
      "de-sn-list-events",
      "Sperrung_Art_Klartext",
      ["Vollsperrung"],
      ["Sperrung einer Richtungsfahrbahn", "Sperrung für LKW"],
    ],
    [
      "de-be-berlin-events",
      "severity",
      ["Vollsperrung"],
      ["Fahrtrichtungssperrung", "keine Sperrung"],
    ],
    ["de-he-kassel-events", "art", ["22"], ["12", "13", "31"]],
    ["nz-nzta-events", "impact", ["Road Closed"], ["Caution", "Delays"]],
    [
      "be-brussels-events",
      "consequences_fr",
      ["Les deux directions fermées"],
      ["Une ou plusieurs bandes fermées", "Bandes rétrécies"],
    ],
    [
      "ca-qc-mtq-events",
      "entrave",
      ["Autoroute fermée \n\n"],
      [
        "Fermeture de 2 voies sur 4, en tout temps",
        "Tunnel fermé en direction NORD, circulation à contresens dans le tunnel SUD, en tout temps\n",
      ],
    ],
  ])("closes the road in %s where its %s says so in full", (feedId, field, closed, open) => {
    const own = { quelle: "Verkehrsbehörden in Rheinland-Pfalz" };
    for (const value of closed) {
      const draft = situation(feedId, { ...own, [field]: value });
      expect(closure(draft), value).toMatchObject({
        scope: "road",
        applicability: { kind: "all" },
        normalization: "complete",
      });
    }
    for (const value of open)
      expect(closure(situation(feedId, { ...own, [field]: value })), value).toBeUndefined();
    // Leipzig's filter drops a record that states no restriction at all.
    if (feedId !== "de-sn-leipzig-events")
      expect(closure(situation(feedId, own)), "nothing stated").toBeUndefined();
  });

  it("closes an Icelandic segment nobody can pass, whatever for", () => {
    const at = { STARTX: -19.5, STARTY: 63.8, ENDX: -20, ENDY: 63.8 };
    for (const ROADCONDITION of ["Closed", "Impassable", "Impassable because of snow or weather"])
      expect(
        closure(situation("is-vegagerdin-lines-conditions", { ...at, ROADCONDITION })),
      ).toBeDefined();
    const icy = situation("is-vegagerdin-lines-conditions", {
      ...at,
      ROADCONDITION: "Spots of ice",
    });
    expect(closure(icy)).toBeUndefined();
  });

  it("closes no road for a footway Chemnitz closes in full", () => {
    const closes = (SPERRUNG: string) =>
      closure(situation("de-sn-chemnitz-events", { SPUR: "Vollsperrung", SPERRUNG })) !== undefined;
    expect(closes("Fahrbahn; Gehbahn")).toBe(true);
    expect(closes("Gehbahn (vollst.)")).toBe(false);
    expect(closes("Parkplatz und Verbindungsweg")).toBe(false);
  });
});

describe("Berlin's closures", () => {
  const drafts = read(
    "de-be-berlin-events",
    readFileSync(join(import.meta.dirname, "fixtures/berlin-de/baustellen.geojson")),
  );
  const byId = (id: string) =>
    drafts.find((d) => d["id"] === `oc:situation:de-be-berlin-events:${id}`) as SituationDraft;

  it("close the road only where the whole of it is closed", () => {
    expect(closure(byId("17/2025"))).toMatchObject({ scope: "road", direction: { value: "both" } });
    // One way of Goltzstraße and of the A117: the other stays open.
    for (const id of ["30/2025", "44/2025"]) {
      expect(byId(id)).toMatchObject({ kind: "closure", severity: { label: "moderate" } });
      expect(effects(byId(id)), id).toMatchObject([
        { kind: "lane_restriction", vehicleImpact: "some_lanes_closed" },
      ]);
    }
    expect(effects(byId("105/2025"))).toEqual([]);
  });
});

it("keeps a closure the city lists past its planned end, and ends it there until then", () => {
  const works = {
    type: "Feature",
    geometry: { type: "Point", coordinates: [12.37, 51.34] },
    properties: {
      objectid: 7,
      sperrart: "Vollsperrung",
      beginn: "2026-08-03T07:00:00",
      ende: "2026-08-07T17:00:00",
    },
  };
  const body = JSON.stringify({ type: "FeatureCollection", features: [works] });
  const inEffect = (fetchedAt: string, at: string) => {
    const [draft] = read("de-sn-leipzig-events", body, fetchedAt);
    expect(closure(draft as SituationDraft)).toBeDefined();
    return isValidityInEffectAt(draft?.["validity"] as Validity, new Date(at));
  };
  const before = "2026-08-07T14:00:00Z";
  expect(inEffect(before, "2026-08-07T14:30:00Z")).toBe(true);
  expect(inEffect(before, "2026-08-08T10:00:00Z")).toBe(false);
  expect(inEffect("2026-08-10T10:00:00Z", "2026-08-10T10:00:00Z")).toBe(true);
});

// Captured on 2 January 2027 from the layer itself, which writes its dates as epochs.
describe("New Zealand's Highway Information layer", () => {
  const capture = (name: string) =>
    readFileSync(join(import.meta.dirname, "fixtures/nzta-nz", name), "utf8");
  const drafts = read(
    "nz-nzta-events",
    capture("highway-information.geojson"),
    "2027-01-02T02:02:00Z",
  );
  const byId = (id: number) =>
    drafts.find((d) => d["id"] === `oc:situation:nz-nzta-events:${id}`) as SituationDraft;

  it("closes the ramps NZTA closed for Auckland's bridge works, and not the bridge", () => {
    // 06:00 on 26 December in New Zealand.
    const validity = { start: "2026-12-25T17:00:00.000Z" };
    expect(byId(571372)).toMatchObject({
      kind: "roadworks",
      subtype: "maintenance",
      headline: [{ text: "SH 1 Curran Street On-ramp Northbound" }],
      validity,
      location: {
        geometry: { type: "Point", coordinates: [174.739645038992, -36.8384857518093] },
        roads: [{ name: [{ text: "SH 1" }] }],
        direction: { compass: "N" },
      },
    });
    for (const id of [571372, 571371])
      expect(effects(byId(id)), String(id)).toMatchObject([{ kind: "closure", scope: "ramp" }]);
    expect(byId(571373)).toMatchObject({ validity, severity: { label: "minor" } });
    expect(effects(byId(571373))).toEqual([]);
  });

  it("lists works to come and events without an end, and leaves out one that is over", () => {
    expect(byId(570951)).toMatchObject({
      kind: "roadworks",
      validity: { start: "2027-01-05T18:00:00.000Z" },
    });
    expect(byId(558239)).toMatchObject({ kind: "incident", subtype: "landslide" });
    expect(byId(571994)["validity"]).toEqual({
      status: "active",
      start: "2027-01-01T23:10:00.000Z",
    });
    // Fog of which NZTA says "The road is now clear", with the status "Resolved".
    expect(byId(571878)).toBeUndefined();
    expect(drafts).toHaveLength(7);
  });

  // Layer 1 of the same service, captured half an hour later.
  it("closes the stretch of road NZTA closed, and no street of which it closed a slip lane", () => {
    const stretches = read(
      "nz-nzta-events",
      capture("highway-information-areas.geojson"),
      "2027-01-02T02:30:00Z",
    );
    const stretch = (id: number) =>
      stretches.find((d) => d["id"] === `oc:situation:nz-nzta-events:${id}`) as SituationDraft;
    // "SH26 is closed between East Ridge Grove and Te Ara Hou Village."
    expect(stretch(541001)).toMatchObject({
      kind: "roadworks",
      validity: { status: "active", start: "2026-02-20T00:49:00.000Z" },
      location: {
        geometry: { type: "MultiLineString" },
        roads: [{ name: [{ text: "SH 26" }] }],
      },
    });
    expect(stretch(541001)["location"]).not.toHaveProperty("direction");
    expect(effects(stretch(541001))).toMatchObject([{ kind: "closure", scope: "road" }]);
    expect(stretch(567415)).toMatchObject({
      kind: "public_event",
      headline: [{ text: "SH N/A Buckle Street, Wellington" }],
      severity: { label: "major" },
      location: { geometry: { type: "LineString" } },
    });
    expect(effects(stretch(567415))).toEqual([]);
    // Lanes closed at night, and an off-ramp to be closed later, each with the impact "Caution".
    expect(stretch(566387)).toMatchObject({ location: { direction: { compass: "N" } } });
    expect(stretch(571768)).toMatchObject({
      location: { roads: [{ carriageway: "exit" }], direction: { compass: "S" } },
    });
    for (const id of [566387, 571136, 571768]) expect(effects(stretch(id))).toEqual([]);
    expect(stretch(571917), "resolved").toBeUndefined();
    expect(stretches).toHaveLength(5);
  });

  it("closes a road whose text speaks of a slip lane beside it", () => {
    const closed = (eventComments: string | null) =>
      closure(situation("nz-nzta-events", { eventId: 1, impact: "Road Closed", eventComments }));
    expect(closed("SH 1 is closed. Use the slip lane to leave the highway.")).toBeDefined();
    expect(closed(null)).toBeDefined();
    expect(closed("The slip lane is closed until Monday.")).toBeUndefined();
  });

  it("says the same of an event whether its dates are epochs or texts", () => {
    const texts = capture("road-events.geojson");
    const layer = JSON.parse(texts) as { features: { properties: Record<string, unknown> }[] };
    let dates = 0;
    for (const { properties } of layer.features)
      for (const field of ["startDate", "endDate", "eventCreated", "eventModified"])
        if (typeof properties[field] === "string") {
          properties[field] = Date.parse(properties[field]);
          dates++;
        }
    expect(dates).toBeGreaterThan(20);
    expect(read("nz-nzta-events", JSON.stringify(layer))).toEqual(read("nz-nzta-events", texts));
  });
});

// The same layer in June 2026, as the download that has since closed gave it.
describe("New Zealand's road events", () => {
  const drafts = read(
    "nz-nzta-events",
    readFileSync(join(import.meta.dirname, "fixtures/nzta-nz/road-events.geojson")),
  );
  const byId = (id: number) =>
    drafts.find((d) => d["id"] === `oc:situation:nz-nzta-events:${id}`) as SituationDraft;

  it("closes the off-ramp NZTA closes, and not the highway it leaves", () => {
    const event = byId(540941);
    expect(event).toMatchObject({
      kind: "roadworks",
      headline: [{ text: "SH 2 Kennedy Road Northbound Off-Ramp" }],
      validity: { start: "2026-02-23T17:00:00.000Z" },
      location: {
        roads: [{ name: [{ text: "SH 2" }], carriageway: "exit" }],
        direction: { basis: "compass", compass: "N" },
      },
    });
    expect(effects(event)).toMatchObject([{ kind: "closure", scope: "ramp" }]);
  });

  it("names the place, kind and dates of the others", () => {
    expect(byId(526478)).toMatchObject({
      kind: "roadworks",
      location: { roads: [{ name: [{ text: "SH 80" }] }] },
      validity: { start: "2025-10-07T17:00:00.000Z" },
    });
    expect(byId(541696)).toMatchObject({ kind: "roadworks", subtype: "maintenance" });
    const slip = byId(542780);
    expect(slip).toMatchObject({ kind: "incident", subtype: "landslide" });
    expect(slip["validity"]).toEqual({ status: "active", start: "2026-03-10T19:41:00.000Z" });
    for (const id of [526478, 541696, 542780]) expect(effects(byId(id))).toEqual([]);
  });

  it("keeps in force all that NZTA listed as active, whatever date it gave for the end", () => {
    // The day of the capture, 26 days after the `endDate` of event 543025.
    const captured = new Date("2026-06-25T17:00:00Z");
    const over = drafts.filter((d) => !isValidityInEffectAt(d["validity"] as Validity, captured));
    expect(drafts).toHaveLength(6);
    expect(over.map((d) => d["id"])).toEqual([]);
  });
});
