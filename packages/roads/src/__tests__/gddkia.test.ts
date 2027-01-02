import { readFileSync } from "node:fs";
import { join } from "node:path";
import { drainSkipped } from "@openconditions/ingest-framework";
import type { Effect } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { parseGddkia } from "../gddkia.js";
import { type SituationDraft, situationDrafts } from "../situation/assemble.js";
import { locationOf } from "../situation/location.js";
import type { SourceDescriptor } from "../types.js";

const SRC: SourceDescriptor = {
  id: "pl-gddkia-events",
  attribution: "GDDKiA",
  country: "PL",
  license: "CC0-1.0",
};

describe("parseGddkia", () => {
  it("parses the utrdane.xml fixture into WGS84 point RoadEvents", () => {
    const events = parseGddkia(
      readFileSync(join(import.meta.dirname, "fixtures/gddkia-pl/utrdane.xml")),
      SRC,
    );
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.geometry?.type === "Point")).toBe(true);
    expect(events.every((e) => e.sourceFormat === "gddkia")).toBe(true);
    // Poland WGS84 bounds.
    const g = events[0]!.geometry;
    if (g?.type !== "Point") throw new Error("expected Point");
    expect(g.coordinates[0]!).toBeGreaterThan(14);
    expect(g.coordinates[0]!).toBeLessThan(24);
    expect(g.coordinates[1]!).toBeGreaterThan(49);
    expect(g.coordinates[1]!).toBeLessThan(55);
  });

  it("derives type from typ + the boolean flags", () => {
    const xml = (utr: string) => `<?xml version="1.0"?><utrudnienia>${utr}</utrudnienia>`;
    const closed = parseGddkia(
      xml(
        "<utr><typ>U</typ><nr_drogi>A2</nr_drogi><geo_lat>52.2</geo_lat><geo_long>21.0</geo_long><droga_zamknieta>true</droga_zamknieta><awaria_mostu>false</awaria_mostu></utr>",
      ),
      SRC,
    );
    expect(closed[0]!.type).toBe("road_closure");

    const accident = parseGddkia(
      xml(
        "<utr><typ>W</typ><nr_drogi>S8</nr_drogi><geo_lat>52.1</geo_lat><geo_long>21.1</geo_long><droga_zamknieta>false</droga_zamknieta><awaria_mostu>false</awaria_mostu></utr>",
      ),
      SRC,
    );
    expect(accident[0]!.type).toBe("accident");

    const works = parseGddkia(
      xml(
        "<utr><typ>U</typ><nr_drogi>A1</nr_drogi><geo_lat>53.0</geo_lat><geo_long>18.5</geo_long><droga_zamknieta>false</droga_zamknieta><awaria_mostu>false</awaria_mostu></utr>",
      ),
      SRC,
    );
    expect(works[0]!.type).toBe("roadworks");
  });

  it("skips records without coordinates, and refuses a body without its list", () => {
    expect(parseGddkia("<utrudnienia><utr><typ>U</typ></utr></utrudnienia>", SRC)).toEqual([]);
    for (const empty of ["<utrudnienia/>", '<utrudnienia gen="2026-06-22T12:00:00"></utrudnienia>'])
      expect(parseGddkia(empty, SRC), empty).toEqual([]);
    expect(() => parseGddkia("", SRC)).toThrow("Invalid XML");
    expect(() => parseGddkia("<utrudnienia><utr><typ>U</typ>", SRC)).toThrow("Invalid XML");
    expect(() => parseGddkia("<error>down</error>", SRC)).toThrow("no list of obstructions");
  });
});

describe("GDDKiA native kilometre references", () => {
  const sample = (km: string, dl: string, road = "S7x") =>
    `<utrudnienia><utr><nr_drogi>${road}</nr_drogi><km>${km}</km><dl>${dl}</dl><geo_lat>52.2</geo_lat><geo_long>21</geo_long></utr></utrudnienia>`;

  it("preserves suffix sections, zero chainage and reported length without guessing an endpoint", () => {
    const event = parseGddkia(sample("0", "2,750"), SRC)[0]!;
    const location = locationOf(event, SRC);
    expect(location["linear"]).toEqual({
      system: "kilometre_post",
      ref: "S7x",
      from: 0,
      reportedLengthM: 2750,
      authority: "GDDKiA",
    });
    expect(location["geometry"]).toEqual({ type: "Point", coordinates: [21, 52.2] });
    expect(location["linear"]).not.toHaveProperty("to");
    expect(event.id).toBe(parseGddkia(sample("0", "40"), SRC)[0]!.id);
  });

  it.each(["", "-1", "NaN", "Infinity", "1.2junk"])(
    "does not invent a starting kilometre from %j",
    (km) => {
      expect(locationOf(parseGddkia(sample(km, "2"), SRC)[0]!, SRC)["linear"]).toBeUndefined();
    },
  );

  it("keeps a valid start when length is absent or invalid, including explicit zero length", () => {
    for (const dl of ["", "-1", "1km"]) {
      expect(locationOf(parseGddkia(sample("123.5", dl), SRC)[0]!, SRC)["linear"]).toEqual({
        system: "kilometre_post",
        ref: "S7x",
        from: 123.5,
        authority: "GDDKiA",
      });
    }
    expect(locationOf(parseGddkia(sample("123.5", "0"), SRC)[0]!, SRC)["linear"]).toMatchObject({
      reportedLengthM: 0,
    });
    expect(locationOf(parseGddkia(sample("1", "2", ""), SRC)[0]!, SRC)["linear"]).toBeUndefined();
  });
});

describe("what GDDKiA's fields do to the road", () => {
  const at = "2026-08-10T10:00:00Z";
  const record = (fields: Record<string, string>) => {
    const own = {
      typ: "U",
      nr_drogi: "A2",
      km: "411.000",
      geo_lat: "52.2",
      geo_long: "21.0",
      nazwa_odcinka: "w. Konotopa - w. Opacz",
      data_powstania: "2026-08-01T05:00:00+0200",
      ...fields,
    };
    const elements = Object.entries(own).map(([name, value]) => `<${name}>${value}</${name}>`);
    return `<utr>${elements.join("")}</utr>`;
  };
  const drafts = (...records: string[]) =>
    situationDrafts(parseGddkia(`<utrudnienia>${records.join("")}</utrudnienia>`, SRC), {
      source: SRC,
      fetchedAt: at,
    });
  const effects = (draft: SituationDraft | undefined) =>
    draft?.["effects"] as (Effect & Record<string, unknown>)[];

  it.each([
    ["U", "roadworks"],
    ["W", "incident"],
    ["I", "closure"],
  ])("closes the road where it is flagged closed, whatever the type %s says", (typ, kind) => {
    const [closed] = drafts(record({ typ, droga_zamknieta: "true" }));
    expect(closed).toMatchObject({ kind, severity: { label: "major" } });
    expect(effects(closed)).toMatchObject([
      { kind: "closure", scope: "road", applicability: { kind: "all" } },
    ]);
    const [open] = drafts(record({ typ, droga_zamknieta: "false" }));
    expect(effects(open)).toEqual([]);
  });

  it("states a limit of width in metres and one of speed in km/h", () => {
    const [draft] = drafts(record({ ogr_szerokosc: "3.0", ogr_predkosc: "80" }));
    expect(effects(draft)).toMatchObject([
      { kind: "speed_limit", limit: { value: 80, unit: "km/h" } },
      { kind: "dimension_limit", dimension: "width", value: { value: 3, unit: "m" } },
    ]);
  });

  it("carries a limit whose unit GDDKiA does not document as one nobody can apply", () => {
    const fields = { ogr_nosnosc: "15", ogr_nacisk: "8", ogr_skrajnia_pionowa: "4,2" };
    const [draft] = drafts(record({ ...fields, ogr_skrajnia_pozioma: "" }));
    expect(effects(draft).map(({ kind, source }) => [kind, source?.tokens])).toEqual([
      ["unsupported", { type: "weight", value: 15 }],
      ["unsupported", { type: "axle_load", value: 8 }],
      ["unsupported", { type: "height", value: 4.2 }],
    ]);
  });

  it("tells two reports at one place apart by their section and start", () => {
    const works = record({});
    const closure = record({ droga_zamknieta: "true", data_powstania: "2026-08-20T22:00:00+0200" });
    const other = record({ nazwa_odcinka: "w. Opacz - w. Konotopa" });
    const ids = (...records: string[]) => drafts(...records).map((d) => d["id"]);
    expect(new Set(ids(works, closure, other)).size).toBe(3);
    // What changes while the report stands leaves its id alone, as does the order.
    const later = record({ data_likwidacji: "2026-09-01T18:00:00+0200", objazd: "nowy opis" });
    expect(ids(closure, later)).toEqual(ids(closure, works));
    expect(ids(other, works).sort()).toEqual(ids(works, other).sort());
  });

  it("counts a report it cannot tell from another", () => {
    drainSkipped(SRC.id);
    expect(drafts(record({}), record({}))).toHaveLength(1);
    expect(drainSkipped(SRC.id)).toEqual({});
    expect(drafts(record({}), record({ typ: "W" }))).toHaveLength(1);
    expect(drainSkipped(SRC.id)).toEqual({ malformed: 1 });
  });

  it("keeps the report that closes the road of two it cannot tell apart, in either order", () => {
    const lane = record({ objazd: "zajęty pas lewy" });
    const closure = record({ objazd: "jezdnia zamknięta", droga_zamknieta: "true" });
    const elsewhere = record({ km: "11,0" });
    drainSkipped(SRC.id);
    for (const rows of [
      [lane, closure],
      [closure, lane],
    ]) {
      const closed = drafts(...rows, elsewhere).map(({ effects }) =>
        (effects as { kind: string }[]).some(({ kind }) => kind === "closure"),
      );
      expect(closed).toEqual([true, false]);
      expect(drainSkipped(SRC.id)).toEqual({ malformed: 1 });
    }
  });
});
