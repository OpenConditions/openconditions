import type { RevisionedClass } from "@openconditions/core/server";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { publishSources } from "../publication.js";
import { upsertRecords } from "../published-rows.js";
import { rowOf } from "../record-rows.js";
import { writeRecord } from "../write-record.js";
import {
  CLASS_COLUMNS,
  type SnapshotDrafts,
  tombstoneRecords,
  type WriteContext,
  writeSnapshot,
} from "../write-records.js";
import { featureDraft, observationDraft, offerDraft, situationDraft } from "./drafts.js";
import { registry } from "./facility-fixtures.js";

/**
 * A feed's reader states what it likes, the ids of other feeds' records
 * among it. Whatever it says, it can neither replace nor withdraw one.
 */
type Rec = Record<string, unknown>;

const INTRUDER = "xx-intruder-events";
const at = (minute: number) => `2026-10-01T10:0${minute}:00.000Z`;
const ctx = (minute: number, over: Partial<WriteContext> = {}): WriteContext => ({
  registry,
  instanceId: "test.example.org",
  now: at(minute),
  complete: true,
  ...over,
});

const CASES: readonly { cls: RevisionedClass; key: keyof SnapshotDrafts; draft: Rec }[] = [
  { cls: "situation", key: "situations", draft: situationDraft("s1") },
  { cls: "feature", key: "features", draft: featureDraft("s1") },
  { cls: "offer", key: "offers", draft: offerDraft("o1") },
];
const ownerOf = (draft: Rec) => (draft["provenance"] as { sourceId: string }).sourceId;
/** The draft as the intruder states it: its own by name, the other's by id. */
const stolen = (draft: Rec): Rec => ({
  ...draft,
  provenance: { ...(draft["provenance"] as Rec), sourceId: INTRUDER },
});

let db: TestDatabase;
let sql: postgres.Sql;
beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(at(0)),
  });
}, 120_000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  for (const table of [
    "situation_revision",
    "situation_effect",
    "situation",
    "feature_revision",
    "feature_component",
    "feature_canonical",
    "feature",
    "offer_revision",
    "offer",
    "record_relation",
    "observation_latest",
    "observation_revision",
    "observation",
    "federation_outbox",
    "federation_erasure",
    "source_publication",
  ]) {
    await sql.unsafe(`DELETE FROM conditions.${table}`);
  }
});

/** All that is stored of a class, its history and its relations. */
async function stored(cls: RevisionedClass) {
  const rows = await sql.unsafe(`SELECT * FROM conditions.${cls} ORDER BY id`);
  const revisions = await sql.unsafe(`SELECT * FROM conditions.${cls}_revision ORDER BY 1, 2`);
  const relations = await sql`SELECT * FROM conditions.record_relation ORDER BY from_id, to_id`;
  const components = await sql`SELECT * FROM conditions.feature_component ORDER BY 1, 2`;
  return JSON.stringify({ rows, revisions, relations, components });
}

describe.each(CASES)("a $cls of another source", ({ cls, key, draft }) => {
  const id = draft["id"] as string;

  test("is not taken over under its id, nor withdrawn by the next poll", async () => {
    await writeSnapshot(sql, ownerOf(draft), { [key]: [draft] }, ctx(0));
    // Its history may be pruned, which no longer tells who wrote it first.
    const before = await stored(cls);
    const summary = await writeSnapshot(sql, INTRUDER, { [key]: [stolen(draft)] }, ctx(1));
    expect(summary.rejected).toEqual([
      expect.objectContaining({ class: cls, id, issues: [expect.objectContaining({})] }),
    ]);
    expect(JSON.stringify(summary.rejected)).toMatch(/is not one of xx-intruder-events/);
    await writeSnapshot(sql, INTRUDER, { [key]: [] }, ctx(2));
    expect(await stored(cls)).toBe(before);
    expect(await writeRecord(sql, { draft: stolen(draft) }, ctx(3))).toMatchObject({
      status: "rejected",
      id,
    });
    expect(await stored(cls)).toBe(before);
  });

  test("is refused by the row itself where a writer did not check", async () => {
    await writeSnapshot(sql, ownerOf(draft), { [key]: [draft] }, ctx(0));
    const before = await stored(cls);
    const [row] = await sql.unsafe<{ record: Rec }[]>(`SELECT record FROM conditions.${cls}`);
    const forged = stolen(row!.record);
    await expect(
      publishSources(sql, [INTRUDER], (publication) =>
        upsertRecords(publication, INTRUDER, cls, CLASS_COLUMNS[cls], [rowOf(cls, forged)]),
      ),
    ).rejects.toThrow(/are another source's/);
    await publishSources(sql, [INTRUDER], (publication) =>
      tombstoneRecords(publication, INTRUDER, cls, [id], "withdrawn", ctx(1)),
    );
    expect(await stored(cls)).toBe(before);
    expect(
      await sql`SELECT 1 FROM conditions.source_publication WHERE source_id = ${INTRUDER}`,
    ).toHaveLength(0);
  });

  test("keeps its own relations when another record names it, and when that one ends", async () => {
    await writeSnapshot(sql, ownerOf(draft), { [key]: [draft] }, ctx(0));
    const before = await stored(cls);
    const own = {
      ...stolen(situationDraft("own")),
      id: `oc:situation:${INTRUDER}:own`,
      relations: [{ ref: { class: cls, id }, relation: "supersedes" }],
    };
    const summary = await writeSnapshot(sql, INTRUDER, { situations: [own] }, ctx(1));
    expect(summary.rejected).toEqual([]);
    await writeSnapshot(sql, INTRUDER, { situations: [] }, ctx(2));
    await sql`DELETE FROM conditions.situation_revision WHERE situation_id = ${own.id}`;
    await sql`DELETE FROM conditions.situation WHERE id = ${own.id}`;
    expect(await stored(cls)).toBe(before);
  });
});

describe("a reading", () => {
  const site = featureDraft("s1");
  const speed = (over: Parameters<typeof observationDraft>[2] = {}) =>
    observationDraft("traffic.speed", { type: "quantity", value: 80, unit: "km/h" }, over);
  const latest = async () =>
    JSON.stringify(await sql`SELECT * FROM conditions.observation_latest ORDER BY series_id`);

  const mine = () =>
    writeSnapshot(sql, "nl-ndw-flow", { features: [site], observations: [speed()] }, ctx(0));

  test("is refused under another source's id", async () => {
    await mine();
    const before = await latest();
    const summary = await writeSnapshot(
      sql,
      INTRUDER,
      { observations: [stolen(speed())] },
      ctx(1, { statesComplete: true, restatesTransient: true }),
    );
    expect(summary.rejected).toHaveLength(1);
    expect(await latest()).toBe(before);
  });

  test("stands beside another source's reading of the same feature, and ends with its own poll", async () => {
    await mine();
    const before = await latest();
    await writeSnapshot(sql, INTRUDER, { observations: [speed({ sourceId: INTRUDER })] }, ctx(1));
    const own = async (source: string) =>
      (await sql`SELECT 1 FROM conditions.observation_latest WHERE source_id = ${source}`).length;
    expect([await own(INTRUDER), await own("nl-ndw-flow")]).toEqual([1, 1]);
    await sql`DELETE FROM conditions.observation_latest WHERE source_id = ${INTRUDER}`;
    expect(await latest()).toBe(before);
  });

  test("is not corrected by another source", async () => {
    await mine();
    const before = await latest();
    const correction = {
      featureId: site["id"] as string,
      property: "traffic.speed",
      measuredAt: at(1),
      rank: "1",
      signature: "x",
      suppressed: true,
    };
    await writeSnapshot(sql, INTRUDER, {}, ctx(1, { observationRevisions: [correction] }));
    expect(await latest()).toBe(before);
  });
});
