import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDatexSituations, parseDatexSnapshot } from "../datex.js";
import { locationOf } from "../situation/location.js";
import type { SourceDescriptor } from "../types.js";

const source: SourceDescriptor = {
  id: "nl-ndw-events",
  country: "NL",
  attribution: "NDW",
  license: "CC0-1.0",
};
const alert = (primary = "22370", extras = "", type = "AlertCMethod2Point", table = "6.13") =>
  `<alertCPoint xsi:type="${type}"><alertCLocationCountryCode>8</alertCLocationCountryCode><alertCLocationTableNumber>${table}</alertCLocationTableNumber><alertCLocationTableVersion>A</alertCLocationTableVersion><alertCMethod2PrimaryPointLocation><alertCLocation><specificLocation>${primary}</specificLocation></alertCLocation></alertCMethod2PrimaryPointLocation>${extras}</alertCPoint>`;
const document = (location: string) =>
  `<d2LogicalModel xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><payloadPublication xsi:type="SituationPublication"><situation id="s"><situationRecord xsi:type="Accident" id="r"><validity><validityStatus>active</validityStatus></validity><groupOfLocations xsi:type="Point">${location}</groupOfLocations></situationRecord></situation></payloadPublication></d2LogicalModel>`;

describe("DATEX VILD fallback", () => {
  it("keeps native identity, complete edition and coarse precision in canonical locations", () => {
    const event = parseDatexSituations(document(alert()), source)[0]!;
    expect(event).toBeDefined();
    expect(locationOf(event, source)).toMatchObject({
      geometry: { type: "Point", coordinates: [5.717227, 50.8408564] },
      geometryOrigin: "tmc_table",
      fuzziness: "low_res",
      tmc: { country: "8", table: 6, version: "6.13.A", code: 22370 },
      locationTable: { ref: "VILD", version: "6.13.A", license: "CC0-1.0" },
    });
  });
  it("keeps a 6.14.A reference apart from the same code in 6.13.A", () => {
    const at = (table: string) =>
      locationOf(
        parseDatexSituations(document(alert("1507", "", undefined, table)), source)[0]!,
        source,
      );
    expect(at("6.14")).toMatchObject({
      geometry: { type: "Point", coordinates: [4.8294632, 52.3774634] },
      geometryOrigin: "tmc_table",
      fuzziness: "low_res",
      tmc: { country: "8", table: 6, version: "6.14.A", code: 1507 },
      locationTable: { ref: "VILD", version: "6.14.A", license: "CC0-1.0" },
    });
    expect(at("6.13")).toMatchObject({
      geometry: { type: "Point", coordinates: [4.8382002, 52.3878913] },
      tmc: { version: "6.13.A", code: 1507 },
      locationTable: { version: "6.13.A" },
    });
  });
  it.each([
    ["no version", (xml: string) => xml.replace(/<alertCLocationTableVersion>.*Version>/, "")],
    ["no table number", (xml: string) => xml.replace(/<alertCLocationTableNumber>.*Number>/, "")],
    ["an unknown table", (xml: string) => xml.replace(">6.14<", ">6.15<")],
    ["an unknown version", (xml: string) => xml.replace(">A<", ">B<")],
  ])("places no report whose reference has %s", (_, change) => {
    const xml = document(alert("22370", "", undefined, "6.14"));
    expect(parseDatexSituations(xml, source)).toHaveLength(1);
    expect(change(xml)).not.toBe(xml);
    expect(parseDatexSituations(change(xml), source)).toEqual([]);
  });
  it.each(["22370junk", "22370.9", "-1", ""])("rejects a malformed primary code %j", (primary) => {
    expect(parseDatexSituations(document(alert(primary)), source)).toEqual([]);
  });
  it.each([
    "<offsetDistance/>",
    "<offsetDistance>1</offsetDistance>",
    "<alertCMethod2SecondaryPointLocation/>",
  ])("refuses offset/secondary presence even when unreadable: %s", (extra) => {
    expect(parseDatexSituations(document(alert("22370", extra)), source)).toEqual([]);
  });
  it("preserves supplied coordinates instead of replacing them with the coded junction", () => {
    const event = parseDatexSituations(
      document(
        `${alert()}<pointByCoordinates><pointCoordinates><latitude>52.37</latitude><longitude>4.9</longitude></pointCoordinates></pointByCoordinates>`,
      ),
      source,
    )[0]!;
    expect(event.geometry).toEqual({ type: "Point", coordinates: [4.9, 52.37] });
    expect(event.locationTable).toBeUndefined();
    expect(locationOf(event, source)["fuzziness"]).toBe("exact");
  });
  it("places each record of a publication that mixes editions by its own edition", () => {
    const snapshot = parseDatexSnapshot(
      readFileSync(new URL("./fixtures/vild/ndw-mixed-editions.xml", import.meta.url)),
      source,
    );
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.records.every((r) => r.disposition === "accepted")).toBe(true);
    const placed = snapshot.records.map(({ event }) => {
      const location = locationOf(event!, source);
      const { version, code } = location["tmc"] as { version: string; code: number };
      return [version, code, event!.locationTable?.version, location["fuzziness"], event!.geometry];
    });
    const point = (...coordinates: number[]) => ({ type: "Point", coordinates });
    const a9 = ["6.13.A", 10573, "6.13.A", "low_res", point(4.8563535, 52.3014799)];
    expect(placed).toEqual([
      ["6.14.A", 21807, "6.14.A", "low_res", point(4.0407425, 51.9274205)],
      a9,
      // The publisher's own coordinates win over the coded point.
      ["6.13.A", 10573, undefined, "exact", point(4.855716, 52.300262)],
      a9,
      a9,
    ]);
  });
  it("accepts all nine formerly unlocated source records in the captured publication", () => {
    const snapshot = parseDatexSnapshot(
      readFileSync(new URL("./fixtures/vild/ndw-method2-points.xml", import.meta.url)),
      source,
    );
    expect(snapshot.errors).toEqual([]);
    expect(snapshot.records).toHaveLength(9);
    expect(snapshot.records.every((r) => r.disposition === "accepted")).toBe(true);
    expect(
      snapshot.records.every(
        (r) => r.event?.locationTable?.ref === "VILD" && r.event.fuzziness === "low_res",
      ),
    ).toBe(true);
  });
});
