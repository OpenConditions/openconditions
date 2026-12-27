import { describe, expect, it } from "vitest";
import { generateDeviceKey } from "./device.js";
import { signReport, signSubClaim } from "./sign.js";
import type { ObservationClaim, ReportClaim, SituationClaim, SubClaimBody } from "./types.js";
import { validateReportClaim, validateSubClaimBody } from "./validate.js";

const SITUATION: SituationClaim = {
  v: 1,
  claimClass: "situation",
  kind: "closure",
  type: "closure",
  subtype: "full",
  geometry: { type: "Point", coordinates: [7.0982, 50.7374] },
  fuzziness: "exact",
  severityLevel: 4,
  effects: [
    {
      id: "closure",
      kind: "closure",
      v: 1,
      scope: "road",
      applicability: { kind: "all" },
      compliance: "mandatory",
      normalization: "complete",
    },
  ],
  reportedAt: "2026-07-11T12:34:56Z",
  nonce: "validate-nonce-000001",
};

const VOTE: SubClaimBody = {
  v: 1,
  subject: { class: "situation", id: "crowd:situation-0001" },
  claimType: "confirm",
  reportedAt: "2026-07-11T12:35:00Z",
  nonce: "subclaim-nonce-000001",
};

const claim = (patch: Record<string, unknown>) => ({ ...SITUATION, ...patch }) as ReportClaim;
const vote = (patch: Record<string, unknown>) => ({ ...VOTE, ...patch }) as SubClaimBody;

const OBSERVATION: ObservationClaim = {
  v: 1,
  claimClass: "observation",
  subject: { featureId: "osm:way/1", componentKey: "lane:1" },
  property: "surface",
  result: { value: "gravel" },
  geometry: { type: "Point", coordinates: [7.1, 50.7] },
  reportedAt: "2026-07-11T12:34:56Z",
  nonce: "validate-nonce-000002",
};

describe("wire constraints at signing", () => {
  it.each([
    "2026-07-11T12:00Z",
    "2026-07-11T12:00:00+0200",
    "2026-07-11T24:00:00Z",
    "2026-02-29T12:00:00Z",
  ])("rejects %s on both paths", async (reportedAt) => {
    const key = await generateDeviceKey();
    await expect(signReport(claim({ reportedAt }), key)).rejects.toThrow(/reportedAt/);
    await expect(signSubClaim(vote({ reportedAt }), key)).rejects.toThrow(/reportedAt/);
  });

  it("accepts fractional seconds, a colon offset and leap day", () => {
    const reportedAt = "2028-02-29T12:00:00.123+02:00";
    validateReportClaim(claim({ reportedAt }));
    validateSubClaimBody(vote({ reportedAt }));
  });

  it.each([
    [181, 0],
    [-181, 0],
    [0, 91],
    [0, -91],
  ])("rejects a reporter outside WGS84 at [%i, %i]", (lng, lat) => {
    const geometry = { type: "Point" as const, coordinates: [lng, lat] as [number, number] };
    expect(() => validateReportClaim({ ...OBSERVATION, geometry })).toThrow(/Point/);
    expect(() => validateSubClaimBody(vote({ geometry }))).toThrow(/Point/);
  });

  it("allows altitude and inclusive bounds before landing checks", () => {
    const geometry = {
      type: "Point" as const,
      coordinates: [180, -90, 300] as [number, number, number],
    };
    validateReportClaim({ ...OBSERVATION, geometry });
    validateSubClaimBody(vote({ geometry }));
  });

  it("counts revisioned IDs in UTF-8 bytes and exempts observation references", () => {
    const limit = "é".repeat(256);
    const id = `${limit}a`;
    validateReportClaim({ ...OBSERVATION, subject: { featureId: limit } });
    expect(() => validateReportClaim({ ...OBSERVATION, subject: { featureId: id } })).toThrow(
      /512/,
    );
    for (const kind of ["feature", "situation", "offer"]) {
      validateSubClaimBody(vote({ subject: { class: kind, id: limit } }));
      expect(() => validateSubClaimBody(vote({ subject: { class: kind, id } }))).toThrow(/512/);
    }
    validateSubClaimBody(vote({ subject: { class: "observation", id } }));
  });
});

describe("validateReportClaim", () => {
  it("accepts a situation claim with effects, details and text", () => {
    expect(() =>
      validateReportClaim(
        claim({
          details: { kind: "congestion", v: 1, los: "queuing" },
          text: [{ lang: "de", text: "Stau", machine: true }],
        }),
      ),
    ).not.toThrow();
  });

  it("accepts an observation claim about a feature", () => {
    expect(() => validateReportClaim(OBSERVATION)).not.toThrow();
  });

  it.each([
    { type: "Point", coordinates: [181, 50] },
    { type: "Point", coordinates: [1, 2], extra: 1 },
    { type: "MultiPoint", coordinates: [] },
    { type: "LineString", coordinates: [[1, 2]] },
    {
      type: "MultiLineString",
      coordinates: [
        [
          [1, 2],
          [1, -91],
        ],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 1],
          [0, 0],
        ],
      ],
    },
    {
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [1, 1],
            [1, 0],
            [2, 2],
          ],
        ],
      ],
    },
    {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 1],
          [1, 0],
          [0, 0, 100],
        ],
      ],
    },
    { type: "GeometryCollection", geometries: [] },
    { type: "GeometryCollection", geometries: [{ type: "Point" }] },
    { type: "GeometryCollection", geometries: [{ type: "GeometryCollection", geometries: [] }] },
  ])("rejects malformed situation geometry $type", (geometry) => {
    expect(() => validateReportClaim(claim({ geometry }))).toThrow(/geometry/);
  });

  it("accepts simple geometries in a collection, including closed rings", () => {
    const line = [
      [-180, 90],
      [1, 1],
    ];
    const polygon = [[...line, [2, 1], [-180, 90]]];
    validateReportClaim(
      claim({
        geometry: {
          type: "GeometryCollection",
          geometries: [
            { type: "Point", coordinates: [7, 51, 100] },
            { type: "MultiPoint", coordinates: line },
            { type: "LineString", coordinates: line },
            { type: "MultiLineString", coordinates: [line] },
            { type: "Polygon", coordinates: polygon },
            { type: "MultiPolygon", coordinates: [polygon] },
          ],
        },
      }),
    );
  });

  it("requires the signed claim protocol version 1", () => {
    const { v: _v, ...unversioned } = SITUATION;
    expect(() => validateReportClaim(unversioned as ReportClaim)).toThrow(/claim\.v must be 1/);
    expect(() => validateReportClaim(claim({ v: 2 }))).toThrow(/claim\.v must be 1/);
    expect(() => validateReportClaim(claim({ v: "1" }))).toThrow(/claim\.v must be 1/);
  });

  it("rejects an unknown claim class", () => {
    expect(() => validateReportClaim(claim({ claimClass: "report" }))).toThrow(/claimClass/);
  });

  it("rejects keys a situation claim does not carry", () => {
    expect(() => validateReportClaim(claim({ domain: "roads" }))).toThrow(/"domain"/);
    expect(() => validateReportClaim(claim({ attributes: {} }))).toThrow(/"attributes"/);
  });

  it("rejects an empty kind, type or subtype", () => {
    expect(() => validateReportClaim(claim({ kind: "" }))).toThrow(/claim\.kind/);
    expect(() => validateReportClaim(claim({ type: "" }))).toThrow(/claim\.type/);
    expect(() => validateReportClaim(claim({ subtype: "" }))).toThrow(/claim\.subtype/);
  });

  it("rejects a severity level outside 1..5", () => {
    expect(() => validateReportClaim(claim({ severityLevel: 6 }))).toThrow(/severityLevel/);
  });

  it("rejects empty effects, repeated effect ids and missing common effect fields", () => {
    const effect = SITUATION.effects?.[0];
    expect(() => validateReportClaim(claim({ effects: [] }))).toThrow(/effects/);
    expect(() => validateReportClaim(claim({ effects: [effect, effect] }))).toThrow(/repeats/);
    expect(() =>
      validateReportClaim(claim({ effects: [{ ...effect, compliance: undefined }] })),
    ).toThrow(/compliance/);
    expect(() =>
      validateReportClaim(claim({ effects: [{ ...effect, applicability: { kind: "some" } }] })),
    ).toThrow(/applicability/);
  });

  it("rejects non-object details and malformed text", () => {
    expect(() => validateReportClaim(claim({ details: [] }))).toThrow(/details/);
    expect(() => validateReportClaim(claim({ text: [] }))).toThrow(/text/);
    expect(() => validateReportClaim(claim({ text: [{ lang: "de", text: "" }] }))).toThrow(
      /text\[0\]\.text/,
    );
    expect(() =>
      validateReportClaim(claim({ text: [{ lang: "de", text: "x", machine: false }] })),
    ).toThrow(/machine/);
  });

  it("keeps the nonce, instant and I-JSON rules", () => {
    expect(() => validateReportClaim(claim({ nonce: "short" }))).toThrow(/nonce/);
    expect(() => validateReportClaim(claim({ reportedAt: "2026-07-11T12:00:00" }))).toThrow(
      /zone designator/,
    );
    expect(() => validateReportClaim(claim({ details: { x: Number.NaN } }))).toThrow(/non-finite/);
  });
});

describe("validateSubClaimBody", () => {
  it("requires the signed claim protocol version 1", () => {
    const { v: _v, ...unversioned } = VOTE;
    expect(() => validateSubClaimBody(unversioned as SubClaimBody)).toThrow(
      /subClaim\.v must be 1/,
    );
    expect(() => validateSubClaimBody(vote({ v: 0 }))).toThrow(/subClaim\.v must be 1/);
  });

  it("accepts a record reference, including a feature component", () => {
    expect(() => validateSubClaimBody(VOTE)).not.toThrow();
    expect(() =>
      validateSubClaimBody(
        vote({ subject: { class: "feature", id: "osm:way/1", componentKey: "lane:1" } }),
      ),
    ).not.toThrow();
  });

  it("rejects a string subject and unknown record classes", () => {
    expect(() => validateSubClaimBody(vote({ subject: "urn:openconditions:report:x" }))).toThrow(
      /subject must be an object/,
    );
    expect(() => validateSubClaimBody(vote({ subject: { class: "report", id: "x" } }))).toThrow(
      /subject\.class/,
    );
  });

  it("allows a component only on a feature", () => {
    expect(() =>
      validateSubClaimBody(vote({ subject: { class: "situation", id: "x", componentKey: "k" } })),
    ).toThrow(/only allowed on a feature/);
  });

  it("requires a Point geometry and rejects envelope and unknown fields", () => {
    expect(() =>
      validateSubClaimBody(
        vote({
          geometry: {
            type: "LineString",
            coordinates: [
              [0, 0],
              [1, 1],
            ],
          },
        }),
      ),
    ).toThrow(/Point/);
    expect(() => validateSubClaimBody(vote({ signature: "x" }))).toThrow(/envelope field/);
    expect(() => validateSubClaimBody(vote({ extra: 1 }))).toThrow(/"extra"/);
  });
});
