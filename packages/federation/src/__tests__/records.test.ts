import { federatedSnapshot } from "@openconditions/ingest-framework";
import {
  buildRegistry,
  type FusableObservation,
  fuse,
  fusedObservation,
  landClaim,
  observationId,
  schemaVersions,
  sealRecord,
} from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { describe, expect, it } from "vitest";
import {
  admitFederatedRecord,
  applyRecordFilter,
  type FederatedRecord,
  OUTBOX_CURSOR_START,
  type OutboxEntry,
  outboxEtag,
} from "../index.js";

const registry = buildRegistry(productionModules);
const PEER = "peer.example.net";
const NOW = "2026-10-01T12:00:00Z";
const KEY = "GlQczzclqGJy6D0X9dNq8pSYKRfkCqszpEp5g3ZGlwY";
const EPOCH = "8d1f6a2c-04b7-4e5a-b1c3-7f2e9d60a514";

function sealed(draft: Record<string, unknown>, instanceId = PEER): FederatedRecord {
  const result = sealRecord(registry, draft, { instanceId, revision: 1, recordedAt: NOW });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.value as unknown as FederatedRecord;
}

const point = { type: "Point", coordinates: [4.9, 52.37] };
const location = { geometry: point, extent: "point", geometryOrigin: "source", fuzziness: "exact" };

function feedClosure(license = "CC0-1.0") {
  return sealed({
    id: "oc:situation:nl-ndw-events:SIT-1",
    class: "situation",
    kind: "closure",
    type: "closure",
    temporality: "live",
    location,
    provenance: {
      origin: "feed",
      sourceId: "nl-ndw-events",
      sourceFormat: "datex2",
      accessMode: "bulk",
      recordId: "SIT-1",
      sourceUpdatedAt: "2026-10-01T11:00:00Z",
      attribution: { provider: "NDW", license },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: "2026-10-01T11:01:00Z" },
    extras: { situationRecordExtension: "x" },
    planned: false,
    certainty: "observed",
    severity: { label: "major", source: "declared", declaredRaw: "high" },
    validity: { status: "active", start: "2026-10-01T10:00:00Z" },
    effects: [],
    details: { kind: "closure", v: 1 },
  });
}

function crowdAccident(evidence?: string) {
  const landed = landClaim(
    registry,
    {
      claim: {
        v: 1,
        claimClass: "situation",
        kind: "incident",
        type: "accident",
        geometry: point,
        fuzziness: "exact",
        reportedAt: "2026-10-01T11:58:00Z",
        nonce: "records-nonce-00000001",
      },
      keyId: KEY,
    },
    { instanceId: PEER, now: NOW, attribution: { provider: PEER, license: "CC0-1.0" } },
  );
  if (!landed.ok) throw new Error(JSON.stringify(landed.issues));
  const record = sealed(landed.draft);
  return evidence === undefined
    ? record
    : ({
        ...record,
        evidence: {
          state: evidence,
          confidenceScore: 0.6,
          routingEligible: false,
          corroborations: 1,
        },
      } as FederatedRecord);
}

function evseReading(instant: string) {
  const draft = {
    class: "observation",
    kind: "observation",
    property: "charging.evse_status",
    temporality: "live",
    location,
    provenance: {
      origin: "feed",
      sourceId: "de-bw-ocpdb",
      sourceFormat: "ocpi",
      accessMode: "bulk",
      recordId: "x",
      attribution: { provider: "MobiData BW", license: "CC-BY-4.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: NOW },
    subject: { kind: "feature", featureId: "oc:feature:de-bw-ocpdb:1", componentKey: "1" },
    result: { type: "category", value: "available", vocabulary: "evse_status" },
    phenomenonTime: { instant },
    aggregation: "instantaneous",
  };
  return sealed({ id: observationId("de-bw-ocpdb", draft as never), ...draft });
}

const entry = (record: FederatedRecord, seq: number): OutboxEntry => ({
  seq,
  txid: "1000",
  sourceId: record.provenance.sourceId,
  sourceEpoch: EPOCH,
  version: seq,
  ordinal: 0,
  position: 1000 + seq,
  operation: "create",
  recordClass: record.class,
  recordId: record.id,
  canonicalId: null,
  kind: record.kind,
  domain: record.domain,
  createdAt: NOW,
  record,
});

describe("what the outbox carries", () => {
  it("strips the reporter, and the extras unless the source federates them", () => {
    const crowd = federatedSnapshot(crowdAccident(), { federateExtras: false })!;
    expect(crowd.provenance.reporter).toBeUndefined();
    expect(federatedSnapshot(feedClosure(), { federateExtras: false })!.extras).toBeUndefined();
    expect(federatedSnapshot(feedClosure(), { federateExtras: true })!.extras).toEqual({
      situationRecordExtension: "x",
    });
  });

  it("never carries an on-demand answer or a fused row", () => {
    const onDemand = {
      ...feedClosure(),
      provenance: { ...feedClosure().provenance, accessMode: "on_demand" },
    } as FederatedRecord;
    expect(federatedSnapshot(onDemand, { federateExtras: false })).toBeUndefined();
    const status = evseReading("2026-10-01T11:00:00Z");
    const fusion = fuse(
      registry,
      "charging.evse_status",
      [
        {
          observation: status as unknown as FusableObservation,
          sourceTier: "aggregator",
          stale: false,
        },
      ],
      NOW,
    )!;
    const fused = fusedObservation(registry, fusion, {
      subject: { kind: "feature", featureId: "oc:feature:local:c", componentKey: "1" },
      location: location as never,
      instanceId: "local",
      now: NOW,
    });
    expect(fused.ok).toBe(true);
    if (!fused.ok) return;
    const fusedRecord = sealed(fused.value, "local");
    expect(federatedSnapshot(fusedRecord, { federateExtras: false })).toBeUndefined();
  });
});

describe("the subscriber filter on records", () => {
  const entries = [
    entry(feedClosure(), 1),
    entry(crowdAccident("self_reported"), 2),
    entry(crowdAccident("corroborated"), 3),
  ];
  const ids = (filter: Parameters<typeof applyRecordFilter>[1]) =>
    applyRecordFilter(entries, filter, NOW).map((e) => e.seq);

  it("passes corroborated crowd records by default, and self-reported ones on request", () => {
    expect(ids(undefined)).toEqual([1, 3]);
    expect(ids({ minEvidenceTier: "self_reported" })).toEqual([1, 2, 3]);
  });

  it("does not identify withdrawn crowd reports without proof of a prior match", () => {
    const turned = ["negated", "expired"].map((state, i) => ({
      ...entry(crowdAccident(state), 10 + i),
      operation: "update" as const,
    }));
    expect(applyRecordFilter(turned, undefined, NOW)).toEqual([]);
    expect(applyRecordFilter(turned, { minEvidenceTier: "externally_resolved" }, NOW)).toEqual([]);
    expect(applyRecordFilter(turned, { kinds: ["closure"] }, NOW)).toEqual([]);
  });

  it("filters by class, kind and domain, from the journal's columns", () => {
    expect(ids({ kinds: ["closure"] })).toEqual([1]);
    expect(ids({ classes: ["observation"] })).toEqual([]);
    expect(ids({ domains: ["roads"] })).toEqual([1, 3]);
    expect(ids({ domains: ["hazards"] })).toEqual([]);
  });

  it("drops share-alike records whatever the filter, and strips reporters", () => {
    const shareAlike = entry(feedClosure("CC-BY-SA-4.0"), 4);
    expect(applyRecordFilter([shareAlike], undefined, NOW)).toEqual([]);
    expect(applyRecordFilter([shareAlike], { minEvidenceTier: "self_reported" }, NOW)).toEqual([]);
    const withReporter = entry(crowdAccident("corroborated"), 5);
    const [out] = applyRecordFilter([withReporter], undefined, NOW);
    expect(out!.record!.provenance.reporter).toBeUndefined();
  });

  it("keeps ETag filter keys canonical while preserving the order of array values", () => {
    const tag = (kinds: string[]) =>
      outboxEtag("1000.1", "epoch", OUTBOX_CURSOR_START, 10, { maxAgeSec: 60, kinds });
    expect(tag(["incident", "closure"])).toBe('"1000.1-8fcf24ebee17fc2f"');
    expect(tag(["closure", "incident"])).toBe('"1000.1-e1d9509ac3923e29"');
  });

  it("changes the ETag when the only situation ages out at the same scanned cursor", () => {
    const filter = { maxAgeSec: 60 };
    const tag = (now: string, count: number) => {
      const orderedItems = applyRecordFilter([entries[0]!], filter, now);
      expect(orderedItems).toHaveLength(count);
      const body = Buffer.from(JSON.stringify({ highWaterMark: "1000.1", orderedItems }));
      return outboxEtag("1000.1", "epoch", OUTBOX_CURSOR_START, 10, filter, undefined, body);
    };
    const before = tag("2026-10-01T11:00:59Z", 1);
    const after = tag("2026-10-01T11:01:01Z", 0);
    expect(after).not.toBe(before);
    expect(tag("2026-10-01T11:01:02Z", 0)).toBe(after);
  });

  it("filters by age and box, and requires prior facts for a retraction", () => {
    expect(ids({ maxAgeSec: 1800 })).toEqual([3]);
    expect(ids({ bbox: [5, 52, 6, 53] })).toEqual([]);
    const retraction: OutboxEntry = {
      ...entries[0]!,
      seq: 9,
      operation: "delete",
      record: undefined,
      tombstone: true,
      reason: "withdrawn",
    };
    expect(applyRecordFilter([retraction], { kinds: ["alert"] }, NOW)).toEqual([]);
  });
});

describe("receiving a peer's record", () => {
  const peerVersions = schemaVersions(registry);
  const sender = { peerInstanceId: PEER, peerVersions };

  it("keeps the record as its peer has it, and takes none the peer was given", () => {
    const closure = feedClosure();
    const passedOn = (originChain: unknown) =>
      admitFederatedRecord(registry, sender, {
        ...closure,
        provenance: { ...closure.provenance, originChain },
      });
    const own = { admitted: true, record: closure, stripped: [] };
    expect(admitFederatedRecord(registry, sender, closure)).toEqual(own);
    expect(passedOn([])).toEqual(own);
    for (const chain of [[{ instanceId: "other.example", receivedAt: NOW }], "other.example"])
      expect(passedOn(chain)).toMatchObject({
        admitted: false,
        issues: [{ path: ["provenance", "originChain"], code: "relayed" }],
      });
  });

  it("never keeps a reporter's key, even when a peer sent one", () => {
    const sent = crowdAccident("corroborated");
    expect(sent.provenance.reporter).toBeDefined();
    const admitted = admitFederatedRecord(registry, sender, sent);
    expect(admitted.admitted).toBe(true);
    if (admitted.admitted) expect(admitted.record["provenance"]).not.toHaveProperty("reporter");
  });

  it("refuses a record without provenance", () => {
    expect(
      admitFederatedRecord(registry, sender, { ...feedClosure(), provenance: null }),
    ).toMatchObject({
      admitted: false,
      issues: [{ path: ["provenance"], code: "invalid_type", message: "provenance is missing" }],
    });
  });

  it("refuses another instance's record, an on-demand answer, and a non-object", () => {
    expect(
      admitFederatedRecord(registry, { ...sender, peerInstanceId: "other.example" }, feedClosure()),
    ).toMatchObject({
      admitted: false,
      issues: [{ code: "relayed" }],
    });
    const onDemand = {
      ...feedClosure(),
      provenance: { ...feedClosure().provenance, accessMode: "on_demand" },
    };
    expect(admitFederatedRecord(registry, sender, onDemand)).toMatchObject({
      admitted: false,
      issues: [{ code: "never_federated" }],
    });
    expect(admitFederatedRecord(registry, sender, "x")).toMatchObject({ admitted: false });
  });

  it("skips a kind this instance does not run, and accepts a newer minor's extra fields", () => {
    const peerAhead = peerVersions.map((v) =>
      v.startsWith("situation/closure@") ? "situation/closure@1.4" : v,
    );
    const extended = {
      ...feedClosure(),
      details: { kind: "closure", v: 1, detourSigned: true },
    };
    const admitted = admitFederatedRecord(
      registry,
      { ...sender, peerVersions: peerAhead },
      extended,
    );
    expect(admitted).toMatchObject({ admitted: true, stripped: ["details.detourSigned"] });
    expect(
      admitFederatedRecord(registry, sender, { ...feedClosure(), kind: "volcano_eruption" }),
    ).toEqual({ admitted: false, skipped: "situation/volcano_eruption is not registered here" });
  });
});
