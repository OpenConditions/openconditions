import { productionRegistry } from "@openconditions/model-registry";
import { TRAFF } from "@openconditions/model-roads";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { describe, expect, it, vi } from "vitest";
import { validateXML } from "xmllint-wasm";
import { situationsToTraff, traffEventsOf } from "../situation-traff.js";
import { effect } from "./publisher-fixtures.js";

type Rec = Record<string, unknown>;

const registry = productionRegistry();
const AT = new Date("2026-09-06T10:00:00Z");
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });

function situation(over: Rec = {}): Rec {
  return {
    id: "oc:situation:de-autobahn-events:a46",
    class: "situation",
    kind: "roadworks",
    type: "works",
    temporality: "live",
    severity: { label: "major", source: "derived" },
    validity: { status: "active", start: "2026-09-06T08:00:00Z", end: "2026-09-07T08:00:00Z" },
    effects: [effect("a46/closure", "closure", { scope: "road" })],
    location: {
      geometry: {
        type: "LineString",
        coordinates: [
          [6.805, 51.2],
          [6.818, 51.2],
        ],
      },
      roads: [{ ref: "A 46", name: [{ lang: "de", text: "Autobahn 46" }], class: "motorway" }],
    },
    provenance: { sourceUpdatedAt: "2026-09-06T09:00:00Z" },
    freshness: { fetchedAt: "2026-09-06T09:30:00Z" },
    ...over,
  };
}

const types = (s: Rec) => traffEventsOf(registry, s, AT).map((e) => e.type);

describe("matched directional speeds", () => {
  const direction = { value: "positive", basis: "geometry" };
  const location = {
    ...(situation()["location"] as Rec),
    direction,
    fuzziness: "exact",
    geometryOrigin: "source",
  };
  const speed = effect("speed", "speed_limit", {
    direction,
    limit: { value: 50, unit: "km/h" },
    normalization: "partial",
  });
  const s = situation({ location, revision: 3, effects: [speed] });
  const options = { matchedDirections: new Map([[String(s["id"]), 3]]) };
  const xml = (over: Rec, lengths = false) =>
    situationsToTraff(registry, [{ ...s, ...over }], AT, undefined, {
      ...options,
      includePartialSpeedLimits: lengths,
    });

  it("uses the supplied travel order only for the matched revision", () => {
    expect(situationsToTraff(registry, [s], AT)).not.toContain("<message ");
    expect(xml({ revision: 4 })).not.toContain("<message ");
    expect(xml({ id: "other" })).not.toContain("<message ");
    const body = xml({});
    expect(body).toContain('directionality="ONE_DIRECTION"');
    expect(body).toContain('speed="50"');
    expect(body).toContain("<from>+51.2 +6.805</from>");
    expect(body).toContain("<to>+51.2 +6.818</to>");
    expect(traffEventsOf(registry, s, AT, undefined, options)).toContainEqual(
      expect.objectContaining({ type: "RESTRICTION_SPEED_LIMIT" }),
    );
    const short = { effects: [{ ...speed, partialLength: { value: 100, unit: "m" } }] };
    expect(xml(short)).not.toContain("<message ");
    expect(xml(short, true)).toContain('speed="50" length="100"');
  });

  it("does not grant a match to another place, direction or unsupported restriction", () => {
    for (const over of [
      { location: { ...location, direction: { value: "positive", basis: "road_reference" } } },
      { location: { ...location, geometry: { type: "Point", coordinates: [6.8, 51.2] } } },
      { location: { ...location, fuzziness: "low_res", geometryOrigin: "tmc_table" } },
      { effects: [speed, effect("other", "closure", { scope: "road", direction })] },
      { effects: [speed, { ...speed, id: "another" }] },
      ...[
        { direction: { value: "both" } },
        { direction: { ...direction, value: "negative" } },
        { location },
        { laneScope: [{ index: 1 }] },
        { normalization: "unsupported" },
        { issues: [{ code: "invalid_window", sourcePath: "window" }] },
      ].map((change) => ({ effects: [{ ...speed, ...change }] })),
    ])
      expect(xml(over, true)).not.toContain("<message ");
  });
});

describe("partial speed limits", () => {
  const location = {
    ...(situation()["location"] as Rec),
    direction: { value: "both", basis: "text" },
    fuzziness: "exact",
  };
  const partial = (over: Rec = {}) =>
    effect("short", "speed_limit", {
      limit: { value: 50, unit: "km/h" },
      partialLength: { value: 100, unit: "m" },
      normalization: "partial",
      ...over,
    });
  const xml = (s: Rec) =>
    situationsToTraff(registry, [s], AT, undefined, { includePartialSpeedLimits: true });

  it("only states the affected length to readers that opt in, retaining both endpoints", () => {
    const s = situation({ location, effects: [partial()] });
    expect(situationsToTraff(registry, [s], AT)).not.toContain("<message ");
    expect(traffEventsOf(registry, s, AT)).toEqual([]);
    const msg = parser.parse(xml(s)).feed.message;
    expect(msg.events.event[1]).toMatchObject({
      "@_type": "RESTRICTION_SPEED_LIMIT",
      "@_speed": "50",
      "@_length": "100",
    });
    expect(msg.location).toMatchObject({ from: expect.anything(), to: expect.anything() });
  });

  it("withholds unrepresentable or conflicting lengths and all other qualifications", () => {
    for (const over of [
      { partialLength: undefined },
      { normalization: "unsupported" },
      { normalization: "complete" },
      { issues: [{ code: "invalid_window", sourcePath: "window" }] },
      { laneScope: [{ index: 1 }] },
      { compliance: "advisory" },
      { advisory: true },
      { actionStatus: "requested" },
      { applicability: { kind: "unknown" } },
      { applicability: { kind: "all", except: [{ class: "bus" }] } },
      { direction: { value: "positive", basis: "geometry" } },
      { limit: { value: 255, unit: "km/h" } },
      { partialLength: { value: 100, unit: "ft" } },
      ...[0, 1.5, 1000, 65536].map((value) => ({ partialLength: { value, unit: "m" } })),
    ]) {
      expect(
        xml(situation({ location, effects: [partial(over)] })),
        JSON.stringify(over),
      ).not.toContain("<message ");
    }
    for (const other of [
      partial({ id: "longer", partialLength: { value: 200, unit: "m" } }),
      effect("whole", "speed_limit", { limit: { value: 50, unit: "km/h" } }),
      effect("other", "closure", { scope: "road", normalization: "partial" }),
      effect("lorry", "closure", {
        scope: "road",
        applicability: { kind: "classes", include: [{ class: "lorry" }] },
      }),
    ])
      expect(xml(situation({ location, effects: [partial(), other] }))).not.toContain("<message ");
  });

  it("needs a known bidirectional line whose exported endpoints span the length", () => {
    for (const over of [
      { direction: undefined },
      { direction: { value: "unknown", basis: "text" } },
      { fuzziness: "low_res", geometryOrigin: "tmc_table" },
      { geometry: { type: "Point", coordinates: [24, 60] } },
      {
        geometry: {
          type: "LineString",
          coordinates: [
            [24, 60],
            [24.1, 60],
            [24.0001, 60],
          ],
        },
      },
      {
        geometry: {
          type: "MultiLineString",
          coordinates: [
            [
              [24, 60],
              [24.1, 60],
            ],
            [
              [24.2, 60],
              [24.3, 60],
            ],
          ],
        },
      },
    ])
      expect(
        xml(situation({ location: { ...location, ...over }, effects: [partial()] })),
      ).not.toContain("<message ");
  });
});

describe("traffEventsOf", () => {
  it("names the situation's nature through the crosswalk, then what each effect does to traffic", () => {
    expect(types(situation())).toEqual(["CONSTRUCTION_ROADWORKS", "RESTRICTION_CLOSED"]);
    expect(
      types(
        situation({
          effects: [
            effect("x/lanes", "lane_restriction", { vehicleImpact: "some_lanes_closed" }),
            effect("x/speed", "speed_limit", { limit: { value: 60, unit: "km/h" } }),
          ],
        }),
      ),
    ).toEqual(["CONSTRUCTION_ROADWORKS", "RESTRICTION_LANE_CLOSED", "RESTRICTION_SPEED_LIMIT"]);
  });

  it.each([false, true])(
    "withholds conflicting speed limits independently of order (%s)",
    (reverse) => {
      const effects = [60, 80].map((value) =>
        effect(`speed-${value}`, "speed_limit", { limit: { value, unit: "km/h" } }),
      );
      if (reverse) effects.reverse();
      const diagnostics: { code: string; effectId?: string }[] = [];
      const s = situation({ effects });
      expect(traffEventsOf(registry, s, AT, (d) => diagnostics.push(d))).toEqual([]);
      expect(traffEventsOf(registry, s, AT)).toEqual([]);
      expect(diagnostics.filter((d) => d.code === "conflicting_effects")).toHaveLength(2);
    },
  );

  it("deduplicates equivalent restrictions but refuses different lane scope or compliance", () => {
    const speed = effect("a", "speed_limit", { limit: { value: 60, unit: "km/h" } });
    expect(
      types(
        situation({
          effects: [
            speed,
            {
              ...speed,
              id: "b",
              sourceRecordRef: "upstream-b",
              source: { path: "/other" },
              validity: situation()["validity"],
              limit: { unit: "km/h", value: 60 },
            },
          ],
        }),
      ),
    ).toEqual(["CONSTRUCTION_ROADWORKS", "RESTRICTION_SPEED_LIMIT"]);
    for (const fields of [{ compliance: "advisory" }, { laneScope: [{ index: 1 }] }]) {
      expect(types(situation({ effects: [speed, { ...speed, id: "b", ...fields }] }))).toEqual([]);
    }
  });

  it("reports phase conflicts at their canonical paths and ignores ended duplicates", () => {
    const speed = effect("a", "speed_limit", { limit: { value: 60, unit: "km/h" } });
    const other = effect("phase-speed", "speed_limit", { limit: { value: 80, unit: "km/h" } });
    const diagnostics: { code: string; path: string; scope: string; disposition: string }[] = [];
    const s = situation({ effects: [speed], details: { phases: [{ effects: [other] }] } });
    expect(traffEventsOf(registry, s, AT, (d) => diagnostics.push(d))).toEqual([]);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "conflicting_effects",
        path: "/details/phases/0/effects/0",
        scope: "message",
        disposition: "withheld",
      }),
    );
    const ended = { ...other, validity: { status: "ended", end: "2026-09-06T09:00:00Z" } };
    expect(types(situation({ effects: [speed, ended] }))).toContain("RESTRICTION_SPEED_LIMIT");
  });

  it("retains independently located effects when the main message conflicts", () => {
    const s = situation({
      effects: [
        effect("a", "speed_limit", { limit: { value: 60, unit: "km/h" } }),
        effect("b", "speed_limit", { limit: { value: 80, unit: "km/h" } }),
        effect("elsewhere", "speed_limit", {
          limit: { value: 40, unit: "km/h" },
          location: { geometry: { type: "Point", coordinates: [7, 52] } },
        }),
      ],
    });
    const xml = situationsToTraff(registry, [s], AT);
    expect(xml).toContain("#elsewhere");
    expect(xml).toContain('speed="40"');
    expect(xml).not.toContain('speed="60"');
    expect(xml).not.toContain('speed="80"');
  });

  it("carries a speed limit and a queue length as quantifiers, and a signed detour as a diversion", () => {
    const events = traffEventsOf(
      registry,
      situation({
        effects: [
          effect("x/speed", "speed_limit", { limit: { value: 59.6, unit: "km/h" } }),
          effect("x/delay", "delay", { queueLength: { value: 2400, unit: "m" } }),
          effect("x/detour", "detour", { signed: true }),
        ],
      }),
      AT,
    );
    expect(events).toEqual([
      { cls: "CONSTRUCTION", type: "CONSTRUCTION_ROADWORKS", diversion: true },
      { cls: "RESTRICTION", type: "RESTRICTION_SPEED_LIMIT", quantifiers: { speed: 60 } },
      { cls: "DELAY", type: "DELAY_DELAY", quantifiers: { length: 2400 } },
    ]);
    const xml = situationsToTraff(
      registry,
      [situation({ effects: [effect("x/detour", "detour", { signed: true })] })],
      AT,
    );
    expect(parser.parse(xml).feed.message.events.event.supplementary_info).toEqual({
      "@_class": "DIVERSION",
      "@_type": "S_DIVERSION_FOLLOW_DIVERSION_SIGNS",
    });
  });

  it("reports a detour not stated to be signed instead of inventing a diversion note", () => {
    const diagnostics: { code: string; path: string }[] = [];
    const events = traffEventsOf(
      registry,
      situation({ effects: [effect("x/detour", "detour")] }),
      AT,
      (d) => diagnostics.push(d),
    );
    expect(events).toEqual([{ cls: "CONSTRUCTION", type: "CONSTRUCTION_ROADWORKS" }]);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: "field_not_exported", path: "/effects/0/signed" }),
    );
  });

  it("writes bridge and tunnel closures as closures, which TraFF 0.8 has no own event for", () => {
    for (const scope of ["bridge", "tunnel"]) {
      expect(types(situation({ effects: [effect("x", "closure", { scope })] }))).toEqual([
        "CONSTRUCTION_ROADWORKS",
        "RESTRICTION_CLOSED",
      ]);
    }
  });

  it.each([
    [0, "0:00"],
    [60, "0:01"],
    [5400, "1:30"],
    [86340, "23:59"],
    [86400, "24:00"],
    [89, "0:01"],
    [90, "0:02"],
  ])("exports %s delay seconds as q_duration=%s", (seconds, duration) => {
    const s = situation({
      effects: [effect("x/delay", "delay", { delay: { value: seconds, unit: "s" } })],
    });
    expect(traffEventsOf(registry, s, AT)).toContainEqual({
      cls: "DELAY",
      type: "DELAY_DELAY",
      quantifiers: { q_duration: duration },
    });
    const xml = situationsToTraff(registry, [s], AT);
    expect(xml).toContain(`q_duration="${duration}"`);
  });

  it("preserves queue length and distinct delay durations without summing them", () => {
    const diagnostics: string[] = [];
    const s = situation({
      effects: [
        effect("a", "delay", {
          delay: { value: 600, unit: "s" },
          queueLength: { value: 2400, unit: "m" },
        }),
        effect("b", "delay", { delay: { value: 1200, unit: "s" } }),
        effect("rounded", "delay", {
          delay: { value: 601, unit: "s" },
          queueLength: { value: 2400, unit: "m" },
        }),
        effect("duplicate", "delay", { delay: { value: 1200, unit: "s" } }),
      ],
    });
    const events = traffEventsOf(registry, s, AT, (d) => diagnostics.push(d.path));
    expect(events.filter((e) => e.type === "DELAY_DELAY")).toEqual([
      { cls: "DELAY", type: "DELAY_DELAY", quantifiers: { length: 2400, q_duration: "0:10" } },
      { cls: "DELAY", type: "DELAY_DELAY", quantifiers: { q_duration: "0:20" } },
    ]);
    expect(diagnostics).toEqual(["/effects/2/delay"]);
  });

  it("tells a delay without a length by its description, and reports what TraFF cannot say", () => {
    const diagnostics: { code: string; path: string }[] = [];
    const s = situation({
      effects: [
        effect("long", "delay", { delayType: "long_delays" }),
        effect("uncertain", "delay", { delayType: "delays_of_uncertain_duration" }),
        effect("very-long", "delay", {
          delayType: "very_long_delays",
          delayBand: "longer_than_six_hours",
        }),
        effect("timed", "delay", { delay: { value: 600, unit: "s" }, delayType: "long_delays" }),
      ],
    });
    expect(
      traffEventsOf(registry, s, AT, (d) => diagnostics.push(d)).filter((e) => e.cls === "DELAY"),
    ).toEqual([
      { cls: "DELAY", type: "DELAY_LONG_DELAY" },
      { cls: "DELAY", type: "DELAY_UNCERTAIN_DURATION" },
      { cls: "DELAY", type: "DELAY_VERY_LONG_DELAY" },
      { cls: "DELAY", type: "DELAY_DELAY", quantifiers: { q_duration: "0:10" } },
    ]);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "field_not_exported", path: "/effects/2/delayBand" }),
        expect.objectContaining({ code: "field_not_exported", path: "/effects/3/delayType" }),
      ]),
    );
  });

  it("tells restricted lanes none of which are known closed as restrictions, not a lane closure", () => {
    expect(
      types(
        situation({
          effects: [
            effect("lanes", "lane_restriction", {
              vehicleImpact: "unknown",
              lanesTotal: 2,
              lanesRestricted: 2,
              lanesOperational: 0,
            }),
          ],
        }),
      ),
    ).toEqual(["CONSTRUCTION_ROADWORKS", "RESTRICTION_RESTRICTIONS"]);
  });

  it.each([0.1, 29, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE])(
    "withholds unrepresentable duration %s and explains the loss",
    (seconds) => {
      const diagnostics: { code: string; path: string; disposition: string }[] = [];
      const xml = situationsToTraff(
        registry,
        [
          situation({
            effects: [
              effect("delay", "delay", {
                delay: { value: seconds, unit: "s" },
                queueLength: { value: 400, unit: "m" },
              }),
            ],
          }),
        ],
        AT,
        (d) => diagnostics.push(d),
      );
      expect(xml).not.toContain("q_duration=");
      expect(xml).toContain('length="400"');
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "field_not_exported",
          path: "/effects/0/delay",
          disposition: "omitted",
        }),
      );
    },
  );

  it("reports whole-minute precision loss, but no loss for an exact duration", () => {
    for (const [seconds, reduced] of [
      [90, true],
      [120, false],
    ] as const) {
      const diagnostics: { code: string; path: string; disposition: string }[] = [];
      situationsToTraff(
        registry,
        [
          situation({
            effects: [effect("delay", "delay", { delay: { value: seconds, unit: "s" } })],
          }),
        ],
        AT,
        (d) => diagnostics.push(d),
      );
      expect(diagnostics.some((d) => d.code === "field_not_exported")).toBe(false);
      expect(
        diagnostics.some(
          (d) =>
            d.code === "field_precision_reduced" &&
            d.path === "/effects/0/delay" &&
            d.disposition === "reduced",
        ),
      ).toBe(reduced);
    }
  });

  it("keeps durations on their effect's own message and observes effect validity", () => {
    const xml = situationsToTraff(
      registry,
      [
        situation({
          effects: [
            effect("ended", "delay", {
              delay: { value: 600, unit: "s" },
              validity: { status: "active", end: "2026-09-06T09:00:00Z" },
            }),
            effect("ramp", "delay", {
              delay: { value: 1200, unit: "s" },
              location: { geometry: { type: "Point", coordinates: [6.9, 51.3] } },
            }),
          ],
        }),
      ],
      AT,
    );
    const messages = parser.parse(xml).feed.message as Rec[];
    expect(messages).toHaveLength(2);
    expect(JSON.stringify(messages[0])).not.toContain("q_duration");
    expect(JSON.stringify(messages[1])).toContain('"@_q_duration":"0:20"');
    expect(xml).not.toContain('q_duration="0:10"');
  });

  it("leaves out an effect that has ended", () => {
    const ended = effect("x/closure", "closure", {
      scope: "road",
      validity: { status: "active", start: "2026-09-05T00:00:00Z", end: "2026-09-06T09:00:00Z" },
    });
    expect(types(situation({ effects: [ended] }))).toEqual(["CONSTRUCTION_ROADWORKS"]);
  });

  it("tells nothing of a situation with a vehicle-specific effect, rather than widen it to all traffic", () => {
    const trucks = effect("x/closure", "closure", {
      scope: "road",
      applicability: { kind: "classes", include: [{ class: "hgv" }] },
    });
    expect(types(situation({ effects: [trucks] }))).toEqual([]);
    const height = effect("x/height", "dimension_limit", {
      dimension: "height",
      meaning: "maximum_permitted",
      value: { value: 3.8, unit: "m" },
    });
    expect(types(situation({ effects: [height] }))).toEqual([]);
    const partial = effect("x/closure", "closure", { scope: "road", normalization: "partial" });
    expect(types(situation({ effects: [partial] }))).toEqual([]);
  });
});

describe("situationsToTraff — effects with their own place", () => {
  it("tells an effect with its own location as its own message there", () => {
    const elsewhere = effect("a46/ramp", "closure", {
      scope: "road",
      location: {
        geometry: { type: "Point", coordinates: [6.9, 51.3] },
        extent: "point",
        geometryOrigin: "source",
      },
    });
    const xml = situationsToTraff(registry, [situation({ effects: [elsewhere] })], AT);
    const messages = parser.parse(xml).feed.message as Rec[];
    expect(messages.map((m) => [m["@_id"], (m["location"] as Rec)["at"]])).toEqual([
      ["oc:situation:de-autobahn-events:a46", undefined],
      ["oc:situation:de-autobahn-events:a46#a46/ramp", "+51.3 +6.9"],
    ]);
    const types = (m: Rec) =>
      [(m["events"] as Rec)["event"] as Rec | Rec[]].flat().map((e) => e["@_type"]);
    expect(types(messages[0]!)).toEqual(["CONSTRUCTION_ROADWORKS"]);
    expect(types(messages[1]!)).toEqual(["RESTRICTION_CLOSED"]);
  });
});

describe("situationsToTraff", () => {
  it("avoids pairwise serialization and date parsing in dense situations", () => {
    const count = 64;
    const delays = Array.from({ length: count }, (_, i) =>
      effect(`delay-${i}`, "delay", { queueLength: { value: i + 1, unit: "m" } }),
    );
    const windows = Array.from({ length: count }, (_, i) =>
      effect(`closure-${i}`, "closure", {
        scope: "road",
        validity: { status: "active", start: new Date(+AT + i * 1000).toISOString() },
      }),
    );
    const input = [situation({ effects: [...delays, ...windows] })];
    const stringify = vi.spyOn(JSON, "stringify");
    const parse = vi.spyOn(Date, "parse");
    try {
      const xml = situationsToTraff(registry, input, AT);
      const serializations = stringify.mock.calls.length;
      const parses = parse.mock.calls.length;
      expect(xml.match(/<message /g)).toHaveLength(count + 1);
      expect(xml.match(/<event /g)).toHaveLength(2 * count + 1);
      // Allow for projection, conflict checks and XML formatting, but not a full rescan.
      expect.soft(serializations).toBeLessThan(10 * count);
      expect.soft(parses).toBeLessThan(50 * count);
    } finally {
      parse.mockRestore();
      stringify.mockRestore();
    }
  });

  it("writes one message per tellable situation with its times, urgency and location", () => {
    const xml = situationsToTraff(
      registry,
      [
        situation(),
        situation({
          id: "oc:situation:de-autobahn-events:hgv",
          effects: [effect("h", "closure", { scope: "road", applicability: { kind: "unknown" } })],
        }),
      ],
      AT,
    );
    const message = parser.parse(xml).feed.message;
    expect(message).toMatchObject({
      "@_id": "oc:situation:de-autobahn-events:a46",
      "@_receive_time": "2026-09-06T09:30:00Z",
      "@_update_time": "2026-09-06T09:00:00Z",
      "@_urgency": "URGENT",
      "@_start_time": "2026-09-06T08:00:00Z",
      "@_end_time": "2026-09-07T08:00:00Z",
      "@_expiration_time": "2026-09-07T08:00:00Z",
      events: {
        event: [
          { "@_class": "CONSTRUCTION", "@_type": "CONSTRUCTION_ROADWORKS" },
          { "@_class": "RESTRICTION", "@_type": "RESTRICTION_CLOSED" },
        ],
      },
      location: {
        "@_road_ref": "A 46",
        "@_road_name": "Autobahn 46",
        "@_road_class": "MOTORWAY",
        "@_directionality": "BOTH_DIRECTIONS",
        from: "+51.2 +6.805",
        to: "+51.2 +6.818",
      },
    });
  });

  it("stays well-formed when source text carries characters XML 1.0 cannot represent", async () => {
    const dirty = (text: string) => `${text}\u0001\u0008\u000B\u000C\u001F\uDC00\uFFFE\uFFFF`;
    const xml = situationsToTraff(
      registry,
      [
        situation({
          id: dirty("oc:situation:de-autobahn-events:a46"),
          location: {
            geometry: {
              type: "LineString",
              coordinates: [
                [6.805, 51.2],
                [6.818, 51.2],
              ],
            },
            roads: [
              {
                ref: dirty("A 46"),
                name: [{ lang: "de", text: dirty("Autobahn 46") }],
                from: dirty("Wuppertal"),
                to: dirty("Haan"),
                class: "motorway",
              },
            ],
          },
        }),
      ],
      AT,
    );
    expect(xml).toMatch(/^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u);
    const result = await validateXML({
      xml: [{ fileName: "traff.xml", contents: xml }],
      normalization: "format",
    });
    expect(result.errors).toEqual([]);
    expect(parser.parse(xml).feed.message.location["@_road_name"]).toBe(
      `Autobahn 46${"\uFFFD".repeat(8)}`,
    );
  });

  it("marks a forecast with an attribute value, keeping the feed well-formed", async () => {
    const xml = situationsToTraff(registry, [situation({ temporality: "forecast" })], AT);
    const result = await validateXML({
      xml: [{ fileName: "traff.xml", contents: xml }],
      normalization: "format",
    });
    expect(result.errors).toEqual([]);
    expect(parser.parse(xml).feed.message["@_forecast"]).toBe("true");
    expect(xml).toContain('forecast="true"');
    expect(XMLValidator.validate(xml)).toBe(true);
  });

  it("writes only TraFF 0.8 event types, each in its class, including compound class names", () => {
    // The event classes of the TraFF 0.8 specification's event list.
    const classes = new Set([
      "ACTIVITY",
      "AUDIO_BROADCAST",
      "AUTHORITY",
      "CARPOOL",
      "CONGESTION",
      "CONSTRUCTION",
      "DELAY",
      "ENVIRONMENT",
      "EQUIPMENT_STATUS",
      "HAZARD",
      "INCIDENT",
      "PARKING",
      "RESTRICTION",
      "SECURITY",
      "SERVICE",
      "TRANSPORT",
      "TRAVEL_TIME",
      "WEATHER",
    ]);
    const seen = new Map<string, string>();
    for (const kind of registry.kinds("situation")) {
      for (const [type, subtypes] of Object.entries(kind.types ?? {})) {
        for (const subtype of [undefined, ...subtypes]) {
          const s = situation({ kind: kind.code, type, ...(subtype ? { subtype } : {}) });
          for (const e of traffEventsOf(registry, { ...s, effects: [] }, AT)) {
            seen.set(e.type, e.cls);
          }
        }
      }
    }
    const effects: Rec[] = [
      ...["road", "carriageway", "ramp", "bridge", "tunnel"].map((scope) =>
        effect(scope, "closure", { scope }),
      ),
      ...[
        "all_lanes_closed",
        "some_lanes_closed",
        "unknown",
        "narrowed",
        "temporary_traffic_signal",
        "intermittent_stops",
        "alternating_one_way",
      ].map((vehicleImpact) => effect(vehicleImpact, "lane_restriction", { vehicleImpact })),
      effect("contraflow", "contraflow"),
      effect("speed", "speed_limit", { limit: { value: 60, unit: "km/h" } }),
      effect("delay", "delay", { delay: { value: 600, unit: "s" } }),
      ...["delays_of_uncertain_duration", "long_delays", "very_long_delays"].map((delayType) =>
        effect(delayType, "delay", { delayType }),
      ),
    ];
    for (const e of effects) {
      for (const event of traffEventsOf(registry, situation({ effects: [e] }), AT)) {
        seen.set(event.type, event.cls);
      }
    }
    expect(seen.get("EQUIPMENT_STATUS_TRAFFIC_LIGHTS_NOT_WORKING")).toBe("EQUIPMENT_STATUS");
    for (const [type, cls] of seen) {
      expect(TRAFF.eventTypes as readonly string[], type).toContain(type);
      expect(classes.has(cls), `${type} has class ${cls}`).toBe(true);
      expect(type.startsWith(`${cls}_`), `${type} has class ${cls}`).toBe(true);
    }
  });
});

describe("TraFF direction and reader compatibility", () => {
  it.each(["LineString", "Point"])(
    "keeps a bidirectional %s bidirectional without compass prose",
    (type) => {
      const xml = situationsToTraff(
        registry,
        [
          situation({
            location: {
              geometry: {
                type,
                coordinates:
                  type === "Point"
                    ? [6.8, 51.2]
                    : [
                        [6.8, 51.2],
                        [6.9, 51.2],
                      ],
              },
              direction: { value: "both", basis: "text", text: "BOTH", compass: "E" },
            },
          }),
        ],
        AT,
      );
      expect(parser.parse(xml).feed.message.location).toMatchObject({
        "@_directionality": "BOTH_DIRECTIONS",
      });
      expect(parser.parse(xml).feed.message.location["@_direction"]).toBeUndefined();
    },
  );

  it.each([
    { value: "unknown", basis: "text", text: "towards the city centre" },
    { value: "unknown", basis: "compass", compass: "W" },
    { value: "unknown", basis: "bearing", bearingDeg: 270 },
    { value: "positive", basis: "road_reference" },
    { value: "negative", basis: "alert_c" },
    { value: "negative", basis: "openlr" },
  ])("does not invent travel order for $basis/$value", (direction) => {
    const record = situation();
    record["location"] = { ...(record["location"] as Rec), direction };
    expect(parser.parse(situationsToTraff(registry, [record], AT)).feed.message).toBeUndefined();
  });

  it("does not widen an effect's explicit unknown direction", () => {
    const record = situation({
      effects: [
        effect("x/closure", "closure", {
          scope: "road",
          direction: { value: "unknown", basis: "text", text: "west carriageway" },
        }),
      ],
    });
    expect(parser.parse(situationsToTraff(registry, [record], AT)).feed.message).toBeUndefined();
  });

  it("serializes fractional and offset timestamps for second-resolution TraFF readers", () => {
    const record = situation({
      provenance: { sourceUpdatedAt: "2026-09-06T11:00:00.123+02:00" },
      freshness: { fetchedAt: "2026-09-06T09:30:00.000Z", expiresAt: "2026-09-07T08:00:00.987Z" },
      validity: {
        status: "active",
        start: "2026-09-06T10:00:00.456+02:00",
        end: "2026-09-07T08:00:00.789Z",
      },
    });
    expect(parser.parse(situationsToTraff(registry, [record], AT)).feed.message).toMatchObject({
      "@_receive_time": "2026-09-06T09:30:00Z",
      "@_update_time": "2026-09-06T09:00:00Z",
      "@_expiration_time": "2026-09-07T08:00:00Z",
      "@_start_time": "2026-09-06T08:00:00Z",
      "@_end_time": "2026-09-07T08:00:00Z",
    });
  });

  it("holds an end past the year 9999 in UTC at the last second a four-digit year has", () => {
    const record = situation({
      validity: {
        status: "active",
        start: "2026-09-06T08:00:00Z",
        end: "9999-12-31T23:59:59-05:00",
      },
    });
    expect(parser.parse(situationsToTraff(registry, [record], AT)).feed.message).toMatchObject({
      "@_expiration_time": "9999-12-31T23:59:59Z",
      "@_end_time": "9999-12-31T23:59:59Z",
    });
  });

  it("writes coordinates within 1e-6 of zero as decimals, not in exponent notation", () => {
    const record = situation({
      location: { geometry: { type: "Point", coordinates: [-1e-7, 5e-324] } },
    });
    expect(
      parser.parse(situationsToTraff(registry, [record], AT)).feed.message.location,
    ).toMatchObject({ at: "+0 -0.0000001" });
  });

  it("leaves out a speed or a queue length TraFF cannot write as a whole number", () => {
    const diagnostics: { code: string; path: string }[] = [];
    const events = traffEventsOf(
      registry,
      situation({
        effects: [
          effect("x/speed", "speed_limit", { limit: { value: 1e21, unit: "km/h" } }),
          effect("x/delay", "delay", { queueLength: { value: -5, unit: "m" } }),
        ],
      }),
      AT,
      (d) => diagnostics.push(d),
    );
    expect(events).toEqual([
      { cls: "CONSTRUCTION", type: "CONSTRUCTION_ROADWORKS" },
      { cls: "RESTRICTION", type: "RESTRICTION_SPEED_LIMIT" },
      { cls: "DELAY", type: "DELAY_DELAY" },
    ]);
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: "field_not_exported", path: "/effects/0/limit" }),
      expect.objectContaining({ code: "field_not_exported", path: "/effects/1/queueLength" }),
    ]);
  });
});

it("does not widen a direction declared only in an effect's partial location", () => {
  const record = situation({
    effects: [
      effect("x/closure", "closure", {
        scope: "road",
        location: { direction: { value: "negative", basis: "alert_c" } },
      }),
    ],
  });
  expect(parser.parse(situationsToTraff(registry, [record], AT)).feed.message).toBeUndefined();
});

it("requires explicit routing eligibility before projecting any part of a crowd report", () => {
  const crowd = situation({ provenance: { origin: "crowd", attribution: { license: "CC0-1.0" } } });
  for (const evidence of [undefined, {}, { routingEligible: false }, { routingEligible: "true" }]) {
    const report = vi.fn();
    const record = { ...crowd, evidence };
    expect(types(record)).toEqual([]);
    expect(situationsToTraff(registry, [record], AT, report)).not.toContain("<message ");
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        code: "crowd_not_routing_eligible",
        scope: "situation",
        disposition: "withheld",
        path: "/evidence/routingEligible",
      }),
    );
  }
  expect(types({ ...crowd, evidence: { routingEligible: true } })).toContain("RESTRICTION_CLOSED");
  expect(types(situation({ evidence: { routingEligible: false } }))).toContain(
    "RESTRICTION_CLOSED",
  );
});

it("gives an open snapshot a checkpoint without changing a supplied expiry or end", () => {
  const open = situation({ validity: { status: "active" } });
  expect(situationsToTraff(registry, [open], AT)).toContain(
    'expiration_time="2026-09-06T11:00:00Z"',
  );
  const short = {
    ...open,
    freshness: { fetchedAt: AT.toISOString(), expiresAt: "2026-09-06T10:02:00Z" },
  };
  expect(situationsToTraff(registry, [short], AT)).toContain(
    'expiration_time="2026-09-06T10:02:00Z"',
  );
});

it("moves that checkpoint on in steps, never less than an hour ahead", () => {
  const open = situation({ validity: { status: "active" } });
  const snapshot = (at: string) => situationsToTraff(registry, [open], new Date(at));
  const first = snapshot("2026-09-06T10:00:01Z");
  expect(first).toContain('expiration_time="2026-09-06T11:15:00Z"');
  expect(snapshot("2026-09-06T10:15:00Z")).toBe(first);
  expect(snapshot("2026-09-06T10:15:01Z")).toContain('expiration_time="2026-09-06T11:30:00Z"');
});
