import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { crossValidateAgainstFeeds } from "../evidence/crossValidate.js";
import {
  enrolledKey,
  evidenceOf,
  externalEvidenceCount,
  feedSituationDraft,
  readPosterior,
  registry,
  reporterSnapshot,
  seedCrowdReport,
  seedFederatedFeed,
  seedFeedSituation,
  seedPeerCrowdReport,
} from "./crowd-fixtures.integration.js";

const T_REPORT = "2026-07-12T08:00:00.000Z";
const T_RESOLVE = "2026-07-12T08:10:00.000Z";
const M_PER_DEG = 111_320;
const LON = 8.4;
const LAT = 49;

type Rec = Record<string, unknown>;

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 10 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.report_evidence, conditions.reporter CASCADE`;
});

/** A point `metres` north of the base point. */
function pointNorth(metres = 0): Rec {
  return {
    geometry: { type: "Point", coordinates: [LON, LAT + metres / M_PER_DEG] },
    extent: "point",
    geometryOrigin: "source",
    fuzziness: "exact",
  };
}

/** A local feed's obstruction `metres` north of the base point. */
function seedFeed(local: string, metres = 10, over: Rec = {}): Promise<string> {
  return seedFeedSituation(sql, local, { location: pointNorth(metres), ...over });
}

/** Asserts a crowd report was left unrouted, without external evidence. */
async function expectUnrouted(id: string): Promise<void> {
  const row = await evidenceOf(sql, id);
  expect(row.routing_eligible).toBe(false);
  expect(row.evidence_state).not.toBe("externally_resolved");
  expect(await externalEvidenceCount(sql, id)).toBe(0);
}

describe("crossValidateAgainstFeeds — official cross-validation routing", () => {
  it("routes a crowd report agreeing with a LOCAL feed: externally_resolved + routing + reputation trained", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const feed = await seedFeed("xv-match");

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBe(feed);

    expect(await evidenceOf(sql, id)).toMatchObject({
      evidence_state: "externally_resolved",
      routing_eligible: true,
    });
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 3, beta: 2 });

    // The one external row NAMES the feed record that routed the report:
    // external resolution is the only path to routing, so it must be auditable.
    const official = await sql<{ source_id: string | null; details: Rec }[]>`
      SELECT source_id, details FROM conditions.report_evidence
      WHERE record_id = ${id} AND evidence_kind = 'official_match'`;
    expect(official).toHaveLength(1);
    expect(official[0]!.source_id).toBe("de-autobahn-events");
    expect(official[0]!.details).toEqual({
      source: "official",
      outcome: "confirmed",
      matchedRecord: { class: "situation", id: feed },
    });

    // The feed situation is authoritative and untouched.
    expect(await externalEvidenceCount(sql, feed)).toBe(0);
    expect(await evidenceOf(sql, feed)).toMatchObject({
      evidence_state: null,
      routing_eligible: false,
      tombstone_reason: null,
    });
  }, 30_000);

  it("routes on a feed line whose nearest part is within the match distance", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    const feed = await seedFeed("xv-line", 0, {
      location: {
        geometry: {
          type: "LineString",
          coordinates: [
            [LON, LAT + 200 / M_PER_DEG],
            [LON, LAT + 3000 / M_PER_DEG],
          ],
        },
        extent: "linear",
        geometryOrigin: "source",
        fuzziness: "exact",
      },
    });
    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBe(feed);
  }, 30_000);

  it("does NOT route when the only neighbour is another CROWD report (reputation untouched)", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedCrowdReport(sql, T_REPORT);

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("does NOT route against a peer's keyless CROWD report", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedPeerCrowdReport(sql, "xv-peer-crowd", [LON, LAT], T_REPORT);

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("does NOT route a FLAGGED (disputed) crowd report even when a feed agrees", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await sql`UPDATE conditions.situation SET flagged_at = ${T_REPORT} WHERE id = ${id}`;
    await seedFeed("xv-flagged");

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("does NOT route against a feed beyond the kind's match distance (> 250 m)", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedFeed("xv-far", 270);

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("does NOT route against a feed of a DIFFERENT type", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedFeed("xv-diff-type", 10, { type: "accident" });

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("does NOT route against a feed not in effect when the report was made", async () => {
    const { id } = await seedCrowdReport(sql, T_REPORT);
    await seedFeed("xv-not-yet", 10, {
      validity: { status: "active", start: "2026-07-12T08:40:00Z" },
    });
    await seedFeed("xv-ended", 20, {
      validity: { status: "active", start: "2026-07-12T06:00:00Z", end: "2026-07-12T07:30:00Z" },
    });

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
  }, 30_000);

  it("is idempotent: replaying the cross-validation does not double-insert or double-train", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedFeed("xv-idem");

    await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE);
    await crossValidateAgainstFeeds(sql, registry, id, "2026-07-12T08:12:00.000Z");

    expect(await externalEvidenceCount(sql, id)).toBe(1);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 3, beta: 2 });
  }, 30_000);

  it("does NOT route against a FEDERATED feed — only local feeds cross-validate", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    await seedFederatedFeed(sql, "xv-federated", pointNorth(10), T_REPORT);

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 2, beta: 2 });
  }, 30_000);

  it("routes via the LOCAL feed only when both a LOCAL and a FEDERATED feed agree", async () => {
    const { id, reporter } = await seedCrowdReport(sql, T_REPORT);
    const federated = await seedFederatedFeed(sql, "xv-federated-both", pointNorth(5), T_REPORT);
    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBeNull();
    await expectUnrouted(id);

    const local = await seedFeed("xv-local-both", 15);

    expect(await crossValidateAgainstFeeds(sql, registry, id, T_RESOLVE)).toBe(local);
    expect(await evidenceOf(sql, id)).toMatchObject({
      evidence_state: "externally_resolved",
      routing_eligible: true,
    });
    expect(await readPosterior(sql, reporter.keyId)).toEqual({ alpha: 3, beta: 2 });
    expect(await externalEvidenceCount(sql, id)).toBe(1);
    expect(await externalEvidenceCount(sql, federated)).toBe(0);
  }, 30_000);

  it("returns null when the target is itself a FEED situation", async () => {
    const target = await seedFeed("xv-target-feed", 0);
    await seedFeedSituation(sql, "xv-feed-neighbour", {
      location: pointNorth(10),
      provenance: {
        ...(feedSituationDraft("x")["provenance"] as Rec),
        sourceId: "nl-ndw-events",
        recordId: "xv-feed-neighbour",
      },
      id: "oc:situation:nl-ndw-events:xv-feed-neighbour",
    });

    expect(await crossValidateAgainstFeeds(sql, registry, target, T_RESOLVE)).toBeNull();
    expect(await externalEvidenceCount(sql, target)).toBe(0);
  }, 30_000);

  it("returns null for a non-existent situation", async () => {
    expect(
      await crossValidateAgainstFeeds(sql, registry, "oc:situation:nope", T_RESOLVE),
    ).toBeNull();
  }, 30_000);
});

describe("crossValidateAgainstFeeds — allowFederatedTarget (route-without-training)", () => {
  it("routes a peer's crowd report on a LOCAL feed and trains NOBODY", async () => {
    const report = await seedPeerCrowdReport(sql, "xvf-crowd", [LON, LAT], T_REPORT);
    const feed = await seedFeed("xvf-local");
    // A reporter row makes the "trains nobody" snapshot a real comparison.
    await enrolledKey(sql, T_REPORT);

    const before = await reporterSnapshot(sql);
    expect(
      await crossValidateAgainstFeeds(sql, registry, report, T_RESOLVE, {
        allowFederatedTarget: true,
      }),
    ).toBe(feed);

    expect(await evidenceOf(sql, report)).toMatchObject({
      evidence_state: "externally_resolved",
      routing_eligible: true,
    });
    expect(await externalEvidenceCount(sql, report)).toBe(1);
    expect(await externalEvidenceCount(sql, feed)).toBe(0);
    expect(await reporterSnapshot(sql)).toBe(before);
  }, 30_000);

  it("does NOT route a peer's crowd report agreeing only with a FEDERATED feed", async () => {
    const report = await seedPeerCrowdReport(sql, "xvf-vs-fedfeed", [LON, LAT], T_REPORT);
    await seedFederatedFeed(sql, "xvf-fedfeed", pointNorth(10), T_REPORT);

    expect(
      await crossValidateAgainstFeeds(sql, registry, report, T_RESOLVE, {
        allowFederatedTarget: true,
      }),
    ).toBeNull();
    await expectUnrouted(report);
  }, 30_000);

  it("does NOT route a FEDERATED FEED situation as target, even with allowFederatedTarget", async () => {
    const target = await seedFederatedFeed(sql, "xvf-fedfeed-target", pointNorth(0), T_REPORT);
    await seedFeed("xvf-local-for-fedtarget");

    expect(
      await crossValidateAgainstFeeds(sql, registry, target, T_RESOLVE, {
        allowFederatedTarget: true,
      }),
    ).toBeNull();
    expect(await externalEvidenceCount(sql, target)).toBe(0);
  }, 30_000);

  it("does NOT route a keyless crowd report WITHOUT an origin chain, even with allowFederatedTarget", async () => {
    const report = await seedPeerCrowdReport(sql, "xvf-no-chain", [LON, LAT], T_REPORT);
    await sql`
      UPDATE conditions.situation SET record = record #- '{provenance,originChain}'
      WHERE id = ${report}`;
    await seedFeed("xvf-feed-for-nochain");

    expect(
      await crossValidateAgainstFeeds(sql, registry, report, T_RESOLVE, {
        allowFederatedTarget: true,
      }),
    ).toBeNull();
    await expectUnrouted(report);
  }, 30_000);

  it("keeps the STRICT guard by default: a peer's crowd report does not route without allowFederatedTarget", async () => {
    const report = await seedPeerCrowdReport(sql, "xvf-strict", [LON, LAT], T_REPORT);
    await seedFeed("xvf-feed-strict");

    expect(await crossValidateAgainstFeeds(sql, registry, report, T_RESOLVE)).toBeNull();
    await expectUnrouted(report);
  }, 30_000);

  it("is idempotent under allowFederatedTarget: replaying does not double-insert", async () => {
    const report = await seedPeerCrowdReport(sql, "xvf-idem", [LON, LAT], T_REPORT);
    await seedFeed("xvf-feed-idem");
    await enrolledKey(sql, T_REPORT);

    const before = await reporterSnapshot(sql);
    for (const now of [T_RESOLVE, "2026-07-12T08:12:00.000Z"]) {
      await crossValidateAgainstFeeds(sql, registry, report, now, { allowFederatedTarget: true });
    }

    expect(await externalEvidenceCount(sql, report)).toBe(1);
    expect(await evidenceOf(sql, report)).toMatchObject({ routing_eligible: true });
    expect(await reporterSnapshot(sql)).toBe(before);
  }, 30_000);
});
