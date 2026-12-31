import { contentHash, sealRecord } from "@openconditions/model";
import { createTestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { publishSources } from "../publication.js";
import { componentRows } from "../record-rows.js";
import { tombstoneRecords, type WriteContext, writeSnapshot } from "../write-records.js";
import {
  featureDraft,
  observationDraft,
  offerDraft,
  roadworksDraft,
  situationDraft,
} from "./drafts.js";
import { historyRegistry } from "./history-registry.js";
import { expectPromotedColumns } from "./promoted-columns.js";

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let sql: postgres.Sql;
// The history machinery is tested on the histories properties used to keep.
const registry = historyRegistry();

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(T1),
  });
  await sql`CREATE TABLE conditions.test_component_dml (
    operation text NOT NULL, feature_id text NOT NULL, key text NOT NULL)`;
  await sql`CREATE FUNCTION conditions.test_audit_component_dml() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        INSERT INTO conditions.test_component_dml VALUES (TG_OP, OLD.feature_id, OLD.key);
      ELSE
        INSERT INTO conditions.test_component_dml VALUES (TG_OP, NEW.feature_id, NEW.key);
      END IF;
      RETURN NULL;
    END $$`;
  await sql`CREATE TRIGGER test_audit_component_dml AFTER INSERT OR UPDATE OR DELETE
    ON conditions.feature_component FOR EACH ROW
    EXECUTE FUNCTION conditions.test_audit_component_dml()`;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.observation_latest CASCADE`;
  await sql`TRUNCATE conditions.observation`;
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.record_relation CASCADE`;
  await sql`TRUNCATE conditions.test_component_dml`;
});

const ctx = (now: string, complete = true): WriteContext => ({
  registry,
  instanceId: "test.local",
  now,
  complete,
});

const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:01:05.000Z";
const T3 = "2026-10-01T10:02:05.000Z";
const T4 = "2026-10-01T10:03:05.000Z";

async function revisions(table: "situation" | "feature", id: string) {
  return sql.unsafe<{ revision: number; change_kinds: string[] }[]>(
    `SELECT revision, change_kinds FROM conditions.${table}_revision
      WHERE ${table}_id = $1 ORDER BY revision`,
    [id],
  );
}

async function observeClassScans<T>(run: () => Promise<T>) {
  const scans: string[] = [];
  const queries: { query: string; parameters: postgres.ParameterOrJSON<never>[] }[] = [];
  const debug = sql.options.debug;
  sql.options.debug = (_connection, query, parameters) => {
    const match = query.match(
      /^SELECT id, content_hash, revision,[\s\S]*FROM conditions\.(feature|situation|offer) WHERE source_id = \$1/,
    );
    if (match) {
      scans.push(match[1]!);
      queries.push({ query, parameters: [...parameters] });
    }
  };
  try {
    return { result: await run(), scans, queries };
  } finally {
    sql.options.debug = debug;
  }
}

async function seedMetadata() {
  const source = "nl-ndw-flow";
  const owned = (draft: Record<string, unknown>) => ({
    ...draft,
    id: String(draft["id"]).replace(/:(nl-ndw-events|de-parking):/, `:${source}:`),
    provenance: { ...(draft["provenance"] as object), sourceId: source },
  });
  await writeSnapshot(
    sql,
    source,
    {
      features: [featureDraft("s1")],
      situations: [owned(situationDraft("a"))],
      offers: [owned(offerDraft("day"))],
    },
    ctx(T1),
  );
}

async function metadataRows() {
  return sql`SELECT 'feature' AS class, record FROM conditions.feature
    UNION ALL SELECT 'situation', record FROM conditions.situation
    UNION ALL SELECT 'offer', record FROM conditions.offer ORDER BY class`;
}

async function metadataHistory() {
  return sql`SELECT 'feature' AS class, revision, change_kinds FROM conditions.feature_revision
    UNION ALL SELECT 'situation', revision, change_kinds FROM conditions.situation_revision
    UNION ALL SELECT 'offer', revision, change_kinds FROM conditions.offer_revision
    ORDER BY class, revision`;
}

const zeroCounts = { created: 0, updated: 0, restored: 0, unchanged: 0, withdrawn: 0 };

const featureId = (local: string) => `oc:feature:nl-ndw-flow:${local}`;

async function componentDml() {
  return sql<{ operation: string; feature_id: string; key: string }[]>`
    SELECT operation, feature_id, key FROM conditions.test_component_dml
     ORDER BY feature_id, key, operation`;
}

async function storedComponents() {
  return sql`SELECT feature_id, key, parent_key, kind, lifecycle,
    ST_AsGeoJSON(position)::jsonb AS position, external_ids, details, content_hash
    FROM conditions.feature_component ORDER BY feature_id, key`;
}

async function seedComponents() {
  await writeSnapshot(sql, "nl-ndw-flow", { features: [featureDraft("s1", 3)] }, ctx(T1));
  await sql`TRUNCATE conditions.test_component_dml`;
}

function componentsOf(draft: Record<string, unknown>) {
  return draft["components"] as Record<string, unknown>[];
}

const dml = (operation: string, key: string, local = "s1") => ({
  operation,
  feature_id: featureId(local),
  key,
});

async function componentRoundTrips<T>(run: () => Promise<T>) {
  let count = 0;
  const debug = sql.options.debug;
  sql.options.debug = (_connection, query) => {
    if (/conditions\.feature_component/.test(query)) count++;
  };
  try {
    return { result: await run(), count };
  } finally {
    sql.options.debug = debug;
  }
}

describe("feature component synchronization", () => {
  it("keeps unchanged components untouched when parent metadata advances its revision", async () => {
    await seedComponents();
    const before = await storedComponents();
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        features: [featureDraft("s1", 3, { lifecycle: "temporarily_closed" })],
      },
      ctx(T2),
    );
    expect(summary.rejected).toEqual([]);
    expect(summary.counts.feature).toMatchObject({ updated: 1 });
    expect(await storedComponents()).toEqual(before);
    expect(await revisions("feature", featureId("s1"))).toEqual([
      { revision: 1, change_kinds: ["created"] },
      { revision: 2, change_kinds: ["lifecycle_change"] },
    ]);
    expect(await componentDml()).toEqual([]);
  });

  it("times the stages of the write that ran, in order", async () => {
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1", 3)] },
      ctx(T1, false),
    );
    expect(Object.keys(summary.stepsMs)).toEqual(["features", "readings", "canonical"]);
    for (const ms of Object.values(summary.stepsMs)) expect(ms).toBeGreaterThanOrEqual(0);
  });

  it("refreshes parent expiry without component DML or a new revision", async () => {
    await seedComponents();
    const before = await storedComponents();
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        features: [featureDraft("s1", 3, { freshness: { fetchedAt: T2, expiresAt: T4 } })],
      },
      ctx(T2),
    );
    expect(summary.rejected).toEqual([]);
    expect(summary.counts.feature).toMatchObject({ unchanged: 1, updated: 0 });
    expect(await sql`SELECT revision, expires_at FROM conditions.feature`).toEqual([
      { revision: 1, expires_at: new Date(T4) },
    ]);
    expect(await storedComponents()).toEqual(before);
    expect(await componentDml()).toEqual([]);
  });

  it("inserts only an added component and deletes only a removed component", async () => {
    await seedComponents();
    const added = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1", 4)] },
      ctx(T2),
    );
    expect(added.rejected).toEqual([]);
    expect(await componentDml()).toEqual([dml("INSERT", "lane4")]);
    await sql`TRUNCATE conditions.test_component_dml`;
    const removed = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1", 3)] },
      ctx(T3),
    );
    expect(removed.rejected).toEqual([]);
    expect(await componentDml()).toEqual([dml("DELETE", "lane4")]);
    expect((await storedComponents()).map((r) => r["key"])).toEqual(["lane1", "lane2", "lane3"]);
    expect(await revisions("feature", featureId("s1"))).toHaveLength(3);
  });

  it("removes every component when the parent no longer declares components", async () => {
    await seedComponents();
    const draft = featureDraft("s1", 3);
    delete draft["components"];
    const summary = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2));
    expect(summary.rejected).toEqual([]);
    expect(summary.counts.feature.updated).toBe(1);
    expect(await storedComponents()).toEqual([]);
    expect(await componentDml()).toEqual([
      dml("DELETE", "lane1"),
      dml("DELETE", "lane2"),
      dml("DELETE", "lane3"),
    ]);
    const [parent] = await sql`SELECT record FROM conditions.feature WHERE id = ${featureId("s1")}`;
    expect(parent!.record).not.toHaveProperty("components");
    expect(await revisions("feature", featureId("s1"))).toHaveLength(2);
  });

  it("updates only changed details and preserves every stored component field", async () => {
    await seedComponents();
    const draft = featureDraft("s1", 3);
    componentsOf(draft)[1] = {
      ...componentsOf(draft)[1],
      lifecycle: "temporarily_closed",
      externalIds: [{ scheme: "provider", authority: "test", id: "lane-2" }],
      details: { kind: "sensor_channel", v: 1, index: 20, property: "traffic.speed" },
    };
    const summary = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2));
    expect(summary.rejected).toEqual([]);
    const [featureRow] = await sql`SELECT record FROM conditions.feature`;
    if (!featureRow) throw new Error("expected stored feature row");
    const components = await storedComponents();
    expect(components).toEqual(componentRows(featureRow["record"] as Record<string, unknown>));
    expect(components.find((row) => row["key"] === "lane2")?.["external_ids"]).toEqual([
      { scheme: "provider", authority: "test", id: "lane-2" },
    ]);
    expect(await componentDml()).toEqual([dml("UPDATE", "lane2")]);
  });

  it("treats spatial position and parent hierarchy changes as component updates", async () => {
    await seedComponents();
    const draft = featureDraft("s1", 3);
    componentsOf(draft)[1] = {
      ...componentsOf(draft)[1],
      parentKey: "lane1",
      position: { type: "Point", coordinates: [4.6, 52.1] },
    };
    const first = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2));
    expect(first.rejected).toEqual([]);
    expect(await componentDml()).toEqual([dml("UPDATE", "lane2")]);
    const stored = await storedComponents();
    expect(stored[1]).toMatchObject({
      parent_key: "lane1",
      position: { type: "Point", coordinates: [4.6, 52.1] },
    });
    await sql`TRUNCATE conditions.test_component_dml`;
    delete componentsOf(draft)[1]!["parentKey"];
    const second = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T3));
    expect(second.rejected).toEqual([]);
    expect(await componentDml()).toEqual([dml("UPDATE", "lane2")]);
    expect((await storedComponents())[1]).toMatchObject({ parent_key: null });
  });

  it("does not rewrite keyed components when only the component array order changes", async () => {
    await seedComponents();
    const before = await storedComponents();
    const draft = featureDraft("s1", 3);
    draft["components"] = componentsOf(draft).reverse();
    const summary = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2));
    expect(summary.rejected).toEqual([]);
    expect(summary.counts.feature).toMatchObject({ updated: 1 });
    expect(await storedComponents()).toEqual(before);
    expect(await componentDml()).toEqual([]);
  });

  it("isolates the same component keys on different features and uses bounded bulk round trips", async () => {
    const features = Array.from({ length: 20 }, (_, i) => featureDraft(`site${i}`, 4));
    const first = await writeSnapshot(sql, "nl-ndw-flow", { features }, ctx(T1));
    expect(first.rejected).toEqual([]);
    await sql`TRUNCATE conditions.test_component_dml`;
    const updated = features.map((f) => ({ ...f, lifecycle: "temporarily_closed" }));
    const changed = componentsOf(updated[7]!);
    changed[2] = {
      ...changed[2],
      details: { kind: "sensor_channel", v: 1, index: 30, property: "traffic.speed" },
    };
    const { result, count } = await componentRoundTrips(() =>
      writeSnapshot(sql, "nl-ndw-flow", { features: updated }, ctx(T2)),
    );
    expect(result.rejected).toEqual([]);
    expect(result.counts.feature).toMatchObject({ updated: 20 });
    expect((await storedComponents()).length).toBe(80);
    expect(await componentDml()).toEqual([dml("UPDATE", "lane3", "site7")]);
    expect(count).toBeLessThanOrEqual(3);
  });

  it("retains ordinary tombstone components and restores them without churn", async () => {
    await seedComponents();
    const before = await storedComponents();
    const gone = await writeSnapshot(sql, "nl-ndw-flow", { features: [] }, ctx(T2));
    expect(gone.counts.feature).toMatchObject({ withdrawn: 1 });
    expect(await storedComponents()).toEqual(before);
    expect(await componentDml()).toEqual([]);
    const restored = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1", 3)] },
      ctx(T3),
    );
    expect(restored.counts.feature).toMatchObject({ restored: 1 });
    expect(await storedComponents()).toEqual(before);
    expect(await componentDml()).toEqual([]);
    expect(await revisions("feature", featureId("s1"))).toEqual([
      { revision: 1, change_kinds: ["created"] },
      { revision: 2, change_kinds: ["tombstoned"] },
      { revision: 3, change_kinds: ["created"] },
    ]);
  });

  it("erases components and history on rights revocation and recreates them on owner restore", async () => {
    await seedComponents();
    await publishSources(sql, ["nl-ndw-flow"], (publication) =>
      tombstoneRecords(
        publication,
        "nl-ndw-flow",
        "feature",
        [featureId("s1")],
        "rights_revoked",
        ctx(T2),
      ),
    );
    expect(await storedComponents()).toEqual([]);
    expect(await componentDml()).toEqual([
      dml("DELETE", "lane1"),
      dml("DELETE", "lane2"),
      dml("DELETE", "lane3"),
    ]);
    expect(await revisions("feature", featureId("s1"))).toEqual([]);
    const [featureRow] = await sql`SELECT record, geom FROM conditions.feature`;
    expect(featureRow?.["record"]).not.toHaveProperty("components");
    expect(featureRow?.["record"]).not.toHaveProperty("details");
    expect(featureRow?.["geom"]).toBeNull();
    await sql`TRUNCATE conditions.test_component_dml`;
    const restored = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1", 3)] },
      ctx(T3),
    );
    expect(restored.rejected).toEqual([]);
    expect(restored.counts.feature).toMatchObject({ restored: 1 });
    expect(await componentDml()).toEqual([
      dml("INSERT", "lane1"),
      dml("INSERT", "lane2"),
      dml("INSERT", "lane3"),
    ]);
    expect(await revisions("feature", featureId("s1"))).toEqual([
      { revision: 3, change_kinds: ["created"] },
    ]);
  });

  it("rejects duplicate keys without changing parent or component rows", async () => {
    await seedComponents();
    const before = await storedComponents();
    const draft = featureDraft("s1", 3, { lifecycle: "temporarily_closed" });
    componentsOf(draft)[1] = { ...componentsOf(draft)[0] };
    const summary = await writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2));
    expect(summary.rejected).toHaveLength(1);
    expect(summary.rejected[0]!.issues.some((issue) => /keys are unique/.test(issue.message))).toBe(
      true,
    );
    expect(await storedComponents()).toEqual(before);
    expect(await sql`SELECT revision FROM conditions.feature`).toEqual([{ revision: 1 }]);
    expect(await componentDml()).toEqual([]);
  });

  it("rolls parent, history, relations and component DML back after a component write fails", async () => {
    await seedComponents();
    const before = await storedComponents();
    const parents = await sql`SELECT record FROM conditions.feature`;
    const history = await revisions("feature", featureId("s1"));
    const relations = await sql`SELECT * FROM conditions.record_relation`;
    await sql`ALTER TABLE conditions.feature_component ADD CONSTRAINT test_reject_component
      CHECK (key <> 'lane2' OR (details->>'index')::int <> 99)`;
    const draft = featureDraft("s1", 2, { lifecycle: "temporarily_closed" });
    componentsOf(draft)[0] = {
      ...componentsOf(draft)[0],
      details: { kind: "sensor_channel", v: 1, index: 10, property: "traffic.speed" },
    };
    componentsOf(draft)[1] = {
      ...componentsOf(draft)[1],
      details: { kind: "sensor_channel", v: 1, index: 99, property: "traffic.speed" },
    };
    try {
      await expect(
        writeSnapshot(sql, "nl-ndw-flow", { features: [draft] }, ctx(T2)),
      ).rejects.toThrow(/test_reject_component/);
    } finally {
      await sql`ALTER TABLE conditions.feature_component DROP CONSTRAINT test_reject_component`;
    }
    expect(await storedComponents()).toEqual(before);
    expect(await sql`SELECT record FROM conditions.feature`).toEqual(parents);
    expect(await revisions("feature", featureId("s1"))).toEqual(history);
    expect(await sql`SELECT * FROM conditions.record_relation`).toEqual(relations);
    expect(await componentDml()).toEqual([]);
  });
});

describe("writeSnapshot", () => {
  it("skips metadata scans for empty incomplete classes while keeping their records and history", async () => {
    await seedMetadata();
    const rows = await metadataRows();
    const history = await metadataHistory();
    const { result, scans } = await observeClassScans(() =>
      writeSnapshot(
        sql,
        "nl-ndw-flow",
        { features: [], situations: [], offers: [] },
        ctx(T2, false),
      ),
    );
    expect(await metadataRows()).toEqual(rows);
    expect(await metadataHistory()).toEqual(history);
    expect(result.counts).toEqual({
      feature: zeroCounts,
      situation: zeroCounts,
      offer: zeroCounts,
    });
    expect(result.changed).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(scans).toEqual([]);
  });

  it.each(["feature", "situation", "offer"] as const)(
    "scans and withdraws only the class-specific complete empty %s",
    async (cls) => {
      await seedMetadata();
      const before = await metadataRows();
      const { result, scans } = await observeClassScans(() =>
        writeSnapshot(sql, "nl-ndw-flow", {}, { ...ctx(T2), complete: { [cls]: true } }),
      );
      for (const row of await metadataRows()) {
        if (row["class"] === cls) {
          expect(row["record"]).toMatchObject({
            revision: 2,
            recordedAt: T2,
            tombstone: { reason: "withdrawn", at: T2 },
          });
        } else {
          expect(row).toEqual(before.find((r) => r["class"] === row["class"]));
        }
      }
      expect(result.counts).toEqual({
        feature: { ...zeroCounts, withdrawn: cls === "feature" ? 1 : 0 },
        situation: { ...zeroCounts, withdrawn: cls === "situation" ? 1 : 0 },
        offer: { ...zeroCounts, withdrawn: cls === "offer" ? 1 : 0 },
      });
      expect((await metadataHistory()).filter((r) => r["class"] === cls)).toEqual([
        { class: cls, revision: 1, change_kinds: ["created"] },
        { class: cls, revision: 2, change_kinds: ["tombstoned"] },
      ]);
      expect(result.changed).toHaveLength(1);
      expect(scans).toEqual([cls]);
    },
  );

  it("keeps complete-empty withdrawal and history for every metadata class", async () => {
    await seedMetadata();
    const { result, scans } = await observeClassScans(() =>
      writeSnapshot(sql, "nl-ndw-flow", {}, ctx(T2)),
    );
    expect(result.counts).toEqual({
      feature: { ...zeroCounts, withdrawn: 1 },
      situation: { ...zeroCounts, withdrawn: 1 },
      offer: { ...zeroCounts, withdrawn: 1 },
    });
    expect(result.changed).toHaveLength(3);
    expect((await metadataRows()).map((r) => r["record"])).toEqual([
      expect.objectContaining({ revision: 2, tombstone: { reason: "withdrawn", at: T2 } }),
      expect.objectContaining({ revision: 2, tombstone: { reason: "withdrawn", at: T2 } }),
      expect.objectContaining({ revision: 2, tombstone: { reason: "withdrawn", at: T2 } }),
    ]);
    expect(await metadataHistory()).toHaveLength(6);
    expect(scans).toEqual(["feature", "situation", "offer"]);
  });

  it("reads only the requested feature for a partial update and keeps the others", async () => {
    await seedMetadata();
    await writeSnapshot(sql, "nl-ndw-flow", { features: [featureDraft("s2")] }, ctx(T1, false));
    const { result, scans, queries } = await observeClassScans(() =>
      writeSnapshot(
        sql,
        "nl-ndw-flow",
        {
          features: [featureDraft("s1", 3)],
        },
        ctx(T2, false),
      ),
    );
    expect(result.counts.feature).toEqual({ ...zeroCounts, updated: 1 });
    expect(result.counts.situation).toEqual(zeroCounts);
    expect(result.counts.offer).toEqual(zeroCounts);
    expect(await revisions("feature", "oc:feature:nl-ndw-flow:s1")).toHaveLength(2);
    expect(
      await sql`SELECT id, revision FROM conditions.feature WHERE tombstoned_at IS NULL ORDER BY id`,
    ).toEqual([
      { id: "oc:feature:nl-ndw-flow:s1", revision: 2 },
      { id: "oc:feature:nl-ndw-flow:s2", revision: 1 },
    ]);
    expect(scans).toEqual(["feature"]);
    const { query, parameters } = queries[0]!;
    expect(parameters[0]).toBe("nl-ndw-flow");
    const rows = await sql.unsafe(query, parameters);
    expect(rows.map((row) => row["id"])).toEqual([featureId("s1")]);
  });

  it("keeps malformed IDs out of a partial lookup and processes the last draft for each ID", async () => {
    const source = "nl-ndw-events";
    await writeSnapshot(sql, source, { situations: [situationDraft("held")] }, ctx(T1));
    const result = await writeSnapshot(
      sql,
      source,
      {
        situations: [
          situationDraft("held"),
          situationDraft("new", { certainty: "possible" }),
          situationDraft("missing", { id: undefined }),
          situationDraft("numeric", { id: 42 }),
          situationDraft("nul", { id: "invalid\0id" }),
          situationDraft("held", { kind: "volcano" }),
          situationDraft("new"),
        ],
      },
      ctx(T2, false),
    );
    expect(result.rejected.map((r) => r.id)).toEqual([
      "oc:situation:nl-ndw-events:held",
      undefined,
      undefined,
      "invalid\0id",
    ]);
    expect(result.counts.situation).toEqual({ ...zeroCounts, created: 1 });
    expect(
      await sql`SELECT source_record_id, certainty, revision FROM conditions.situation
      WHERE tombstoned_at IS NULL ORDER BY id`,
    ).toEqual([
      { source_record_id: "held", certainty: "observed", revision: 1 },
      { source_record_id: "new", certainty: "observed", revision: 1 },
    ]);
  });

  it("restores tombstones, takes over peer copies and refreshes unchanged expiry in a partial poll", async () => {
    const source = "nl-ndw-events";
    const a = situationDraft("a");
    const b = situationDraft("b");
    const c = situationDraft("c");
    await writeSnapshot(sql, source, { situations: [a, b] }, ctx(T1));
    await writeSnapshot(sql, source, { situations: [b] }, ctx(T2));
    await writeSnapshot(
      sql,
      source,
      { situations: [c] },
      { ...ctx(T2, false), instanceId: "peer.example" },
    );
    const result = await writeSnapshot(
      sql,
      source,
      { situations: [a, { ...b, freshness: { fetchedAt: T3, expiresAt: T4 } }, c] },
      ctx(T3, false),
    );
    expect(result.counts.situation).toEqual({
      ...zeroCounts,
      restored: 1,
      unchanged: 1,
      updated: 1,
    });
    expect(
      await sql`SELECT source_record_id, revision, expires_at FROM conditions.situation
      WHERE tombstoned_at IS NULL AND instance_id = 'test.local' ORDER BY id`,
    ).toEqual([
      { source_record_id: "a", revision: 3, expires_at: null },
      { source_record_id: "b", revision: 1, expires_at: new Date(T4) },
      { source_record_id: "c", revision: 2, expires_at: null },
    ]);
  });

  it("still ends unstated observation states and writes reading history with incomplete metadata", async () => {
    await seedMetadata();
    const state = (site: string, value: string, at: string) =>
      observationDraft(
        "traffic.los",
        {
          type: "category",
          value,
          vocabulary: "los",
        },
        { at, subject: { kind: "feature", featureId: `oc:feature:nl-ndw-flow:${site}` } },
      );
    await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        observations: [state("s1", "queuing", T1), state("s2", "free_flow", T1)],
      },
      { ...ctx(T1, false), statesComplete: true },
    );
    const metadata = await metadataRows();
    const { result, scans } = await observeClassScans(() =>
      writeSnapshot(
        sql,
        "nl-ndw-flow",
        {
          observations: [state("s1", "free_flow", T2)],
        },
        { ...ctx(T2, false), statesComplete: true },
      ),
    );
    expect(result.observations).toMatchObject({ latest: 1, history: 1, ended: 1 });
    expect(await metadataRows()).toEqual(metadata);
    expect(
      await sql`SELECT feature_id, value_text,
        conditions.observation_record(template, reading) ->> 'validUntil' AS valid_until
        FROM conditions.observation_latest ORDER BY feature_id`,
    ).toEqual([
      { feature_id: "oc:feature:nl-ndw-flow:s1", value_text: "free_flow", valid_until: null },
      {
        feature_id: "oc:feature:nl-ndw-flow:s2",
        value_text: "free_flow",
        valid_until: T2,
      },
    ]);
    expect(
      await sql`SELECT value_text FROM conditions.observation ORDER BY phenomenon_start, value_text`,
    ).toEqual([
      { value_text: "free_flow" },
      { value_text: "queuing" },
      { value_text: "free_flow" },
    ]);
    expect(scans).toEqual([]);
  });

  it("moves the expiry of unchanged content without a revision, and drops it when the source does", async () => {
    const until = (expiresAt?: string) =>
      situationDraft("a", {
        freshness: { fetchedAt: "2026-10-01T10:00:00.000Z", ...(expiresAt ? { expiresAt } : {}) },
      });
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [until("2026-10-01T10:15:00Z")] },
      ctx(T1),
    );
    const again = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [until("2026-10-01T10:30:00Z")] },
      ctx(T2),
    );
    expect(again.counts.situation).toMatchObject({ unchanged: 1, updated: 0 });
    const expiry = async () => {
      const [row] = await sql`
        SELECT expires_at, record #>> '{freshness,expiresAt}' AS stated, revision
          FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:a'`;
      return row;
    };
    expect(await expiry()).toEqual({
      expires_at: new Date("2026-10-01T10:30:00Z"),
      stated: "2026-10-01T10:30:00Z",
      revision: 1,
    });
    await writeSnapshot(sql, "nl-ndw-events", { situations: [until()] }, ctx(T3));
    expect(await expiry()).toEqual({ expires_at: null, stated: null, revision: 1 });
    expect(await revisions("situation", "oc:situation:nl-ndw-events:a")).toHaveLength(1);
  });

  it("stores new records with their first revision, effects, components and relations", async () => {
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), roadworksDraft("w")] },
      ctx(T1),
    );
    expect(summary.counts.situation).toMatchObject({ created: 2, unchanged: 0 });
    expect(summary.rejected).toEqual([]);

    const [row] = await sql`
      SELECT revision, recorded_at, kind, type, severity, certainty, planned, source_id,
        instance_id, ST_AsText(geom) AS geom, country
      FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:a'`;
    expect(row).toMatchObject({
      revision: 1,
      kind: "incident",
      type: "accident",
      severity: "major",
      certainty: "observed",
      planned: false,
      source_id: "nl-ndw-events",
      instance_id: "test.local",
      geom: "POINT(4.9 52.37)",
      country: "NL",
    });
    expect(await revisions("situation", "oc:situation:nl-ndw-events:a")).toEqual([
      { revision: 1, change_kinds: ["created"] },
    ]);

    const effects = await sql`
      SELECT situation_id, effect_id, phase_id, kind, valid_from, valid_to
      FROM conditions.situation_effect ORDER BY situation_id`;
    expect(effects).toEqual([
      {
        situation_id: "oc:situation:nl-ndw-events:a",
        effect_id: "a/closure",
        phase_id: "",
        kind: "closure",
        valid_from: new Date("2026-10-01T09:00:00Z"),
        valid_to: null,
      },
      {
        situation_id: "oc:situation:nl-ndw-events:w",
        effect_id: "w/lane_restriction",
        phase_id: "p1",
        kind: "lane_restriction",
        valid_from: new Date("2026-10-05T20:00:00Z"),
        valid_to: new Date("2026-10-06T05:00:00Z"),
      },
    ]);
  });

  it("stores positions given a height in two dimensions", async () => {
    const situation = situationDraft("z");
    (situation["location"] as Record<string, unknown>)["geometry"] = {
      type: "Point",
      coordinates: [4.9, 52.37, 12.5],
    };
    const feature = featureDraft("z1", 1);
    (feature["location"] as Record<string, unknown>)["geometry"] = {
      type: "LineString",
      coordinates: [
        [4.9, 52.37, 1],
        [4.91, 52.38, 2],
      ],
    };
    (feature["components"] as Record<string, unknown>[])[0]!["position"] = {
      type: "Point",
      coordinates: [4.536, 52.0235, 3],
    };
    const situations = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situation] },
      ctx(T1),
    );
    const features = await writeSnapshot(sql, "nl-ndw-flow", { features: [feature] }, ctx(T1));
    expect(situations.rejected).toEqual([]);
    expect(features.rejected).toEqual([]);
    expect(situations.counts.situation).toMatchObject({ created: 1 });
    expect(features.counts.feature).toMatchObject({ created: 1 });
    const [stored] = await sql`
      SELECT (SELECT ST_AsText(geom) FROM conditions.situation) AS situation,
             (SELECT ST_AsText(geom) FROM conditions.feature) AS feature,
             (SELECT ST_AsText(position) FROM conditions.feature_component) AS component`;
    expect(stored).toEqual({
      situation: "POINT(4.9 52.37)",
      feature: "LINESTRING(4.9 52.37,4.91 52.38)",
      component: "POINT(4.536 52.0235)",
    });
  });

  it("stores a feature's components and its relations", async () => {
    await writeSnapshot(sql, "nl-ndw-flow", { features: [featureDraft("s1", 3)] }, ctx(T1));
    const components = await sql`
      SELECT key, kind, ST_AsText(position) AS position
      FROM conditions.feature_component ORDER BY key`;
    expect(components.map((c) => c["key"])).toEqual(["lane1", "lane2", "lane3"]);
    expect(components[0]).toMatchObject({
      kind: "sensor_channel",
      position: "POINT(4.536 52.0235)",
    });
    const relations = await sql`SELECT from_class, relation, to_class, to_id, component_key
      FROM conditions.record_relation`;
    expect(relations).toEqual([
      {
        from_class: "feature",
        relation: "related",
        to_class: "situation",
        to_id: "oc:situation:nl-ndw-events:works",
        component_key: "",
      },
    ]);
  });

  it("writes nothing for unchanged content and keeps the first fetch time", async () => {
    await writeSnapshot(sql, "nl-ndw-events", { situations: [situationDraft("a")] }, ctx(T1));
    const again = situationDraft("a", { freshness: { fetchedAt: "2026-10-01T10:01:00.000Z" } });
    const summary = await writeSnapshot(sql, "nl-ndw-events", { situations: [again] }, ctx(T2));
    expect(summary.counts.situation).toMatchObject({ unchanged: 1, updated: 0 });
    expect(summary.changed).toEqual([]);
    const [row] = await sql`SELECT revision, record->'freshness'->>'fetchedAt' AS fetched
      FROM conditions.situation`;
    expect(row).toEqual({ revision: 1, fetched: "2026-10-01T10:00:00.000Z" });
  });

  it("revises changed content, naming what changed", async () => {
    await writeSnapshot(sql, "nl-ndw-events", { situations: [situationDraft("a")] }, ctx(T1));
    const worse = situationDraft("a", {
      severity: { label: "critical", source: "declared", declaredRaw: "highest" },
    });
    const summary = await writeSnapshot(sql, "nl-ndw-events", { situations: [worse] }, ctx(T2));
    expect(summary.counts.situation).toMatchObject({ updated: 1 });
    expect(await revisions("situation", "oc:situation:nl-ndw-events:a")).toEqual([
      { revision: 1, change_kinds: ["created"] },
      { revision: 2, change_kinds: ["severity_change"] },
    ]);
    const [row] = await sql`SELECT severity, revision, recorded_at FROM conditions.situation`;
    expect(row).toEqual({ severity: "critical", revision: 2, recorded_at: new Date(T2) });
  });

  it("withdraws situations in bounded updates with history and binding work for every revision", async () => {
    const situations = ["a", "b", "c", "d", "e"].map((id) => situationDraft(id));
    await writeSnapshot(sql, "nl-ndw-events", { situations }, ctx(T1));
    const updates: number[] = [];
    const debug = sql.options.debug;
    vi.stubEnv("OPENCONDITIONS_DB_WRITE_BATCH_SIZE", "2");
    sql.options.debug = (_connection, query, parameters) => {
      if (!/^UPDATE conditions\.situation\b/.test(query)) return;
      updates.push(JSON.parse(parameters[0] as string).length);
    };
    try {
      const result = await writeSnapshot(
        sql,
        "nl-ndw-events",
        {},
        { ...ctx(T2), complete: { situation: true } },
      );
      expect(result.counts.situation.withdrawn).toBe(5);
      expect(result.changed).toHaveLength(5);
    } finally {
      sql.options.debug = debug;
      vi.unstubAllEnvs();
    }
    const withdrawn = await sql`
      SELECT s.id FROM conditions.situation s
      JOIN conditions.situation_revision r ON r.situation_id = s.id AND r.revision = s.revision
      JOIN conditions.binding_queue q ON q.record_class = 'situation' AND q.record_id = s.id
        AND q.record_revision = s.revision AND q.effect_id = ''
      WHERE s.revision = 2 AND s.recorded_at = ${T2} AND s.tombstoned_at = ${T2}
        AND s.tombstone_reason = 'withdrawn' AND r.snapshot = s.record
        AND r.change_kinds = ARRAY['tombstoned']
      ORDER BY s.id`;
    expect(withdrawn).toEqual(situations.map(({ id }) => ({ id })));
    expect(await sql`SELECT 1 FROM conditions.situation_effect`).toEqual([]);
    expect(updates).toEqual([2, 2, 1]);
  });

  it("erases a repeated ID once, its place with it, and skips missing IDs", async () => {
    await seedComponents();
    const id = featureId("s1");
    await publishSources(sql, ["nl-ndw-flow"], async (publication) => {
      await tombstoneRecords(
        publication,
        "nl-ndw-flow",
        "feature",
        [id, featureId("missing"), id],
        "rights_revoked",
        ctx(T2),
      );
      const stats = await publication.tx`
        SELECT n_tup_upd::int AS updates FROM pg_stat_xact_user_tables
        WHERE relid = 'conditions.feature'::regclass`;
      expect(stats).toEqual([{ updates: 1 }]);
    });
    expect(await sql`SELECT revision, geom FROM conditions.feature`).toEqual([
      { revision: 2, geom: null },
    ]);
    expect(await revisions("feature", id)).toEqual([]);
    expect(await storedComponents()).toEqual([]);
  });

  it("tombstones what a complete snapshot no longer holds, and restores it when it returns", async () => {
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), situationDraft("b")] },
      ctx(T1),
    );
    const gone = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a")] },
      ctx(T2),
    );
    expect(gone.counts.situation).toMatchObject({ unchanged: 1, withdrawn: 1 });
    const [b] = await sql`
      SELECT tombstone_reason, tombstoned_at, revision, record->'tombstone' AS tombstone
      FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:b'`;
    expect(b).toEqual({
      tombstone_reason: "withdrawn",
      tombstoned_at: new Date(T2),
      revision: 2,
      tombstone: { reason: "withdrawn", at: T2 },
    });
    const [effectsRow] = await sql`SELECT count(*)::int AS effects FROM conditions.situation_effect
      WHERE situation_id = 'oc:situation:nl-ndw-events:b'`;
    expect(effectsRow?.["effects"]).toBe(0);

    const back = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), situationDraft("b")] },
      ctx(T3),
    );
    expect(back.counts.situation).toMatchObject({ restored: 1, unchanged: 1 });
    expect(await revisions("situation", "oc:situation:nl-ndw-events:b")).toEqual([
      { revision: 1, change_kinds: ["created"] },
      { revision: 2, change_kinds: ["tombstoned"] },
      { revision: 3, change_kinds: ["created"] },
    ]);
    const [restored] = await sql`SELECT tombstone_reason, record ? 'tombstone' AS has_tombstone
      FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:b'`;
    expect(restored).toEqual({ tombstone_reason: null, has_tombstone: false });
  });

  it("leaves a peer's copy for the peer to withdraw", async () => {
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), situationDraft("b")] },
      { ...ctx(T1), instanceId: "peer.example" },
    );
    const own = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a")] },
      ctx(T2),
    );
    expect(own.counts.situation.withdrawn).toBe(0);
    const [b] = await sql`SELECT tombstoned_at, instance_id FROM conditions.situation
      WHERE id = 'oc:situation:nl-ndw-events:b'`;
    expect(b).toEqual({ tombstoned_at: null, instance_id: "peer.example" });
  });

  it("withdraws nothing from a partial snapshot", async () => {
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), situationDraft("b")] },
      ctx(T1),
    );
    const partial = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a")] },
      ctx(T2, false),
    );
    expect(partial.counts.situation.withdrawn).toBe(0);
    const [liveRow] = await sql`SELECT count(*)::int AS live FROM conditions.situation
      WHERE tombstoned_at IS NULL`;
    expect(liveRow?.["live"]).toBe(2);
  });

  it("withdraws only the classes a snapshot holds in full", async () => {
    const flowSituation = (local: string) => {
      const draft = situationDraft(local);
      return {
        ...draft,
        id: `oc:situation:nl-ndw-flow:${local}`,
        provenance: { ...(draft["provenance"] as object), sourceId: "nl-ndw-flow" },
      };
    };
    await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        features: [featureDraft("s1"), featureDraft("s2")],
        situations: [flowSituation("a"), flowSituation("b")],
      },
      ctx(T1),
    );
    const next = await writeSnapshot(
      sql,
      "nl-ndw-flow",
      { features: [featureDraft("s1")], situations: [flowSituation("a")] },
      { ...ctx(T2), complete: { situation: true } },
    );
    expect(next.counts.feature).toMatchObject({ unchanged: 1, withdrawn: 0 });
    expect(next.counts.situation).toMatchObject({ unchanged: 1, withdrawn: 1 });
    const live =
      await sql`SELECT id FROM conditions.feature WHERE tombstoned_at IS NULL ORDER BY id`;
    expect(live.map((r) => r["id"])).toEqual([
      "oc:feature:nl-ndw-flow:s1",
      "oc:feature:nl-ndw-flow:s2",
    ]);
  });

  it("refuses a poll holding more records of a class than a source may publish", async () => {
    await expect(
      writeSnapshot(
        sql,
        "nl-ndw-flow",
        { features: [featureDraft("s1"), featureDraft("s2"), featureDraft("s3")] },
        { ...ctx(T1), maxRowsPerClass: 2 },
      ),
    ).rejects.toThrow(/3 feature rows, exceeding publication limit 2/);
    await expect(
      writeSnapshot(
        sql,
        "nl-ndw-events",
        { situations: [situationDraft("a"), situationDraft("b"), situationDraft("c")] },
        { ...ctx(T1), maxRowsPerClass: 2 },
      ),
    ).rejects.toThrow(/3 situation rows, exceeding publication limit 2/);
    const [featureCountRow] = await sql`SELECT count(*)::int AS n FROM conditions.feature`;
    expect(featureCountRow?.["n"]).toBe(0);
  });

  it("publishes a first poll of more sites than the lock table holds", async () => {
    // A transaction's advisory locks share max_locks_per_transaction × max_connections
    // slots (6400 by default, with some slack); NDW's first poll writes ~30k sites.
    const sites = Array.from({ length: 30_000 }, (_, i) => featureDraft(`s${i}`, 1));
    const { result, queries } = await observeClassScans(() =>
      writeSnapshot(sql, "nl-ndw-flow", { features: sites }, ctx(T1, false)),
    );
    expect(result.counts.feature.created).toBe(30_000);
    expect(queries.map((q) => q.parameters)).toEqual([["nl-ndw-flow"]]);
  }, 240_000);

  it("rejects an invalid draft without losing the rest of the poll or its stored version", async () => {
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), situationDraft("b")] },
      ctx(T1),
    );
    const broken = situationDraft("b", { kind: "volcano" });
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("a"), broken, situationDraft("c")] },
      ctx(T2),
    );
    expect(summary.counts.situation).toMatchObject({ created: 1, unchanged: 1, withdrawn: 0 });
    expect(summary.rejected.map((r) => r.id)).toEqual(["oc:situation:nl-ndw-events:b"]);
    const [b] = await sql`SELECT kind, tombstone_reason FROM conditions.situation
      WHERE id = 'oc:situation:nl-ndw-events:b'`;
    expect(b).toEqual({ kind: "incident", tombstone_reason: null });
  });

  it("stores a record a poll repeats once, as its last copy says", async () => {
    const first = situationDraft("dup", { certainty: "possible" });
    const last = situationDraft("dup", { certainty: "observed" });
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [first, last] },
      ctx(T1),
    );
    expect(summary.counts.situation).toMatchObject({ created: 1 });
    const rows = await sql`SELECT certainty FROM conditions.situation`;
    expect(rows).toEqual([{ certainty: "observed" }]);
    expect(await revisions("situation", "oc:situation:nl-ndw-events:dup")).toEqual([
      { revision: 1, change_kinds: ["created"] },
    ]);
  });

  it("rejects a draft of another source, or one with a field no schema has", async () => {
    const foreign = situationDraft("x", {
      provenance: {
        ...(situationDraft("x")["provenance"] as object),
        sourceId: "be-flanders-events",
      },
    });
    const stray = situationDraft("y", { colour: "red" });
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [foreign, stray] },
      ctx(T1),
    );
    expect(summary.rejected.map((r) => r.id)).toEqual([
      "oc:situation:nl-ndw-events:x",
      "oc:situation:nl-ndw-events:y",
    ]);
    const [situationCountRow] = await sql`SELECT count(*)::int AS count FROM conditions.situation`;
    expect(situationCountRow?.["count"]).toBe(0);
  });

  it("stores offers with their promoted prices and subject", async () => {
    await writeSnapshot(sql, "de-parking", { offers: [offerDraft("day")] }, ctx(T4));
    const [row] =
      await sql`SELECT subject_class, subject_id, component_key, currency, min_price, max_price
      FROM conditions.offer`;
    expect(row).toEqual({
      subject_class: "feature",
      subject_id: "oc:feature:de-parking:p1",
      component_key: null,
      currency: "EUR",
      min_price: "2.5000",
      max_price: "20.0000",
    });
  });
});

describe("promoted columns", () => {
  it("hold exactly what each stored record says", async () => {
    const accident = situationDraft("a");
    accident["location"] = {
      ...(accident["location"] as object),
      admin: { country: "NL", subdivision: "NL-NH" },
    };
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [accident, roadworksDraft("w")] },
      ctx(T1),
    );
    await writeSnapshot(sql, "nl-ndw-flow", { features: [featureDraft("s1")] }, ctx(T1));
    await writeSnapshot(sql, "de-parking", { offers: [offerDraft("day")] }, ctx(T1));
    expect(
      await sql`SELECT kind, type, country, subdivision, source_id, source_record_id, severity, certainty, planned, valid_from
      FROM conditions.situation WHERE id = 'oc:situation:nl-ndw-events:a'`,
    ).toEqual([
      {
        kind: "incident",
        type: "accident",
        country: "NL",
        subdivision: "NL-NH",
        source_id: "nl-ndw-events",
        source_record_id: "a",
        severity: "major",
        certainty: "observed",
        planned: false,
        valid_from: new Date("2026-10-01T09:00:00Z"),
      },
    ]);
    for (const cls of ["situation", "feature", "offer"] as const) {
      const rows = await sql.unsafe(
        `SELECT *, ST_AsGeoJSON(geom)::jsonb AS geom FROM conditions.${cls}`,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expectPromotedColumns(cls, row, { geometry: "geojson", price: "string" });
      }
    }
  });
});

describe("the write seam", () => {
  it("seals a draft to a record whose content hash is the draft's own", () => {
    for (const draft of [
      situationDraft("a"),
      roadworksDraft("w"),
      featureDraft("f"),
      offerDraft("o"),
    ]) {
      const sealed = sealRecord(registry, draft, { instanceId: "x", revision: 7, recordedAt: T1 });
      expect(sealed.ok && sealed.value["contentHash"]).toBe(contentHash(draft));
    }
  });
});
