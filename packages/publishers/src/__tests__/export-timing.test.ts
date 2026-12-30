import { productionRegistry } from "@openconditions/model-registry";
import { XMLParser } from "fast-xml-parser";
import { describe, expect, it, vi } from "vitest";
import type { ExportDiagnostic } from "../export-diagnostics.js";
import { datexRecordsOf, situationsToDatex } from "../situation-datex.js";
import { effectStatesAt, nextEffectTransition } from "../situation-geojson.js";
import { situationsToTraff } from "../situation-traff.js";

type Rec = Record<string, unknown>;
const registry = productionRegistry();
const at = new Date("2026-10-24T10:00:00Z");
const parent = { status: "active", start: "2026-10-24T00:00:00Z", end: "2026-10-27T00:00:00Z" };
const window = { status: "planned", start: "2026-10-25T10:00:00Z", end: "2026-10-25T11:00:00Z" };
const effect = (over: Rec = {}): Rec => ({
  id: "closure",
  kind: "closure",
  v: 1,
  scope: "road",
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
  ...over,
});
const situation = (over: Rec = {}): Rec => ({
  id: "timing",
  kind: "closure",
  type: "closure",
  subtype: "full",
  validity: parent,
  effects: [effect()],
  location: { geometry: { type: "Point", coordinates: [7, 52] } },
  provenance: {},
  freshness: { fetchedAt: at.toISOString() },
  ...over,
});
const parser = new XMLParser({
  ignoreAttributes: false,
  isArray: (name) => name === "message" || name === "event",
});
const messages = (s: Rec) => parser.parse(situationsToTraff(registry, [s], at)).feed.message ?? [];

it("evaluates inherited phase validity and explicit overrides for GeoJSON transitions", () => {
  const phaseStart = "2026-10-24T10:00:15Z";
  const s = situation({
    effects: [],
    details: {
      phases: [
        {
          validity: { ...parent, start: phaseStart },
          effects: [effect(), effect({ id: "override", validity: parent })],
        },
      ],
    },
  });
  expect(effectStatesAt(s, at)).toEqual({
    closure: { state: "scheduled", nextTransitionAt: phaseStart },
    override: { state: "active", nextTransitionAt: "2026-10-27T00:00:00.000Z" },
  });
  expect(nextEffectTransition([s], at)).toBe(phaseStart);
});

it("chooses the earliest transition by instant and retains its offset", () => {
  const scheduled = (start: string) => situation({ validity: { ...parent, start } });
  const early = "2026-10-24T12:00:15+02:00";
  const later = "2026-10-24T10:00:45Z";
  expect(nextEffectTransition([scheduled(later), scheduled(early)], at)).toBe(early);
  expect(
    nextEffectTransition(
      [scheduled("2026-10-24T10:00:15.500Z"), scheduled("2026-10-24T10:00:15Z")],
      at,
    ),
  ).toBe("2026-10-24T10:00:15Z");
  expect(nextEffectTransition([situation({ effects: [] })], at)).toBeNull();
});

it("limits cache lookups without truncating later GeoJSON transitions", () => {
  const start = "2026-11-02T12:00:00+02:00";
  const s = situation({
    validity: {
      status: "active",
      exceptions: [{ scheduleTimezone: "UTC", startDate: "2026-11-03" }],
    },
    effects: [
      effect(),
      effect({ id: "future", validity: { status: "active", start } }),
      effect({ id: "ending", validity: { status: "active", end: "2026-11-04T00:00:00Z" } }),
    ],
  });
  expect(nextEffectTransition([s], at, Date.parse(start) - 1)).toBeNull();
  expect(nextEffectTransition([s], at, Date.parse(start))).toBe(start);
  expect(nextEffectTransition([s], at)).toBe(start);
  expect(effectStatesAt(s, at)).toEqual({
    closure: { state: "active", nextTransitionAt: "2026-11-03T00:00:00.000Z" },
    future: { state: "scheduled", nextTransitionAt: start },
    ending: { state: "active", nextTransitionAt: "2026-11-04T00:00:00.000Z" },
  });
});

it("gives a future same-place closure its own exact interval without a broad nature closure", () => {
  const out = messages(situation({ effects: [effect({ validity: window })] }));
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({
    "@_id": "timing#closure",
    "@_start_time": window.start,
    "@_end_time": window.end,
  });
});
it.each(["traff", "datex"] as const)("uses phase fallback validity in %s", (format) => {
  const s = situation({
    effects: [],
    details: { phases: [{ id: "phase", validity: window, effects: [effect()] }] },
  });
  if (format === "traff")
    expect(messages(s)[0]).toMatchObject({
      "@_start_time": window.start,
      "@_end_time": window.end,
    });
  else
    expect(datexRecordsOf(s, at)[0]).toMatchObject({
      "sit:validity": {
        "com:validityTimeSpecification": {
          "com:overallStartTime": window.start,
          "com:overallEndTime": window.end,
        },
      },
    });
});
it("keeps same-interval conflicts withheld after splitting and uses order-independent group IDs", () => {
  const speeds = [60, 80].map((value) =>
    effect({
      id: `speed-${value}`,
      kind: "speed_limit",
      limit: { value, unit: "km/h" },
      validity: window,
    }),
  );
  for (const effects of [speeds, [...speeds].reverse()])
    expect(messages(situation({ kind: "no_mapping", type: "no_mapping", effects }))).toEqual([]);
  const compatible = [effect({ id: "b", validity: window }), effect({ id: "a", validity: window })];
  const grouped = messages(situation({ effects: compatible }));
  expect(grouped).toMatchObject([{ "@_id": "timing#a" }]);
  expect(grouped).toEqual(messages(situation({ effects: [...compatible].reverse() })));
});
it.each(["traff", "datex"] as const)(
  "does not resurrect an ended matching nature in %s",
  (format) => {
    const s = situation({
      effects: [effect({ validity: { status: "active", end: "2026-10-24T09:00:00Z" } })],
    });
    expect(format === "traff" ? messages(s) : datexRecordsOf(s, at)).toEqual([]);
  },
);

const berlin = { geometry: { type: "Point", coordinates: [13.4, 52.5] } };
it.each(["active", "suspended"])(
  "exports an open %s period without searching for its end",
  (status) => {
    const period = {
      startDate: "2026-10-01",
      startTime: "08:00",
      scheduleTimezone: "Europe/Berlin",
      repeatFrequency: "P1D",
      duration: "PT25H",
    };
    const validity = { status, start: "2026-10-01T06:00:00Z", periods: [period] };
    const conversions = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    try {
      const xml = situationsToDatex([situation({ location: berlin, validity })], at);
      expect(xml).toContain("<com:startOfPeriod>2026-10-01T06:00:00.000Z</com:startOfPeriod>");
      expect(conversions.mock.calls.length).toBeLessThan(32);
    } finally {
      conversions.mockRestore();
    }
  },
);

const weekly = { repeatFrequency: "P1W", byDay: ["MO"], scheduleTimezone: "Europe/Berlin" };
const timed = { ...weekly, startTime: "08:00", endTime: "12:00", duration: "PT4H" };

it.each([
  { ...timed, startTime: "25:61", endTime: "29:61" },
  { ...timed, startTime: "08:00:60" },
  { ...timed, endTime: "12:00:99" },
  { ...weekly, endDate: "2026-99-99" },
  { ...weekly, endDate: "2026-02-29" },
  { ...weekly, startDate: "2026-04-31" },
  { ...weekly, endDate: "9999-12-31" },
])("withholds invalid DATEX periods without aborting a batch (%j)", (period) => {
  const invalid = situation({
    id: "invalid",
    location: berlin,
    validity: { ...parent, periods: [period] },
  });
  const diagnostics: ExportDiagnostic[] = [];
  expect(datexRecordsOf(invalid, at, (d) => diagnostics.push(d))).toEqual([]);
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ code: "unsupported_timing", path: "/validity/periods" }),
  );
  const xml = situationsToDatex([invalid, situation()], at);
  expect(xml).not.toContain('id="invalid"');
  expect(xml).toContain('id="timing"');
});

it("ends an all-day weekly DATEX period after its inclusive last local date", () => {
  const validity = { ...parent, periods: [{ ...weekly, endDate: "2026-10-26" }] };
  expect(datexRecordsOf(situation({ location: berlin, validity }), at)).toMatchObject([
    {
      "sit:validity": {
        "com:validityTimeSpecification": {
          "com:validPeriod": [{ "com:endOfPeriod": "2026-10-26T23:00:00.000Z" }],
        },
      },
    },
  ]);
});

it("checks inherited recurrence only where the effect uses it", () => {
  const validity = { ...parent, periods: [timed] };
  const speed = effect({
    kind: "speed_limit",
    id: "speed",
    limit: { value: 40, unit: "km/h" },
    location: { geometry: { type: "Point", coordinates: [-0.1, 51.5] } },
  });
  const phased = (phase: Rec) =>
    situation({
      validity,
      location: berlin,
      details: { phases: [{ ...phase, effects: [speed] }] },
    });
  expect(datexRecordsOf(phased({}), at)).toEqual([]);
  expect(datexRecordsOf(phased({ validity }), at)).toEqual([]);
  const records = datexRecordsOf(phased({ validity: parent }), at);
  expect(records).toHaveLength(2);
  expect(JSON.stringify(records[0])).toContain("com:validPeriod");
  expect(JSON.stringify(records[1])).not.toContain("com:validPeriod");
});

it("retains a redundant start-only period on a delay only when the overall bound covers it", () => {
  const validity = { status: "active", start: "2026-10-24T10:00:00.123Z" };
  const project = (startTime: string) => {
    const period = {
      startDate: "2026-10-24",
      startTime,
      scheduleTimezone: "Europe/Berlin",
      repeatFrequency: "P1D",
      duration: "PT25H",
    };
    const delay = effect({
      kind: "delay",
      id: "delay",
      delay: { value: 300, unit: "s" },
      validity: { ...validity, periods: [period] },
    });
    return datexRecordsOf(
      situation({ location: berlin, validity, effects: [effect(), delay] }),
      at,
    );
  };
  expect(JSON.stringify(project("12:00:00"))).toContain('"sit:delayTimeValue":300');
  expect(JSON.stringify(project("12:00:01"))).not.toContain("sit:delayTimeValue");
});

it.each(["periods", "exceptions"])("attaches a delay only when DATEX %s match", (field) => {
  const validity = { ...parent, [field]: [timed] };
  const delay = effect({ id: "delay", kind: "delay", delay: { value: 300, unit: "s" }, validity });
  const diagnostics: ExportDiagnostic[] = [];
  const base = { location: berlin, effects: [effect(), delay] };
  const mismatch = datexRecordsOf(situation(base), at, (d) => diagnostics.push(d));
  expect(mismatch).toHaveLength(1);
  expect(JSON.stringify(mismatch)).not.toContain("sit:delayTimeValue");
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      code: "field_not_exported",
      effectId: "delay",
      path: "/effects/1/delay",
    }),
  );
  const matching = {
    ...parent,
    start: "2026-10-24T02:00:00+02:00",
    [field]: [{ duration: "PT4H", ...weekly, startTime: "08:00", endTime: "12:00" }],
  };
  expect(datexRecordsOf(situation({ ...base, validity: matching }), at)).toMatchObject([
    { "sit:impact": { "sit:delays": { "sit:delayTimeValue": 300 } } },
  ]);
});

it.each(["sidewalk", "cycleway", "facility", "rest_area", "junction"])(
  "does not widen a %s closure through the effect or its classification",
  (scope) => {
    const s = situation({ effects: [effect({ scope })] });
    expect(datexRecordsOf(s, at)).toEqual([]);
    expect(messages(s)).toEqual([]);
  },
);

it.each([
  ["all_lanes_open_shift_left", "RESTRICTION_RESTRICTIONS"],
  ["all_lanes_open_shift_right", "RESTRICTION_RESTRICTIONS"],
  ["flagging", "RESTRICTION_RESTRICTIONS"],
  ["alternating_one_way", "RESTRICTION_SINGLE_ALTERNATE_LINE_TRAFFIC"],
  ["temporary_traffic_signal", "CONSTRUCTION_TEMP_TRAFFIC_LIGHT"],
  ["narrowed", "RESTRICTION_NARROW_LANES"],
  ["unknown", "RESTRICTION_RESTRICTIONS"],
])("reports %s lane management without claiming a lane is closed", (vehicleImpact, traffType) => {
  const s = situation({
    subtype: "lane",
    effects: [effect({ kind: "lane_restriction", vehicleImpact })],
  });
  expect(datexRecordsOf(s, at)).toMatchObject([
    { "sit:roadOrCarriagewayOrLaneManagementType": "other" },
  ]);
  expect(messages(s)).toMatchObject([{ events: { event: [{ "@_type": traffType }] } }]);
});

it("keeps intermittent stops on their own interval in both XML formats without closing the road", () => {
  const s = situation({
    kind: "roadworks",
    type: "works",
    subtype: undefined,
    effects: [
      effect({ id: "speed", kind: "speed_limit", limit: { value: 50, unit: "km/h" } }),
      effect({
        id: "stops",
        kind: "lane_restriction",
        vehicleImpact: "intermittent_stops",
        validity: window,
      }),
    ],
  });
  expect(messages(s)).toMatchObject([
    {
      "@_id": "timing",
      "@_start_time": parent.start,
      "@_end_time": parent.end,
      events: {
        event: [
          { "@_type": "CONSTRUCTION_ROADWORKS" },
          { "@_type": "RESTRICTION_SPEED_LIMIT", "@_speed": "50" },
        ],
      },
    },
    {
      "@_id": "timing#stops",
      "@_start_time": window.start,
      "@_end_time": window.end,
      events: { event: [{ "@_type": "RESTRICTION_INTERMITTENT_CLOSURES" }] },
    },
  ]);
  expect(datexRecordsOf(s, at)).toContainEqual(
    expect.objectContaining({
      "sit:roadOrCarriagewayOrLaneManagementType": "intermittentShortTermClosures",
      "sit:validity": expect.objectContaining({
        "com:validityTimeSpecification": expect.objectContaining({
          "com:overallStartTime": window.start,
          "com:overallEndTime": window.end,
        }),
      }),
    }),
  );
  const after = situationsToTraff(registry, [s], new Date("2026-10-25T12:00:00Z"));
  expect(after).toContain("RESTRICTION_SPEED_LIMIT");
  expect(after).not.toContain("CLOSED");
  expect(after).not.toContain("INTERMITTENT");
});

it("keeps literal TraFF IDs apart from split IDs across polls and XML whitespace normalization", () => {
  const base = situation({ id: "X", effects: [effect(), effect({ id: "b", validity: window })] });
  const raw = ["X#b", "X%23b", "X\tb", "X b"].map((id) => situation({ id }));
  const ids = (batch: Rec[]) =>
    parser.parse(situationsToTraff(registry, batch, at)).feed.message.map((m: Rec) => m["@_id"]);
  expect(ids([base])).toEqual(["X", "X#b"]);
  expect(ids(raw)).toEqual(["X%23b", "X%2523b", "X%09b", "X b"]);
  expect(ids([base, ...raw])).toEqual(["X", "X#b", "X%23b", "X%2523b", "X%09b", "X b"]);
  expect(
    ids([situation({ id: "X#b", effects: [effect({ id: "c#d", validity: window })] })]),
  ).toEqual(["X%23b#c%23d"]);
});

const schedules = [
  { scheduleTimezone: "Europe/Berlin", startTime: "20:00", duration: "PT9H", byDay: ["SA", "SU"] },
  { scheduleTimezone: "America/New_York", startTime: "01:30", duration: "PT2H", byDay: ["SU"] },
];
describe.each(["traff", "datex"] as const)("%s unsupported timing", (format) => {
  for (const field of ["periods", "exceptions"] as const) {
    it.each(schedules)(
      `refuses ${field} including overnight/DST schedules without flattening ($scheduleTimezone)`,
      (schedule) => {
        for (const context of ["root", "effect", "phase"]) {
          const validity = { ...parent, [field]: [schedule] };
          const s =
            context === "root"
              ? situation({ validity })
              : context === "effect"
                ? situation({ effects: [effect({ validity })] })
                : situation({
                    effects: [],
                    details: { phases: [{ validity, effects: [effect()] }] },
                  });
          const diagnostics: ExportDiagnostic[] = [];
          const output =
            format === "traff"
              ? situationsToTraff(registry, [s], at, (d) => diagnostics.push(d))
              : datexRecordsOf(s, at, (d) => diagnostics.push(d));
          expect(
            format === "traff"
              ? String(output).includes("<message ")
              : (output as Rec[]).length > 0,
          ).toBe(false);
          const base =
            context === "root"
              ? "/validity"
              : context === "effect"
                ? "/effects/0/validity"
                : "/details/phases/0/validity";
          expect(diagnostics).toContainEqual(
            expect.objectContaining({
              code: "unsupported_timing",
              scope: "situation",
              disposition: "withheld",
              path: `${base}/${field}`,
            }),
          );
          const plain =
            format === "traff" ? situationsToTraff(registry, [s], at) : datexRecordsOf(s, at);
          expect(output).toEqual(plain);
        }
      },
    );
  }
});
it("does not attach an ended, future, own-place or differently-windowed delay to a DATEX leading record", () => {
  for (const fields of [
    { validity: { status: "active", end: "2026-10-24T09:00:00Z" } },
    { validity: window },
    { location: { geometry: { type: "Point", coordinates: [8, 53] } } },
    { validity: { ...parent, start: "2026-10-24T01:00:00Z" } },
  ]) {
    const diagnostics: ExportDiagnostic[] = [];
    const records = datexRecordsOf(
      situation({
        effects: [
          effect(),
          effect({ id: "delay", kind: "delay", delay: { value: 300, unit: "s" }, ...fields }),
        ],
      }),
      at,
      (d) => diagnostics.push(d),
    );
    expect(JSON.stringify(records)).not.toContain("sit:delayTimeValue");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ effectId: "delay", disposition: "omitted" }),
    );
  }
});

it("keeps equivalent timestamp offsets in the parent interval", () => {
  const same = {
    status: "active",
    start: "2026-10-24T02:00:00+02:00",
    end: "2026-10-27T01:00:00+01:00",
  };
  expect(messages(situation({ effects: [effect({ validity: same })] }))[0]["@_id"]).toBe("timing");
});

it("joins equivalent open intervals in first-seen order while keeping own places separate", () => {
  const validity = { status: "active", start: "2026-10-24T08:00:00Z" };
  const location = { geometry: { type: "Point", coordinates: [8, 53] } };
  const out = messages(
    situation({
      effects: [
        effect({ id: "own", validity, location }),
        effect({ id: "z", validity }),
        effect({ id: "bounded", validity: { ...validity, end: parent.end } }),
        effect({ id: "elsewhere", validity, location }),
        effect({ id: "no-start", validity: { status: "active", end: parent.end } }),
      ],
      details: {
        phases: [
          {
            validity: { status: "active", start: "2026-10-24T10:00:00+02:00" },
            effects: [effect({ id: "a", kind: "delay", delay: { value: 120, unit: "s" } })],
          },
        ],
      },
    }),
  );
  expect(out).toMatchObject([
    { "@_id": "timing#own", location: { at: "+53 +8" } },
    {
      "@_id": "timing#a",
      location: { at: "+52 +7" },
      events: { event: [{ "@_q_duration": "0:02" }, { "@_type": "RESTRICTION_CLOSED" }] },
    },
    { "@_id": "timing#bounded", "@_end_time": parent.end },
    { "@_id": "timing#elsewhere", location: { at: "+53 +8" } },
    { "@_id": "timing#no-start", "@_end_time": parent.end },
  ]);
});

it.each(["start", "end"])("never groups invalid %s values for TraFF diagnostics", (field) => {
  const validity = { ...window, [field]: "invalid" };
  const effects = ["z", "a"].map((id) =>
    effect({ id, validity, issues: [{ code: "invalid_window" }] }),
  );
  const diagnostics: ExportDiagnostic[] = [];
  const xml = situationsToTraff(registry, [situation({ effects })], at, (d) => diagnostics.push(d));
  expect(xml).not.toContain("<message ");
  expect(diagnostics).toMatchObject([
    { code: "effect_time_unknown", effectId: "z", path: "/effects/0/issues" },
    { code: "effect_time_unknown", effectId: "a", path: "/effects/1/issues" },
  ]);
});

it.each(["traff", "datex"] as const)(
  "reports unknown phase lifecycle at the inherited status path in %s",
  (format) => {
    const diagnostics: ExportDiagnostic[] = [];
    const s = situation({
      effects: [],
      details: { phases: [{ validity: { ...parent, status: "unknown" }, effects: [effect()] }] },
    });
    const out =
      format === "traff"
        ? situationsToTraff(registry, [s], at, (d) => diagnostics.push(d))
        : datexRecordsOf(s, at, (d) => diagnostics.push(d));
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "effect_time_unknown",
        path: "/details/phases/0/validity/status",
      }),
    );
    expect(format === "traff" ? String(out).includes("<message ") : (out as Rec[]).length > 0).toBe(
      false,
    );
  },
);
it("lets an effect override a phase interval explicitly", () => {
  const s = situation({
    effects: [],
    details: { phases: [{ validity: window, effects: [effect({ validity: parent })] }] },
  });
  expect(messages(s)[0]).toMatchObject({
    "@_id": "timing",
    "@_start_time": parent.start,
    "@_end_time": parent.end,
  });
});
it("moves DATEX leading metadata to an own-place effect without a broad root closure", () => {
  const records = datexRecordsOf(
    situation({
      headline: [{ lang: "en", text: "Closed ramp" }],
      severity: { label: "major" },
      effects: [
        effect({
          validity: window,
          location: { geometry: { type: "Point", coordinates: [8, 53] } },
        }),
      ],
    }),
    at,
  );
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    "@_id": "timing#closure",
    "sit:severity": "high",
    "sit:generalPublicComment": expect.anything(),
    "sit:validity": { "com:validityTimeSpecification": { "com:overallStartTime": window.start } },
  });
});
it("keeps a suspended DATEX record but omits an active delay from it", () => {
  const s = situation({
    validity: { ...parent, status: "suspended" },
    effects: [
      effect(),
      effect({ id: "delay", kind: "delay", delay: { value: 300, unit: "s" }, validity: parent }),
    ],
  });
  const records = datexRecordsOf(s, at);
  expect(records[0]).toMatchObject({ "sit:validity": { "com:validityStatus": "suspended" } });
  expect(JSON.stringify(records)).not.toContain("sit:delayTimeValue");
  expect(messages(s)).toEqual([]);
});
it("preserves a matching DATEX delay but refuses conflicting durations", () => {
  const delay = effect({ id: "delay", kind: "delay", delay: { value: 300, unit: "s" } });
  expect(JSON.stringify(datexRecordsOf(situation({ effects: [effect(), delay] }), at))).toContain(
    '"sit:delayTimeValue":300',
  );
  const diagnostics: ExportDiagnostic[] = [];
  const out = datexRecordsOf(
    situation({
      effects: [effect(), delay, { ...delay, id: "other", delay: { value: 600, unit: "s" } }],
    }),
    at,
    (d) => diagnostics.push(d),
  );
  expect(JSON.stringify(out)).not.toContain("sit:delayTimeValue");
  expect(diagnostics.filter((d) => d.code === "conflicting_effects")).toHaveLength(2);
});

it.each(["traff", "datex"] as const)(
  "does not recreate a broad management nature when discriminators differ in %s",
  (format) => {
    for (const classification of [
      {
        kind: "closure",
        type: "closure",
        subtype: "full",
        effect: effect({ scope: "carriageway" }),
      },
      {
        kind: "closure",
        type: "closure",
        subtype: "ramp",
        location: {
          geometry: { type: "Point", coordinates: [7, 52] },
          roads: [{ carriageway: "entry" }],
        },
        effect: effect({ scope: "ramp" }),
      },
      {
        kind: "pass_status",
        type: "pass",
        subtype: "closed",
        effect: effect({ scope: "carriageway" }),
      },
      {
        kind: "restriction",
        type: "speed",
        effect: effect({ kind: "speed_limit", limit: { value: 60, unit: "km/h" } }),
      },
    ]) {
      for (const validity of [window, { status: "active", end: "2026-10-24T09:00:00Z" }]) {
        const s = situation({
          ...classification,
          effects: [{ ...classification.effect, validity }],
        });
        const out = format === "traff" ? messages(s) : datexRecordsOf(s, at);
        expect(out).toHaveLength(validity === window ? 1 : 0);
        if (validity === window) {
          if (format === "traff") expect(out[0]).toHaveProperty("@_start_time", window.start);
          else
            expect(out[0]).toMatchObject({
              "sit:validity": {
                "com:validityTimeSpecification": { "com:overallStartTime": window.start },
              },
            });
        }
      }
    }
  },
);
it("never exports a planned or suspended effect inside its window, or an action not in place, as an active TraFF message", () => {
  for (const status of ["planned", "suspended"]) {
    const s = situation({ effects: [effect({ validity: { ...parent, status } })] });
    expect(messages(s), status).toEqual([]);
  }
  for (const actionStatus of ["requested", "approved", "rejected"]) {
    expect(messages(situation({ effects: [effect({ actionStatus })] })), actionStatus).toEqual([]);
  }
  expect(
    messages(situation({ effects: [effect({ actionStatus: "being_terminated" })] })),
  ).toHaveLength(1);
});
