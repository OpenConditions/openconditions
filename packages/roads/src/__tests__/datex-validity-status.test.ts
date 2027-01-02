import { type Effect, effectStateAt, type Validity } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { parseDatexSituations, parseDatexSnapshot } from "../datex.js";
import { reconcileRoadSnapshots } from "../snapshot.js";
import { type DatexVersion, datexDocument } from "./helpers/datex-records.js";
import { parseEvents } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";

/**
 * Every `ValidityStatusEnum` literal of DATEX II v2.3 (`active`, `suspended`,
 * `definedByValidityTimeSpec`) and v3.7 (adding `planned` and `_extended`),
 * each in a document that validates against that version's official schema.
 */
const FETCHED_AT = "2026-09-18T10:00:00.000Z";
const SOURCE = {
  id: "xx-test-events",
  country: "NL",
  attribution: "test",
  license: "CC0-1.0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
} as const;

function closure(version: DatexVersion, validityStatusXml: string) {
  return datexDocument(version, {
    recordClass: "RoadOrCarriagewayOrLaneManagement",
    validityStatusXml,
    body: `<:operatorActionStatus>implemented</:operatorActionStatus>
      <:complianceOption>mandatory</:complianceOption>
      <:roadOrCarriagewayOrLaneManagementType>roadClosed</:roadOrCarriagewayOrLaneManagementType>`,
  });
}

const v3Status = (value: string, attrs = "") =>
  closure("v3", `<com:validityStatus${attrs}>${value}</com:validityStatus>`);
const v2Status = (value: string) => closure("v2", `<validityStatus>${value}</validityStatus>`);

function draftOf(xml: string, complete = false) {
  const feed = roadFeed({
    id: SOURCE.id,
    ...(complete ? { snapshot: { completeness: "complete" as const } } : {}),
  });
  const { situations } = parseEvents(feed, [Buffer.from(xml)], { fetchedAt: FETCHED_AT });
  expect(situations).toHaveLength(1);
  const draft = situations[0]!;
  const validity = draft["validity"] as Validity;
  const effects = draft["effects"] as Effect[];
  expect(effects.length).toBeGreaterThan(0);
  return {
    validity,
    temporality: draft["temporality"],
    effects,
    states: effects.map((e) => effectStateAt(e, validity, new Date(FETCHED_AT)).state),
  };
}

describe("DATEX validityStatus", () => {
  describe.each([
    ["v2.3", v2Status],
    ["v3.7", v3Status],
  ])("%s", (_version, doc) => {
    it.each(["active", "definedByValidityTimeSpec"])(
      "keeps %s in force within its time specification",
      (status) => {
        const [event] = parseDatexSituations(doc(status), SOURCE);
        expect(event?.status).toBe("active");
        const draft = draftOf(doc(status));
        expect(draft.validity.status).toBe("active");
        expect(draft.effects.flatMap((e) => e.issues ?? [])).toEqual([]);
        expect(draft.states.every((s) => s === "active")).toBe(true);
      },
    );

    it("keeps suspended out of effect whatever its time specification", () => {
      const [event] = parseDatexSituations(doc("suspended"), SOURCE);
      expect(event?.status).toBe("inactive");
      const draft = draftOf(doc("suspended"));
      expect(draft.validity.status).toBe("suspended");
      expect(draft.states.every((s) => s === "unknown")).toBe(true);
      for (const effect of draft.effects) {
        expect(effect.issues).toContainEqual({
          code: "unsupported_status",
          sourcePath: "situationRecord.validity.validityStatus",
          sourceTokens: { validityStatus: "suspended" },
        });
      }
      const snapshot = reconcileRoadSnapshots([parseDatexSnapshot(doc("suspended"), SOURCE)]);
      expect(snapshot.terminalIds).toEqual([`${SOURCE.id}:R1`]);
    });
  });

  it("publishes v3 planned as planned, scheduled and never active", () => {
    const xml = v3Status("planned");
    const [event] = parseDatexSituations(xml, SOURCE);
    expect(event?.situation?.validityStatus).toBe("planned");
    for (const complete of [false, true]) {
      const draft = draftOf(xml, complete);
      expect(draft.validity.status).toBe("planned");
      expect(draft.temporality).toBe("scheduled");
      expect(draft.states.every((s) => s === "unknown")).toBe(true);
      for (const effect of draft.effects) {
        expect(effect.issues).toContainEqual({
          code: "unsupported_status",
          sourcePath: "situationRecord.validity.validityStatus",
          sourceTokens: { validityStatus: "planned" },
        });
      }
    }
    // A planned record is still current source content, not a withdrawal.
    const snapshot = reconcileRoadSnapshots([parseDatexSnapshot(xml, SOURCE)]);
    expect(snapshot.acceptedIds).toEqual([`${SOURCE.id}:R1`]);
    expect(snapshot.terminalIds).toEqual([]);
  });

  it("reports a v3 _extended status as unknown with its extended value", () => {
    const xml = v3Status("_extended", ' _extendedValue="closedForSeason"');
    const draft = draftOf(xml);
    expect(draft.validity.status).toBe("unknown");
    expect(draft.states.every((s) => s === "unknown")).toBe(true);
    for (const effect of draft.effects) {
      expect(effect.issues).toContainEqual({
        code: "unsupported_status",
        sourcePath: "situationRecord.validity.validityStatus",
        sourceTokens: { validityStatus: "_extended", extendedValue: "closedForSeason" },
      });
    }
    const snapshot = reconcileRoadSnapshots([parseDatexSnapshot(xml, SOURCE)]);
    expect(snapshot.acceptedIds).toEqual([`${SOURCE.id}:R1`]);
  });

  // Not schema-valid: an unrecognised literal and a missing mandatory status.
  it.each([
    ["an unrecognised", v3Status("somethingNew"), { validityStatus: "somethingNew" }],
    ["a missing", closure("v3", ""), { validityStatus: null }],
  ])("does not read %s status as active", (_label, xml, sourceTokens) => {
    const draft = draftOf(xml);
    expect(draft.validity.status).toBe("unknown");
    expect(draft.states.every((s) => s === "unknown")).toBe(true);
    for (const effect of draft.effects) {
      expect(effect.issues).toContainEqual({
        code: "unsupported_status",
        sourcePath: "situationRecord.validity.validityStatus",
        sourceTokens,
      });
    }
  });
});
