import { describe, expect, it } from "vitest";
import { FUSION_TIERS, provenanceSchema, SOURCE_TIERS } from "../kernel/provenance.js";

const stored = provenanceSchema("stored");
const draft = provenanceSchema("draft");

const feed = {
  origin: "feed",
  sourceId: "nl-ndw-events",
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId: "SRA-1",
  attribution: { provider: "NDW", license: "CC0-1.0" },
  instanceId: "maps.example.org",
  privacy: { class: "authoritative" },
};
const { instanceId: _instance, ...feedDraft } = feed;

describe("Provenance", () => {
  it("requires the writing instance on stored records and forbids it on drafts", () => {
    expect(stored.safeParse(feed).success).toBe(true);
    expect(stored.safeParse(feedDraft).success).toBe(false);
    expect(draft.safeParse(feedDraft).success).toBe(true);
    expect(draft.safeParse(feed).success).toBe(false);
  });

  it("takes any well-formed source format, and nothing else in its place", () => {
    const format = (sourceFormat: unknown) => stored.safeParse({ ...feed, sourceFormat }).success;
    for (const label of ["datex2", "a-parser-no-one-here-has", "x", "9", "a".repeat(64)]) {
      expect(format(label), label).toBe(true);
    }
    for (const label of [
      ...["", "a".repeat(65), "Datex2", "datex_2", "datex 2", "-datex", "datex-", "a--b"],
      ...["datex2\n", "dätex", "a.b", "a/b", 2, null, undefined],
    ]) {
      expect(format(label), String(label)).toBe(false);
    }
  });

  it("ties the source id to the origin", () => {
    expect(stored.safeParse({ ...feed, sourceId: "maps.example.org" }).success).toBe(false);
    expect(stored.safeParse({ ...feed, origin: "crowd" }).success).toBe(false);
    expect(stored.safeParse({ ...feed, origin: "crowd", sourceId: "crowd" }).success).toBe(true);
    expect(stored.safeParse({ ...feed, sourceId: "@fused" }).success).toBe(false);
    expect(stored.safeParse({ ...feed, origin: "derived", sourceId: "@fused" }).success).toBe(true);
    expect(stored.safeParse({ ...feed, sourceId: "@fused-public" }).success).toBe(false);
    expect(
      stored.safeParse({ ...feed, origin: "derived", sourceId: "@fused-public" }).success,
    ).toBe(true);
    expect(stored.safeParse({ ...feed, origin: "derived", sourceId: "@fusedx" }).success).toBe(
      false,
    );
  });

  it("keeps the informant a publisher names, and refuses an empty or malformed one", () => {
    const informant = {
      type: "police_patrol",
      name: [{ lang: "nl", text: "Politie" }],
      id: "P-12",
      country: "NL",
      reliable: true,
    };
    expect(stored.safeParse({ ...feed, informationSource: informant }).success).toBe(true);
    expect(stored.safeParse({ ...feed, informationSource: {} }).success).toBe(false);
    expect(
      stored.safeParse({ ...feed, informationSource: { ...informant, country: "nl" } }).success,
    ).toBe(false);
    expect(stored.safeParse({ ...feed, informationSource: { type: "policePatrol" } }).success).toBe(
      false,
    );
  });

  it("keeps a raw payload reference as a sha256", () => {
    expect(stored.safeParse({ ...feed, rawRef: { hash: "a".repeat(64) } }).success).toBe(true);
    expect(stored.safeParse({ ...feed, rawRef: { hash: "abc" } }).success).toBe(false);
  });

  it("ranks source tiers before crowd evidence in the default fusion order", () => {
    expect(FUSION_TIERS.slice(0, SOURCE_TIERS.length)).toEqual(SOURCE_TIERS);
    expect(FUSION_TIERS.at(-1)).toBe("crowd_self_reported");
  });
});
