import { afterEach, expect, test, vi } from "vitest";
import { parseMeteoAlarm } from "../formats/meteoalarm.js";
import * as aliases from "../formats/meteoalarm-aliases.js";
import * as geometry from "../geometry.js";
import { fixture, meteoalarmFeed, parseContext } from "./helpers/hazards-feed.js";

afterEach(() => vi.restoreAllMocks());

// Keep the first use of the bundled tables independent of other MeteoAlarm tests.
test("MeteoAlarm resolves only the shapes its warnings need", () => {
  const feed = meteoalarmFeed();
  const file = fixture("meteoalarm-geocodes.json");
  const decode = vi.spyOn(file, "toString");
  const index = vi.spyOn(aliases, "aliasIndex");
  const simplify = vi.spyOn(geometry, "derivedShape");
  const poll = (body: Buffer, at: string) =>
    parseMeteoAlarm(feed, { alerts: [body], geocodes: [file] }, parseContext(at, 120));

  const quiet = poll(Buffer.from('{"warnings":[]}'), "2026-10-08T15:00:00Z");
  expect(quiet.records).toMatchObject({ inputCount: 0, accepted: 0 });
  const swiss = poll(fixture("meteoalarm-switzerland.json"), "2026-10-08T15:00:00Z");
  expect(swiss.situations[0]?.location).toMatchObject({ geometryOrigin: "source" });
  expect.soft(decode).not.toHaveBeenCalled();
  expect.soft(simplify).not.toHaveBeenCalled();

  const austria = poll(fixture("meteoalarm-austria.json"), "2026-10-05T06:50:00Z");
  expect(austria.situations).toHaveLength(2);
  expect.soft(decode).toHaveBeenCalledTimes(1);
  expect.soft(index).not.toHaveBeenCalled();
  expect.soft(simplify).toHaveBeenCalledTimes(2);

  // Both Croatian EMMA ids are missing. Only the two fallback counties need outlines.
  simplify.mockClear();
  const croatia = fixture("meteoalarm-croatia.json");
  const first = poll(croatia, "2026-10-13T08:00:00Z");
  expect(first.situations).toHaveLength(2);
  expect(poll(croatia, "2026-10-13T08:00:00Z")).toEqual(first);
  expect(index).toHaveBeenCalledTimes(1);
  expect(simplify.mock.calls.filter(([shape]) => shape !== undefined)).toHaveLength(2);
});
