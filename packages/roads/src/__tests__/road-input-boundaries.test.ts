import { describe, expect, it } from "vitest";
import { parseAutobahn } from "../autobahn.js";
import { durationBetween } from "../schedule.js";
import { localAccessExceptionOf } from "../situation/local-access.js";
import { resolveAlertC, tmcTables } from "../tmc/index.js";
import { parseEvents } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";

describe("German closure windows", () => {
  const warning = (description: string, startTimestamp?: string) =>
    parseAutobahn(
      {
        warning: [
          { identifier: "1", coordinate: { lat: 52, long: 7 }, description, startTimestamp },
        ],
      },
      { id: "de-test-events", country: "DE", attribution: "test", license: "CC0-1.0" },
    )[0]!;

  it.each([
    ["29.03.26", "01:30", "2026-03-29T00:30:00.000Z"],
    ["25.10.26", "01:30", "2026-10-24T23:30:00.000Z"],
    ["31.07.26", "24:00", "2026-07-31T22:00:00.000Z"],
    ["31.02.26", "05:00", null],
    ["31.02.26", "24:00", null],
    ["31.07.26", "24:01", null],
    ["31.07.26", "10:75", null],
  ])("interprets %s %s in Berlin", (date, time, expected) => {
    expect(warning(`Beginn: ${date} um ${time} Uhr`).validFrom).toBe(expected);
    expect(warning("", `${date} ${time}`).validFrom).toBe(expected);
  });

  it("reads dotted day before month and honors explicit ISO offsets", () => {
    expect(warning("", "05.04.26 05:00").validFrom).toBe("2026-04-05T03:00:00.000Z");
    expect(warning("", "2026-04-05T05:00:00+01:00").validFrom).toBe("2026-04-05T04:00:00.000Z");
  });

  it.each(["99:99", "10:60", "25:00", "24:01"])("does not derive a duration from %s", (invalid) => {
    expect(durationBetween(invalid, "08:00")).toBeUndefined();
    expect(durationBetween("08:00", invalid)).toBeUndefined();
  });

  it("keeps end-of-day, seconds and overnight syntax", () => {
    expect(durationBetween("20:00", "24:00")).toBe("PT4H");
    expect(durationBetween("24:00", "00:00")).toBe("PT24H");
    expect(durationBetween("20:00:00+01:00", "5:00:00Z")).toBe("PT9H");
  });
});

describe("German local access", () => {
  it.each([
    "nur Anliegerstraße gesperrt",
    "außer Anwohnerweg",
    "frei für Anliegerverkehrsstraße",
    "nur Anwohnerinnen bis zur Baustelle",
  ])("does not exempt %s", (phrase) => {
    expect(localAccessExceptionOf([phrase])).toBeUndefined();
  });
  it("keeps feminine forms before punctuation", () => {
    expect(localAccessExceptionOf(["nur Anwohnerinnen."])).toEqual({
      usage: "residents",
      phrase: "nur Anwohnerinnen",
    });
  });
});

describe("Alert-C edition checks", () => {
  const resolve = (version: string, road: string, primary = 7555) =>
    resolveAlertC({ country: "D", table: "1", version, primary, road }, tmcTables());
  it.each(["22.0.1", "22.0001", "22.0A"])(
    "requires road verification for edition %s",
    (version) => {
      expect(resolve(version, "B7")).toEqual({ ok: false, reason: "version-mismatch" });
      expect(resolve(version, "BAB A7")).toMatchObject({ ok: true, viaRoadMatch: true });
    },
  );
  it.each([10405, 4084])("does not match the final digit of road at code %d", (primary) => {
    expect(resolve("21", "7", primary)).toEqual({ ok: false, reason: "version-mismatch" });
  });
  it("still accepts trailing decimal zeroes", () => {
    expect(resolve("22.00", "B7")).toMatchObject({ ok: true });
  });
});

it.each(["autobahn", "open511"])("refuses a null %s poll explicitly", (format) => {
  expect(() => parseEvents(roadFeed({ format }), [Buffer.from("null")])).toThrow(
    "null JSON document",
  );
});
