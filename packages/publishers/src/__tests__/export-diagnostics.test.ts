import { productionRegistry } from "@openconditions/model-registry";
import { XMLParser } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import type { ExportDiagnostic } from "../export-diagnostics.js";
import { datexRecordsOf } from "../situation-datex.js";
import { situationsToTraff } from "../situation-traff.js";

type Rec = Record<string, unknown>;
const registry = productionRegistry();
const at = new Date("2026-09-06T10:00:00Z");
const effect = (over: Rec = {}) => ({
  id: "closure",
  kind: "closure",
  v: 1,
  scope: "road",
  applicability: { kind: "all" },
  normalization: "complete",
  compliance: "mandatory",
  ...over,
});
const location = {
  fuzziness: "exact",
  geometry: {
    type: "LineString",
    coordinates: [
      [6, 51],
      [6.1, 51.2],
      [6.2, 51],
    ],
  },
};
/** A place each format reduces: TraFF a line to its ends, DATEX an area to a point. */
const reducedBy = {
  traff: location,
  datex: {
    fuzziness: "exact",
    geometry: {
      type: "Polygon",
      coordinates: [
        [
          [6, 51],
          [6.1, 51.2],
          [6.2, 51],
          [6, 51],
        ],
      ],
    },
  },
};
const situation = (over: Rec = {}): Rec => ({
  id: "example",
  kind: "roadworks",
  type: "works",
  effects: [effect()],
  location,
  validity: { status: "active", start: "2026-09-06T08:00:00Z" },
  provenance: {},
  freshness: { fetchedAt: "2026-09-06T09:00:00Z" },
  ...over,
});
function project(s: Rec, format: "traff" | "datex") {
  const diagnostics: ExportDiagnostic[] = [];
  const collect = (d: ExportDiagnostic) => diagnostics.push(d);
  const output =
    format === "traff"
      ? situationsToTraff(registry, [s], at, collect)
      : datexRecordsOf(s, at, collect);
  const plain = format === "traff" ? situationsToTraff(registry, [s], at) : datexRecordsOf(s, at);
  expect(output).toEqual(plain);
  return { diagnostics, output };
}

describe.each(["traff", "datex"] as const)("%s exporter decisions", (format) => {
  it("identifies the exact coarse location and the whole-situation refusal", () => {
    for (const [s, path, effectId] of [
      [
        situation({ location: { ...location, fuzziness: "low_res" } }),
        "/location/fuzziness",
        undefined,
      ],
      [
        situation({
          details: {
            phases: [
              {
                effects: [
                  effect({ id: "phase/closure", location: { ...location, fuzziness: "low_res" } }),
                ],
              },
            ],
          },
        }),
        "/details/phases/0/effects/0/location/fuzziness",
        "phase/closure",
      ],
    ] as const) {
      const { diagnostics, output } = project(s, format);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "coarse_location",
          scope: "situation",
          disposition: "withheld",
          path,
          ...(effectId ? { effectId } : {}),
        }),
      );
      expect(
        format === "traff"
          ? String(output).includes("<message ")
          : (output as unknown[]).length > 0,
      ).toBe(false);
      expect(diagnostics.some((d) => d.code.startsWith("geometry_"))).toBe(false);
    }
  });
  it("names applicability and normalization fields independently", () => {
    const { diagnostics } = project(
      situation({
        effects: [effect({ applicability: { kind: "unknown" }, normalization: "partial" })],
      }),
      format,
    );
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "vehicle_specific_effect",
          path: "/effects/0/applicability",
          effectId: "closure",
          scope: "situation",
        }),
        expect.objectContaining({
          code: "restriction_evidence",
          path: "/effects/0/normalization",
          effectId: "closure",
        }),
      ]),
    );
  });
  it("points to a shorter speed restriction when the export cannot preserve its extent", () => {
    const s = situation({
      effects: [
        effect({
          id: "short",
          kind: "speed_limit",
          limit: { value: 50, unit: "km/h" },
          partialLength: { value: 100, unit: "m" },
          normalization: "partial",
        }),
      ],
    });
    const { diagnostics } = project(s, format);
    expect(diagnostics).toMatchObject([
      {
        code: "restriction_evidence",
        disposition: "withheld",
        effectId: "short",
        path: "/effects/0/partialLength",
      },
    ]);
  });

  it("explains ended effects while the nature is still emitted", () => {
    const { diagnostics, output } = project(
      situation({
        effects: [effect({ validity: { status: "active", end: "2026-09-06T09:00:00Z" } })],
      }),
      format,
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "effect_ended",
        path: "/effects/0/validity",
        effectId: "closure",
        scope: "effect",
        disposition: "omitted",
      }),
    );
    expect(
      format === "traff" ? String(output).includes("<message ") : (output as unknown[]).length > 0,
    ).toBe(true);
  });
  it("reports unsupported effects even when a nature record survives", () => {
    const { diagnostics } = project(
      situation({ effects: [effect({ kind: "access", mode: "local_access_only" })] }),
      format,
    );
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "unsupported_effect",
        path: "/effects/0/kind",
        effectId: "closure",
      }),
    );
  });
  it("reports geometry reduction only for emitted locations", () => {
    expect(project(situation({ location: reducedBy[format] }), format).diagnostics).toContainEqual(
      expect.objectContaining({
        code: format === "traff" ? "geometry_to_endpoints" : "geometry_to_point",
        path: "/location/geometry",
        disposition: "reduced",
      }),
    );
    expect(
      project(
        situation({ location: { geometry: { type: "Point", coordinates: [6, 51] } } }),
        format,
      ).diagnostics.some((d) => d.code.startsWith("geometry_")),
    ).toBe(false);
  });
});
it("distinguishes TraFF direction refusal from DATEX direction omission", () => {
  const s = situation({
    location: { ...location, direction: { value: "unknown", basis: "unknown" } },
  });
  expect(project(s, "traff").diagnostics).toContainEqual(
    expect.objectContaining({
      code: "unrepresentable_direction",
      path: "/location/direction",
      disposition: "withheld",
    }),
  );
  expect(project(s, "datex").diagnostics).toContainEqual(
    expect.objectContaining({
      code: "direction_not_exported",
      path: "/location/direction",
      disposition: "omitted",
    }),
  );
});
it("attributes own-location reductions to their effect, not the parent", () => {
  for (const format of ["traff", "datex"] as const) {
    const s = situation({
      location: { geometry: { type: "Point", coordinates: [6, 51] } },
      effects: [effect({ location: reducedBy[format] })],
    });
    expect(project(s, format).diagnostics.filter((d) => d.code.startsWith("geometry_"))).toEqual([
      expect.objectContaining({ path: "/effects/0/location/geometry", effectId: "closure" }),
    ]);
  }
});

it("keeps direction paths anchored to inherited canonical fields", () => {
  const s = situation({
    location: { ...location, direction: { value: "positive", basis: "road_reference" } },
    effects: [effect({ location: { geometry: { type: "Point", coordinates: [7, 52] } } })],
  });
  const traff = project(s, "traff");
  expect(traff.diagnostics.filter((d) => d.code === "unrepresentable_direction")).toEqual([
    expect.objectContaining({ scope: "message", path: "/location/direction" }),
    expect.objectContaining({ scope: "message", path: "/location/direction", effectId: "closure" }),
  ]);
  const directions = project(s, "datex").diagnostics.filter(
    (d) => d.code === "direction_not_exported",
  );
  expect(directions.map(({ path, scope, effectId }) => [path, scope, effectId])).toEqual([
    ["/location/direction", "field", "closure"],
    ["/location/direction", "field", undefined],
  ]);
});
it("distinguishes a withheld parent message from a surviving own-place effect", () => {
  const s = situation({
    location: { ...location, direction: { value: "unknown", basis: "unknown" } },
    effects: [
      effect({ location: { ...location, direction: { value: "both", basis: "unknown" } } }),
    ],
  });
  const { diagnostics, output } = project(s, "traff");
  expect(String(output).match(/<message /g)).toHaveLength(1);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      code: "unrepresentable_direction",
      scope: "message",
      path: "/location/direction",
    }),
  );
});
it("reports direction on an effect location even without its own geometry", () => {
  const s = situation({
    effects: [effect({ location: { direction: { value: "positive", basis: "road_reference" } } })],
  });
  expect(project(s, "datex").diagnostics).toContainEqual(
    expect.objectContaining({
      code: "direction_not_exported",
      path: "/effects/0/location/direction",
      effectId: "closure",
    }),
  );
  expect(project(s, "traff").diagnostics).toContainEqual(
    expect.objectContaining({
      code: "unrepresentable_direction",
      scope: "situation",
      path: "/effects/0/location/direction",
    }),
  );
});
it("withholds DATEX's ended delay supplement", () => {
  const s = situation({
    effects: [
      effect({
        kind: "delay",
        delay: { value: 300, unit: "s" },
        validity: { status: "active", end: "2026-09-06T09:00:00Z" },
      }),
    ],
  });
  const { diagnostics, output } = project(s, "datex");
  expect(JSON.stringify(output)).not.toContain('"sit:delayTimeValue":300');
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      code: "effect_ended",
      effectId: "closure",
      scope: "effect",
      disposition: "omitted",
    }),
  );
});
it("does not describe unused root geometry as exported", () => {
  const s = situation({
    kind: "no_mapping",
    type: "no_mapping",
    effects: [effect({ location: { geometry: { type: "Point", coordinates: [7, 52] } } })],
  });
  for (const format of ["traff", "datex"] as const) {
    expect(project(s, format).diagnostics.some((d) => d.code.startsWith("geometry_"))).toBe(false);
  }
});
it.each(["traff", "datex"] as const)(
  "reports unknown time but keeps scheduled effects in %s",
  (format) => {
    const unknown = project(
      situation({ effects: [effect({ issues: [{ code: "unsupported_schedule" }] })] }),
      format,
    );
    expect(unknown.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "effect_time_unknown",
        effectId: "closure",
        path: "/effects/0/issues",
      }),
    );
    const scheduled = project(
      situation({
        effects: [effect({ validity: { status: "planned", start: "2026-09-07T10:00:00Z" } })],
      }),
      format,
    );
    const start = "2026-09-07T10:00:00Z";
    if (typeof scheduled.output === "string") {
      const parser = new XMLParser({
        ignoreAttributes: false,
        isArray: (name) => name === "message",
      });
      expect(parser.parse(scheduled.output).feed.message).toMatchObject([
        { "@_id": "example" },
        {
          "@_id": "example#closure",
          "@_start_time": start,
          events: { event: { "@_type": "RESTRICTION_CLOSED" } },
        },
      ]);
    } else {
      expect(scheduled.output).toMatchObject([
        { "@_id": "example" },
        {
          "@_id": "example#closure",
          "sit:validity": {
            "com:validityStatus": "planned",
            "com:validityTimeSpecification": { "com:overallStartTime": start },
          },
        },
      ]);
    }
    expect(
      scheduled.diagnostics.some(
        (d) => d.code === "effect_ended" || d.code === "effect_time_unknown",
      ),
    ).toBe(false);
  },
);

describe("TraFF locations", () => {
  const [a, b, c] = location.geometry.coordinates;
  const table = { ...location, geometryOrigin: "tmc_table", fuzziness: "low_res" };
  const multiline = (coordinates: unknown) => ({ type: "MultiLineString", coordinates });

  it.each(
    [
      [[a, b, c]],
      [
        [a, b],
        [b, c],
      ],
    ].map((coordinates) => ({ coordinates })),
  )("keeps the extent of an ordered MultiLineString", ({ coordinates }) => {
    const { output, diagnostics } = project(
      situation({ location: { ...location, geometry: multiline(coordinates) } }),
      "traff",
    );
    expect(output).toContain("<from>+51 +6</from>");
    expect(output).toContain("<to>+51 +6.2</to>");
    expect(diagnostics.map((d) => d.code)).toContain("geometry_to_endpoints");
  });

  it.each(
    [
      [
        [a, b],
        [c, a],
      ],
      [
        [a, b],
        [c, b],
      ],
      [
        [a, b],
        [b, a],
      ],
      [[a, a]],
      [
        [a, b],
        [b, c],
        [c, b],
      ],
    ].map((coordinates) => ({ coordinates })),
  )("never bridges gaps, reversals or loops", ({ coordinates }) => {
    const { output, diagnostics } = project(
      situation({ location: { ...location, geometry: multiline(coordinates) } }),
      "traff",
    );
    expect(output).not.toContain("<message ");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "unrepresentable_geometry",
        path: "/location/geometry",
        disposition: "withheld",
      }),
    );
  });

  it("preserves table precision on a line and on an independent point, without leaking it to other messages", () => {
    const point = { ...table, geometry: { type: "Point", coordinates: a } };
    const { output } = project(
      situation({
        effects: [effect({ location: table }), effect({ id: "point", location: point })],
      }),
      "traff",
    );
    expect(String(output).match(/<message /g)).toHaveLength(3);
    expect(String(output).match(/fuzziness="LOW_RES"/g)).toHaveLength(2);
    expect(output).toContain("<at>+51 +6</at>");
    const root = situation({ location: table });
    expect(project(root, "traff").output).toContain('fuzziness="LOW_RES"');
    expect(project(root, "datex").output).toEqual([]);
  });

  it("keeps table uncertainty separate from other coarse locations and restriction gates", () => {
    for (const override of [
      { location: { ...table, geometryOrigin: "crowd_device" } },
      { location: { ...table, fuzziness: "extent_unknown" } },
      { location: { ...table, direction: { value: "positive" } } },
      {
        location: {
          ...table,
          geometry: multiline([
            [a, b],
            [c, a],
          ]),
        },
      },
      { effects: [effect({ applicability: { kind: "unknown" } })] },
      { effects: [effect({ location: { fuzziness: "low_res" } })] },
    ])
      expect(project(situation({ location: table, ...override }), "traff").output).not.toContain(
        "<message ",
      );
  });
});
