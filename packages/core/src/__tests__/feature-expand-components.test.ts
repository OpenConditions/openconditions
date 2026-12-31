import { FUSED_PUBLIC_SOURCE_ID } from "@openconditions/model";
import { expect, it } from "vitest";
import {
  type CanonicalComponents,
  type LatestOfFeaturesQuery,
  latestOfFeatures,
} from "../feature-expand.js";
import type { QueryRunner } from "../query-runner.js";

const station = "oc:feature:one:1";
const twin = `${station}:2`;
const canonical = "oc:feature:local:1";

function row(featureId: string, key: string, source = "one") {
  return {
    feature_id: featureId,
    component_key: key,
    qualifier_key: "",
    source_id: source,
    fused_sources: source === FUSED_PUBLIC_SOURCE_ID ? ["one"] : null,
    record: {
      id: JSON.stringify([featureId, key]),
      property: "charging.status",
      result: { type: "text", value: "available" },
      phenomenonTime: { instant: "2026-09-22T11:00:00Z" },
      provenance: { sourceId: source, attribution: { provider: source, license: "CC0-1.0" } },
    },
  };
}

async function expand(
  components: CanonicalComponents["components"],
  rows: ReturnType<typeof row>[],
  egress?: LatestOfFeaturesQuery["egress"],
) {
  // No peer's readings: those are asked for apart.
  const db: QueryRunner = {
    execute: async <T>(query: string) => (query.includes("peer_readings") ? [] : rows) as T,
  };
  const result = await latestOfFeatures(db, {
    registry: { property: () => undefined },
    features: [{ id: canonical, memberIds: [station, twin], components }],
    canonical: true,
    scope: "public",
    at: new Date("2026-09-22T12:00:00Z"),
    egress,
  });
  return result.get(canonical)!;
}

it("skips unused trailing components and avoids repeated full scans for a busy cluster", async () => {
  let visits = 0;
  let furthest = -1;
  const components = Array.from({ length: 512 }, (_, i) => {
    const members = [{ featureId: station, key: `c${i}` }];
    return {
      key: `plug-${i}`,
      get members() {
        visits++;
        furthest = Math.max(furthest, i);
        return members;
      },
    };
  });
  const rows = components.map((_, i) => row(station, `c${i}`));
  expect(await expand(components, rows.slice(0, 1))).toMatchObject([{ componentKey: "plug-0" }]);
  expect(visits).toBe(1);

  expect(await expand(components, rows.slice(0, 32))).toHaveLength(32);
  expect(furthest).toBe(31);

  visits = 0;
  const readings = await expand(components, rows);
  expect(readings.map((r) => r.componentKey)).toEqual(components.map((c) => c.key));
  expect(visits).toBeLessThan(32 * components.length);
});

it("keeps the first match for each member/key pair when a public fusion is served or withheld", async () => {
  const plugs = Array.from({ length: 64 }, (_, i) => ({
    key: `c${i}`,
    members: [{ featureId: station, key: `c${i}` }],
  }));
  const components = [
    ...plugs,
    { key: "left", members: [{ featureId: station, key: "2:x" }] },
    { key: "right", members: [{ featureId: twin, key: "x" }] },
    { key: "later", members: [{ featureId: station, key: "2:x" }] },
  ];
  const rows = [
    ...plugs.map((c) => row(station, c.key)),
    // A missing pair takes the lookup past both matches before the next row.
    row(station, "x"),
    row(station, "2:x"),
    row(twin, "x"),
    row(canonical, "left", FUSED_PUBLIC_SOURCE_ID),
  ];
  expect((await expand(components, rows)).slice(plugs.length)).toMatchObject([
    { componentKey: "left", source: FUSED_PUBLIC_SOURCE_ID, contributors: ["one"] },
    { componentKey: "right", source: "one" },
  ]);
  const withheld = await expand(components, rows, (records) => records.slice(0, -1));
  expect(withheld.slice(plugs.length)).toMatchObject([
    { componentKey: "left", source: "one" },
    { componentKey: "right", source: "one" },
  ]);
});
