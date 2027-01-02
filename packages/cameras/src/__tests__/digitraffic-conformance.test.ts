import {
  assertCovered,
  definitionEnum,
  jsonSchemaEnums,
  pinnedJson,
  pinnedOrUnavailable,
} from "@openconditions/conformance";
import { DIGITRAFFIC_ROAD } from "@openconditions/conformance/standards/digitraffic-road";
import {
  __resetSkips,
  drainSkipped,
  type ParseOutput,
  type SkipCounts,
} from "@openconditions/ingest-framework";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/cameras-feed.js";
import { camerasReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const FEED = "fi-digitraffic-cameras";
const FETCHED = "2026-10-08T07:16:00Z";

/**
 * The captured Inkoo station (C01503) with its list entry and details
 * changed by `edit`, parsed with the data document; its skips are drained.
 */
function parse(
  edit: (station: Record<string, unknown>, details: Record<string, unknown>) => void,
): { out: ParseOutput; skips: SkipCounts } {
  const sites = JSON.parse(fixture("fi-digitraffic-stations.json").toString("utf8"));
  const details = JSON.parse(fixture("fi-digitraffic-station-C01503.json").toString("utf8"));
  sites.features = sites.features.slice(0, 1);
  edit(sites.features[0].properties, details.properties);
  const out = camerasReaders["digitraffic"]!.parse(
    catalogFeed(FEED),
    {
      sites: [Buffer.from(JSON.stringify(sites))],
      details: [Buffer.from(JSON.stringify(details))],
      status: [fixture("fi-digitraffic-data.json")],
    },
    parseContext(FETCHED, 600),
  );
  expect(sealFailures([...out.features, ...out.observations])).toEqual([]);
  return { out, skips: drainSkipped(FEED) };
}

const statusOf = (out: ParseOutput, preset: string) =>
  (
    out.observations.find(
      (o) => (o["subject"] as { componentKey: string }).componentKey === preset,
    )?.["result"] as { value: { status: string } } | undefined
  )?.value.status;

/**
 * The weather camera parser held to Fintraffic's published Digitraffic road
 * OpenAPI: every value its weather camera schemas enumerate is read, shown
 * by running the parser over the captured station carrying it, or listed as
 * unsupported with the reason.
 */
describe("Digitraffic weather cameras against the road OpenAPI", () => {
  let api: unknown;
  let unavailable: string | undefined;

  beforeAll(async () => {
    const pinned = await pinnedOrUnavailable(DIGITRAFFIC_ROAD);
    if ("unavailable" in pinned) unavailable = pinned.unavailable;
    else api = await pinnedJson(DIGITRAFFIC_ROAD, "openapi.json");
  }, 60_000);

  beforeEach(() => __resetSkips());

  /** An inline enumeration of a property of a named schema. */
  const propertyEnum = (schema: string, property: string): string[] => {
    const values = jsonSchemaEnums(api).get(
      `#/components/schemas/${schema}/properties/${property}`,
    );
    if (values === undefined) throw new Error(`no enumeration ${schema}.${property}`);
    return values;
  };

  test("preset directions: along the road a direction, crossing roads and special views none", ({
    skip,
  }) => {
    if (unavailable) skip(unavailable);
    assertCovered(
      "WeathercamPresetDirectionV1",
      definitionEnum(api, "WeathercamPresetDirectionV1"),
      {
        handled: (v) => {
          const { out, skips } = parse((_, details) => {
            (details["presets"] as Record<string, unknown>[])[0]!["direction"] = v;
          });
          const view = (
            out.features[0]?.["components"] as
              | { key: string; details: Record<string, unknown> }[]
              | undefined
          )?.find((component) => component.key === "C0150301");
          const along = v === "INCREASING_DIRECTION" || v === "DECREASING_DIRECTION";
          return (
            (skips.unknown_value ?? 0) === 0 &&
            view !== undefined &&
            (view.details["direction"] !== undefined) === along
          );
        },
      },
    );
  });

  test("station states: a confirmed fault or a pending repair is offline, the rest read by image time", ({
    skip,
  }) => {
    if (unavailable) skip(unavailable);
    const offline = new Set([
      "FAULT_CONFIRMED",
      "FAULT_CONFIRMED_NOT_FIXED_IN_NEAR_FUTURE",
      "REPAIR_REQUEST_POSTED",
    ]);
    for (const schema of [
      "WeathercamStationPropertiesSimpleV1",
      "WeathercamStationPropertiesDetailedV1",
    ]) {
      assertCovered(`${schema}.state`, propertyEnum(schema, "state"), {
        handled: (v) => {
          const { out, skips } = parse((station) => {
            station["state"] = v;
          });
          const status = statusOf(out, "C0150301");
          return (
            (skips.unknown_value ?? 0) === 0 && status === (offline.has(v) ? "offline" : "online")
          );
        },
      });
    }
  });

  test("collection statuses: gathering reads online, a removal offline", ({ skip }) => {
    if (unavailable) skip(unavailable);
    for (const schema of [
      "WeathercamStationPropertiesSimpleV1",
      "WeathercamStationPropertiesDetailedV1",
    ]) {
      assertCovered(`${schema}.collectionStatus`, propertyEnum(schema, "collectionStatus"), {
        handled: (v) => {
          const { out, skips } = parse((station) => {
            station["collectionStatus"] = v;
          });
          const expected = v === "GATHERING" ? "online" : "offline";
          const lifecycle = {
            GATHERING: "operational",
            REMOVED_TEMPORARILY: "temporarily_closed",
            REMOVED_PERMANENTLY: "decommissioned",
          }[v];
          return (
            (skips.unknown_value ?? 0) === 0 &&
            statusOf(out, "C0150301") === expected &&
            lifecycle !== undefined &&
            out.features[0]?.["lifecycle"] === lifecycle
          );
        },
      });
    }
  });

  test("camera makes are not read", ({ skip }) => {
    if (unavailable) skip(unavailable);
    const makes = propertyEnum("WeathercamStationPropertiesDetailedV1", "cameraType");
    expect(makes.length).toBeGreaterThan(0);
    // The camera's make or protocol has no field in the camera model.
    const control = parse((_, details) => {
      delete details["cameraType"];
    });
    expect(control.out.features).toHaveLength(1);
    expect(control.out.observations).toHaveLength(3);
    expect(control.skips).toEqual({});
    for (const make of makes) {
      const actual = parse((_, details) => {
        details["cameraType"] = make;
      });
      expect(actual, make).toEqual(control);
    }
  });
});
