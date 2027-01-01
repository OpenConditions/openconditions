import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { contentHash } from "@openconditions/model";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { fileWriter } from "hyparquet-writer";
import { describe, expect, it } from "vitest";
import {
  type ArchivableRecord,
  archiveBuild,
  pruneRecordArchive,
  publishedRecords,
  readRecordArchive,
  recordArchiveBuffer,
  recordArchiveColumns,
  writeRecordArchive,
} from "../record-archive.js";

const NOW = "2026-10-01T12:00:00Z";
const SECRET_KEY = "SECRET_REPORTER_KEY_ABC123";

function record(
  overrides: Partial<ArchivableRecord> & Record<string, unknown> = {},
): ArchivableRecord {
  return {
    id: "oc:situation:nl-ndw-events:SIT-1",
    class: "situation",
    kind: "closure",
    type: "closure",
    domain: "roads",
    temporality: "live",
    canonicalId: "a".repeat(64),
    revision: 1,
    recordedAt: NOW,
    location: { geometry: { type: "Point", coordinates: [4.9, 52.37] } },
    provenance: {
      origin: "feed",
      sourceId: "nl-ndw-events",
      accessMode: "bulk",
      attribution: { provider: "NDW", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
    },
    freshness: {},
    severity: { label: "major" },
    certainty: "observed",
    validity: { status: "active", start: "2026-10-01T10:00:00Z" },
    headline: [{ lang: "nl", text: "Afgesloten" }],
    ...overrides,
  };
}

const crowd = (state: string, expiresAt = "2026-10-01T13:00:00Z") =>
  record({
    id: "oc:situation:oc.example.org:abc",
    kind: "incident",
    type: "accident",
    provenance: {
      origin: "crowd",
      sourceId: "crowd",
      accessMode: "bulk",
      attribution: { provider: "oc.example.org", license: "CC0-1.0" },
      reporter: { keyId: SECRET_KEY },
      privacy: { class: "crowd_pseudonym" },
    },
    freshness: { expiresAt },
    evidence: { state },
  });

describe("the archive of model records", () => {
  it("starts rewriting withdrawn extras before collecting the rest of the night", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-extras-"));
    try {
      const file = path.join(dir, "night.parquet");
      const rewritten = path.join(dir, "pruned.parquet");
      const ids = Array.from({ length: 2003 }, (_, i) => `oc:situation:nl-ndw-events:${i}`);
      async function* pages() {
        yield ids.map((id, i) => record({ id, ...(i >= 1000 && { extras: { note: i } }) }));
      }
      await writeRecordArchive("situation", pages(), NOW, fileWriter(file), {
        federateExtras: () => true,
        generation: "before",
      });
      let seen = 0;
      let startedAt = 0;
      const changed = await pruneRecordArchive(
        "situation",
        file,
        ({ record: json }, generation) => {
          const { extras, ...rest } = JSON.parse(json);
          expect(generation).toBe("before");
          expect(rest.id).toBe(ids[seen++]);
          if (extras === undefined) return "keep";
          return extras.note === 2001 ? "drop" : rest;
        },
        () => {
          startedAt = seen;
          return fileWriter(rewritten);
        },
      );
      expect(startedAt).toBeLessThan(ids.length);
      expect(seen).toBe(ids.length);
      expect(changed).toBe(1003);
      const result = [];
      for await (const page of readRecordArchive(rewritten)) {
        expect(page.every((r) => r["extras"] === undefined)).toBe(true);
        result.push(...page.map((r) => r["id"]));
      }
      expect(result).toEqual(ids.filter((_, i) => i !== 2001));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes only confirmed features after restore and keeps the partial marker through erasure", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-partial-"));
    try {
      const file = path.join(dir, "night.parquet");
      const rewritten = path.join(dir, "pruned.parquet");
      const feature = (sourceId: string) =>
        record({
          class: "feature",
          kind: "measurement_site",
          lifecycle: "operational",
          id: `oc:feature:${sourceId}:1`,
          provenance: { ...record().provenance, sourceId },
        });
      async function* pages() {
        yield [feature("missing"), feature("back")];
      }
      const recovery = { confirmed: new Set(["back"]), partial: true };
      await writeRecordArchive("feature", pages(), NOW, fileWriter(file), { recovery });
      const rows = [];
      for await (const page of readRecordArchive(file)) rows.push(...page);
      expect(rows.map((row) => row["id"])).toEqual(["oc:feature:back:1"]);
      // A feed outside the approved set does not hold up the build, but
      // its unconfirmed records still cannot enter a complete archive.
      expect(
        publishedRecords("feature", [feature("missing")], NOW, {
          recovery: { ...recovery, partial: false },
        }),
      ).toEqual([]);
      expect(await archiveBuild(file)).toMatchObject({ partial: true });
      expect(
        await pruneRecordArchive(
          "feature",
          file,
          () => "drop",
          () => fileWriter(rewritten),
        ),
      ).toBe(1);
      expect(await archiveBuild(rewritten)).toMatchObject({ builtAt: NOW, partial: true });
      // The crowd has no poll. Its normal evidence and expiry checks still apply.
      expect(
        publishedRecords("situation", [crowd("corroborated"), crowd("pending"), record()], NOW, {
          recovery,
        }),
      ).toMatchObject([{ id: "oc:situation:oc.example.org:abc" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mirrors only what a peer could receive and what is still current", () => {
    const kept = publishedRecords(
      "situation",
      [
        record(),
        record({ id: "ended", validity: { status: "ended", start: "2026-09-30T10:00:00Z" } }),
        record({
          id: "past",
          validity: {
            status: "active",
            start: "2026-09-30T10:00:00Z",
            end: "2026-10-01T11:00:00Z",
          },
        }),
        record({ id: "gone", tombstone: { reason: "withdrawn", at: NOW } }),
        record({
          id: "cached",
          provenance: { ...record().provenance, accessMode: "on_demand" } as never,
        }),
        crowd("self_reported"),
        crowd("corroborated", "2026-10-01T11:59:00Z"),
        crowd("corroborated"),
        record({ id: "oc:feature:x:1", class: "feature" }),
        // A peer's copy is that peer's to federate.
        record({
          id: "copy",
          provenance: {
            ...record().provenance,
            originChain: [{ instanceId: "peer.example.org", viaPeer: "peer.example.org" }],
          } as never,
        }),
      ],
      NOW,
    );
    expect(kept.map((r) => r.id)).toEqual([
      "oc:situation:nl-ndw-events:SIT-1",
      "oc:situation:oc.example.org:abc",
    ]);
    expect(JSON.stringify(kept)).not.toContain(SECRET_KEY);
  });

  it("withholds a source's extras unless the source federates them", async () => {
    const tokens = record({ extras: { situationRecordExtension: "x" } });
    const [plain] = publishedRecords("situation", [tokens], NOW);
    expect(plain).not.toHaveProperty("extras");
    const [shared] = publishedRecords("situation", [tokens], NOW, {
      federateExtras: (sourceId) => sourceId === "nl-ndw-events",
    });
    expect(shared!["extras"]).toEqual({ situationRecordExtension: "x" });
    const buffer = recordArchiveBuffer("situation", [tokens], NOW);
    expect(new TextDecoder().decode(buffer)).not.toContain("situationRecordExtension");
    const decoded = async (bytes: Uint8Array) => {
      const rows = await parquetReadObjects({ file: new Uint8Array(bytes).buffer, utf8: true });
      expect(rows).toHaveLength(1);
      const stored = JSON.parse(rows[0]!["record"] as string);
      expect(stored.id).toBe(tokens.id);
      return stored;
    };
    expect(await decoded(buffer)).not.toHaveProperty("extras");
    const federated = recordArchiveBuffer("situation", [tokens], NOW, {
      federateExtras: (sourceId) => sourceId === "nl-ndw-events",
    });
    expect((await decoded(federated)).extras).toEqual({ situationRecordExtension: "x" });
  });

  it("writes one GeoParquet file per class, with its promoted columns and the record", async () => {
    const buffer = recordArchiveBuffer("situation", [record(), crowd("corroborated")], NOW);
    const file = new Uint8Array(buffer).buffer;
    const metadata = parquetMetadata(file);
    expect(metadata.key_value_metadata?.find((kv) => kv.key === "geo")).toBeDefined();
    const rows = await parquetReadObjects({ file, utf8: true });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: "oc:situation:nl-ndw-events:SIT-1",
      kind: "closure",
      severity: "major",
      validity_status: "active",
      valid_from: "2026-10-01T10:00:00Z",
      headline: "Afgesloten",
    });
    expect(JSON.parse(rows[1]!["record"] as string).provenance.reporter).toBeUndefined();
    expect(new TextDecoder().decode(buffer)).not.toContain(SECRET_KEY);
  });

  it("reads a written file back as the records it holds", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-read-"));
    try {
      const records = Array.from({ length: 1500 }, (_, i) => record({ id: `sit-${i}` }));
      const file = path.join(dir, "archive-situation.parquet");
      await writeFile(file, recordArchiveBuffer("situation", records, NOW));
      const read: Record<string, unknown>[] = [];
      for await (const page of readRecordArchive(file)) read.push(...page);
      expect(read.map((r) => r["id"])).toEqual(records.map((r) => r.id));
      expect(read[0]).toEqual(JSON.parse(JSON.stringify(records[0])));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file whose row groups are larger than an archive's", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-read-"));
    try {
      // A first row group of 1,000 and one of the rest, as no archive is written.
      const records = Array.from({ length: 12_000 }, (_, i) => record({ id: `sit-${i}` }));
      const file = path.join(dir, "archive-situation.parquet");
      await writeFile(file, recordArchiveBuffer("situation", records, NOW));
      await expect(async () => {
        for await (const _ of readRecordArchive(file)) {
          // never reached
        }
      }).rejects.toThrow(/larger than an archive's/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("archives a feature that has no position with an empty geometry", async () => {
    const plough = record({
      id: "oc:feature:us-ia-dot:plow-1",
      class: "feature",
      kind: "service_vehicle",
      type: "snowplow",
      domain: "vehicles",
      temporality: "static",
      lifecycle: "operational",
      location: { geometry: null },
    });
    const buffer = recordArchiveBuffer("feature", [plough], NOW);
    const file = new Uint8Array(buffer).buffer;
    const [row] = await parquetReadObjects({ file, utf8: true });
    expect(row).toMatchObject({ id: "oc:feature:us-ia-dot:plow-1", lifecycle: "operational" });
    expect(row!["geometry"]).toBeNull();
  });

  it("promotes each class's own columns", () => {
    const names = (cls: "situation" | "feature" | "observation" | "offer") =>
      recordArchiveColumns(cls).map((c) => c.name);
    expect(names("observation")).toEqual(
      expect.arrayContaining([
        "property",
        "subject_key",
        "value_num",
        "currency",
        "phenomenon_start",
      ]),
    );
    expect(names("offer")).toEqual(expect.arrayContaining(["subject_id", "valid_to"]));
    expect(names("feature")).toEqual(expect.arrayContaining(["lifecycle", "name", "geometry"]));
  });

  it("writes an observation's reading as a number, its unit and its subject", async () => {
    const price = record({
      id: "oc:observation:es-minetur:p",
      class: "observation",
      kind: "observation",
      type: undefined,
      domain: "fuel",
      property: "fuel.price",
      subject: { kind: "feature", featureId: "oc:feature:es-minetur:4375", componentKey: "e5" },
      result: { type: "money", amount: "1.479", currency: "EUR", per: "L" },
      phenomenonTime: { instant: "2026-10-01T11:00:00Z" },
    });
    const buffer = recordArchiveBuffer("observation", [price], NOW);
    const file = new Uint8Array(buffer).buffer;
    const [row] = await parquetReadObjects({ file, utf8: true });
    expect(row).toMatchObject({
      property: "fuel.price",
      subject_key: "feature:oc:feature:es-minetur:4375#e5",
      result_type: "money",
      value_num: 1.479,
      unit: "L",
      currency: "EUR",
    });
  });
});

it.each([false, true])(
  "archive output hashes its final PUN projection (extras shared: %s)",
  (share) => {
    const original = record({ extras: { pun: { status: "AVAILABLE" } } });
    original.contentHash = contentHash(original);
    const [shown] = publishedRecords("situation", [original], NOW, { federateExtras: () => share });
    expect(shown).toBeDefined();
    expect(shown!.contentHash).toBe(contentHash(shown!));
    expect(original.extras).toEqual({ pun: { status: "AVAILABLE" } });
    expect(shown).not.toHaveProperty("extras");
  },
);
it("archive rehashes after withholding other source extras", () => {
  const original = record({ extras: { diagnostic: "private" } });
  original.contentHash = contentHash(original);
  const [shown] = publishedRecords("situation", [original], NOW);
  expect(shown!.contentHash).toBe(contentHash(shown!));
});
