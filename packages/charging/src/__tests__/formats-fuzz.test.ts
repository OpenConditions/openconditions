import { fuzzTimeout } from "@openconditions/conformance";
import { describe, expect, test } from "vitest";
import { fixture } from "./helpers/charging-feed.js";
import {
  distinct,
  fuzzJson,
  json,
  type Parsed,
  parseFeed,
  parseProblems,
  providerIds,
} from "./helpers/fuzz.js";

/**
 * Random documents of the charging formats that publish no machine-readable
 * schema: each captured answer with its records changed, dropped and
 * repeated, and its values made awkward or of the wrong type. Every record
 * seals; where a format makes one site of each source record, every record
 * is a site or counted as skipped.
 */

type Rec = Record<string, unknown>;
type Path = readonly (string | number)[];

const read = (name: string) => JSON.parse(fixture(name).toString("utf8")) as Rec;
/** Below each record of a document's list: the envelope stays readable. */
const inRecords = (list: string) => (path: Path) => path[0] === list && path.length > 2;
const records = (doc: Rec, list: string) =>
  Array.isArray(doc[list]) ? (doc[list] as unknown[]) : [];

// Keep the full mutation space, including malformed inputs that produce no sites.
// A second pass leaves the first eligible record intact while mutating its neighbours.
async function fuzzSites(
  doc: Rec,
  { list, runs, sites, firstId }: { list: string; runs: number; sites: number; firstId: string },
  parse: (doc: unknown) => Parsed,
) {
  const baseline = parse(doc);
  expect(parseProblems(baseline)).toEqual([]);
  expect(baseline.out.features).toHaveLength(sites);
  const within = inRecords(list);
  await fuzzJson(doc, { within, runs }, (mutated) => parseProblems(parse(mutated)));
  await fuzzJson(doc, { within: (path) => within(path) && path[1] !== 0, runs: 25 }, (mutated) => {
    const parsed = parse(mutated);
    const problems = parseProblems(parsed);
    if (!parsed.out.features.some((f) => f["id"] === firstId))
      problems.push(`lost unchanged site ${firstId}`);
    return problems;
  });
}

describe("charging formats without a schema", () => {
  test(
    "NOBIL's charger stations",
    async () => {
      await fuzzJson(
        read("nobil.json"),
        { within: inRecords("chargerstations"), runs: 150 },
        (doc) =>
          parseProblems(parseFeed("no-nobil-charging", { main: [json(doc)] }), {
            expected: distinct(records(doc as Rec, "chargerstations"), (s) => {
              const csmd = s["csmd"];
              return typeof csmd === "object" && csmd !== null ? (csmd as Rec)["id"] : undefined;
            }),
            produced: providerIds,
          }),
      );
    },
    fuzzTimeout(5_000),
  );

  test(
    "AFDC's fuel stations",
    async () => {
      await fuzzJson(read("afdc.json"), { within: inRecords("fuel_stations"), runs: 150 }, (doc) =>
        parseProblems(parseFeed("us-afdc-charging", { main: [json(doc)] }), {
          expected: distinct(records(doc as Rec, "fuel_stations"), (s) =>
            typeof s["id"] === "number" || typeof s["id"] === "string"
              ? String(s["id"]).trim() || undefined
              : undefined,
          ),
          produced: providerIds,
        }),
      );
    },
    fuzzTimeout(5_000),
  );

  // An element that is no charging station, or one for bicycles alone, is
  // not a site of this domain, so Overpass answers are not counted here.
  test(
    "OpenStreetMap's charging stations from Overpass",
    async () => {
      await fuzzSites(
        read("overpass-charging.json"),
        {
          list: "elements",
          runs: 150,
          sites: 12,
          firstId: "oc:feature:osm-charging:node/3194635651",
        },
        (doc) => parseFeed("osm-charging", { main: [json(doc)] }),
      );
    },
    fuzzTimeout(5_000),
  );

  test(
    "LTA's charging points",
    async () => {
      await fuzzSites(
        read("lta-batch.json"),
        {
          list: "value",
          runs: 100,
          sites: 2,
          firstId: "oc:feature:sg-lta-charging:123456123456,EVCO A",
        },
        (doc) => parseFeed("sg-lta-charging", { main: [json(doc)] }),
      );
      await fuzzSites(
        read("lta-batch-live.json"),
        {
          list: "evLocationsData",
          runs: 100,
          sites: 2,
          firstId: "oc:feature:sg-lta-charging:123456123456,EVCO A",
        },
        (doc) => parseFeed("sg-lta-charging", { main: [json(doc)] }),
      );
    },
    fuzzTimeout(5_000),
  );

  test(
    "NZTA's EVRoam sites",
    async () => {
      await fuzzSites(
        read("evroam.geojson"),
        {
          list: "features",
          runs: 100,
          sites: 6,
          firstId: "oc:feature:nz-nzta-charging:-36.9649,174.9126,ormiston-town-centre",
        },
        (doc) => parseFeed("nz-nzta-charging", { main: [json(doc)] }),
      );
    },
    fuzzTimeout(5_000),
  );

  test(
    "TDX's stations, rates and live status",
    async () => {
      const rest = { tariffs: [fixture("tdx-rate.json")], status: [fixture("tdx-live.json")] };
      await fuzzSites(
        read("tdx-station.json"),
        {
          list: "Stations",
          runs: 100,
          sites: 4,
          firstId: "oc:feature:tw-tdx-charging:33029464-STP6360001",
        },
        (doc) => parseFeed("tw-tdx-charging", { sites: [json(doc)], ...rest }),
      );
    },
    fuzzTimeout(5_000),
  );
});
