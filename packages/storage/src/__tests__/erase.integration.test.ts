import { readRecord, recordErasure, standingErasures } from "@openconditions/core/server";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { enforceErasures, eraseRecord, liftRecord } from "../erase.js";
import { publishSources } from "../publication.js";
import { upsertRecords } from "../published-rows.js";
import { rowOf } from "../record-rows.js";
import { sweepRecords } from "../sweep.js";
import { writeRecord } from "../write-record.js";
import {
  CLASS_COLUMNS,
  loadRecords,
  type SnapshotDrafts,
  writeSnapshot,
} from "../write-records.js";
import { featureDraft, observationDraft, offerDraft, situationDraft } from "./drafts.js";
import { historyRegistry } from "./history-registry.js";
import { useStorageDatabase } from "./storage-database.integration.js";

type Rec = Record<string, unknown>;

const registry = historyRegistry();
const T0 = "2026-10-01T10:00:00.000Z";
const T1 = "2026-10-01T10:05:00.000Z";
const LATER = "2026-10-01T10:10:00.000Z";
const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";
const context = (now: string) => ({ registry, instanceId: "test.local", now });

let sql: postgres.Sql;
useStorageDatabase(registry, T0, (db) => {
  sql = db.sql;
});

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.observation, conditions.federation_tombstone,
    conditions.record_relation, conditions.federation_erasure, conditions.federation_outbox, conditions.segment_speed,
    conditions.segment_profile, conditions.sensor_segment, conditions.sensor_baseline CASCADE`;
});

const poll = (source: string, drafts: SnapshotDrafts, now: string, complete = true) =>
  writeSnapshot(sql, source, drafts, { ...context(now), complete });

const idsOf = async (cls: "situation" | "feature" | "offer") =>
  (
    await sql.unsafe<{ id: string }[]>(
      `SELECT id FROM conditions.${cls} WHERE tombstoned_at IS NULL ORDER BY id`,
    )
  ).map((r) => r.id);

describe("an erased record", () => {
  const draft = situationDraft("e1");
  const id = draft["id"] as string;
  const other = situationDraft("other", { headline: [{ lang: "nl", text: "Iets anders" }] });
  const erase = () => eraseRecord(sql, { class: "situation", id }, context(T1));

  it("stays away whatever brings it back, until it is lifted", async () => {
    await poll(EVENTS, { situations: [draft, other] }, T0);
    expect(await erase()).toBe("erased");
    const attempts: [string, Rec][] = [
      ["as it was", draft],
      ["in other words", { ...draft, headline: [{ lang: "nl", text: "Nieuw" }] }],
      [
        "as another kind",
        { ...draft, kind: "closure", type: "closure", details: { kind: "closure", v: 1 } },
      ],
      [
        "as an on-demand answer",
        {
          ...draft,
          provenance: { ...(draft["provenance"] as Rec), accessMode: "on_demand" },
          freshness: { fetchedAt: T0, expiresAt: "2026-10-01T12:00:00.000Z" },
        },
      ],
    ];
    const keptOut = async () => {
      for (const [how, stated] of attempts) {
        const { erased, rejected } = await poll(EVENTS, { situations: [stated, other] }, LATER);
        // No fault of the poll: one that refuses a rejected record goes on.
        expect({ erased, rejected }, how).toEqual({ erased: 1, rejected: [] });
        expect(await writeRecord(sql, { draft: stated }, context(LATER)), how).toMatchObject({
          status: "rejected",
        });
        expect(await idsOf("situation"), how).toEqual([other["id"]]);
      }
    };
    await keptOut();
    // The row that said it was erased goes with the history window; the erasure does not.
    const swept = { maxAgeSec: 3600, historyDays: 0 };
    await sweepRecords(sql, { ...context("2026-10-01T10:30:00.000Z"), ...swept });
    expect(await sql`SELECT 1 FROM conditions.situation WHERE id = ${id}`).toHaveLength(0);
    await keptOut();

    expect(await liftRecord(sql, id)).toBe(true);
    await poll(EVENTS, { situations: [draft, other] }, LATER);
    expect(await idsOf("situation")).toEqual([id, other["id"]]);
  });

  it("is told when its publisher says the same under another id, and not when it says something else", async () => {
    const beside = situationDraft("e0");
    await poll(EVENTS, { situations: [draft, beside, other] }, T0);
    await erase();
    const renamed = situationDraft("e1-renamed-again");
    const reworded = situationDraft("e2", {
      headline: [{ lang: "nl", text: "Ongeval, rijstrook dicht" }],
    });
    expect(
      (await poll(EVENTS, { situations: [beside, renamed, reworded, other] }, LATER)).erased,
    ).toBe(1);
    // One that stood beside it is another report to its publisher, and stays.
    expect(await idsOf("situation")).toEqual([beside["id"], reworded["id"], other["id"]]);
  });

  it("is nowhere but in what tells of its erasure", async () => {
    await poll(EVENTS, { situations: [draft] }, T0);
    await erase();
    const left = await sql<
      { record: Rec }[]
    >`SELECT record FROM conditions.situation WHERE id = ${id}`;
    expect(JSON.stringify(left)).not.toContain("Ongeval");
    const [row] = await sql`SELECT position FROM conditions.situation WHERE id = ${id}`;
    expect(row?.["position"]).toBeDefined();
    const events = await sql`
      SELECT operation, position, record_id, snapshot, tombstone_reason FROM conditions.federation_outbox`;
    expect(events).toEqual([
      {
        operation: "erase",
        position: row?.["position"],
        record_id: null,
        snapshot: null,
        tombstone_reason: null,
      },
    ]);
    expect(await sql`SELECT position FROM conditions.federation_erasure`).toEqual([row]);
    const [kept] = await sql<Rec[]>`SELECT * FROM conditions.federation_tombstone`;
    expect(JSON.stringify(kept)).not.toContain("e1");
  });

  it("is named by no other record, nor by what one that refers to it was or ended as", async () => {
    const to = { relations: [{ ref: { class: "situation", id }, relation: "related" }] };
    const gone = situationDraft("gone", to);
    const reworded = { ...other, headline: [{ lang: "nl", text: "Weer iets anders" }] };
    await poll(EVENTS, { situations: [draft, { ...other, ...to }, gone] }, T0);
    await poll(EVENTS, { situations: [draft, reworded] }, "2026-10-01T10:02:00.000Z");
    expect(await idsOf("situation")).toEqual([id, other["id"]]);
    const told = async () =>
      sql`SELECT record_id, operation FROM conditions.federation_outbox
           WHERE record_id <> ${id} ORDER BY seq`;
    const before = await told();

    expect(await erase()).toBe("erased");
    expect(await readRecord(sql, "situation", id)).toBeUndefined();
    expect(await readRecord(sql, "situation", gone["id"] as string)).toMatchObject({
      revision: 2,
      tombstone: { reason: "withdrawn" },
    });
    for (const table of [
      "situation",
      "situation_revision",
      "federation_outbox",
      "record_relation",
    ]) {
      const rows = await sql<Rec[]>`SELECT * FROM ${sql(`conditions.${table}`)}`;
      const naming = rows.filter((row) => JSON.stringify(row).includes(`${id}"`));
      // Only its own row. Peers are told by position alone.
      expect(naming.length, table).toBe(table === "situation" ? 1 : 0);
    }
    // What they were and how they ended is still told.
    expect(await told()).toEqual(before);
  });

  it("tells peers whether anything they were given named it", async () => {
    const to = { relations: [{ ref: { class: "situation", id }, relation: "related" }] };
    const referred = async () =>
      (await sql`SELECT referred FROM conditions.federation_erasure`).map((r) => r["referred"]);
    await poll(EVENTS, { situations: [draft, other] }, T0);
    await erase();
    expect(await referred()).toEqual([false]);

    await sql`TRUNCATE conditions.situation, conditions.federation_erasure,
      conditions.federation_tombstone, conditions.federation_outbox CASCADE`;
    await poll(EVENTS, { situations: [draft, { ...other, ...to }] }, T0);
    await erase();
    expect(await referred()).toEqual([true]);

    // Only an event still names it: the record itself no longer does.
    await sql`TRUNCATE conditions.situation, conditions.federation_erasure,
      conditions.federation_tombstone, conditions.federation_outbox CASCADE`;
    await poll(EVENTS, { situations: [draft, { ...other, ...to }] }, T0);
    await poll(EVENTS, { situations: [draft, other] }, "2026-10-01T10:02:00.000Z");
    await erase();
    expect(await referred()).toEqual([true]);
  });

  it("cannot be stored by a writer that does not ask", async () => {
    await poll(EVENTS, { situations: [draft] }, T0);
    const [stored] = (await sql.begin((tx) => loadRecords(tx, EVENTS, "situation", [id]))).values();
    await erase();
    await expect(
      publishSources(sql, [EVENTS], (publication) =>
        upsertRecords(publication, EVENTS, "situation", CLASS_COLUMNS.situation, [
          rowOf("situation", stored as Rec),
        ]),
      ),
    ).rejects.toThrow(/the operator erased/);
  });

  it("goes when a restored backup brought it back beside its erasure", async () => {
    await poll(EVENTS, { situations: [draft, other] }, T0);
    await recordErasure(sql, id, T1);
    const enforce = { registry, instanceId: "test.local", now: () => LATER };
    expect(await enforceErasures(sql, enforce)).toBe(1);
    expect(await idsOf("situation")).toEqual([other["id"]]);
    expect(await enforceErasures(sql, enforce)).toBe(0);
  });
});

describe("an erased feature", () => {
  const site = featureDraft("s1", 1, { relations: undefined });
  const id = site["id"] as string;
  const key = `feature:${id}`;
  const beside = featureDraft("s2", 1, {
    relations: [{ ref: { class: "feature", id }, relation: "related" }],
  });
  const reading = (at: string, value: number) =>
    observationDraft(
      "traffic.speed",
      { type: "quantity", value, unit: "km/h" },
      { at, aggregation: "mean" },
    );
  const offer = offerDraft("o1", { subject: { class: "feature", id } });
  const queue = situationDraft("s1:congestion", {
    id: `oc:situation:${FLOW}:s1:congestion`,
    kind: "congestion",
    type: "congestion",
    effects: [],
    details: { kind: "congestion", v: 1, los: "queuing", derivedFrom: { class: "feature", id } },
    provenance: {
      ...(featureDraft("s1")["provenance"] as Rec),
      origin: "derived",
      recordId: "s1:congestion",
      derivedFrom: { records: [{ class: "feature", id }], method: "los_threshold", version: "1" },
    },
  });
  const flow = (at: string) => ({
    features: [site, beside],
    observations: [reading(at, 40)],
    situations: [queue],
  });

  it("takes all that is about it along, and keeps that out as well", async () => {
    expect((await poll(FLOW, flow(T0), T0)).rejected).toEqual([]);
    expect((await poll("de-parking", { offers: [offer] }, T0)).rejected).toEqual([]);
    const [series] = await sql`SELECT series_id FROM conditions.observation_latest`;
    await sql`INSERT INTO conditions.observation_rollup_hourly
      (series_id, hour_utc, min, max, mean, sample_count)
      VALUES (${series!["series_id"]}, '2026-10-01T09:00:00Z', 40, 40, 40, 1)`;
    await sql`INSERT INTO conditions.sensor_segment
      (subject_key, segment_id, from_fraction, to_fraction, location_hash, offset_m, matched_at)
      VALUES (${key}, '1:f', 0, 1, 'x', 0, now())`;
    await sql`INSERT INTO conditions.sensor_baseline
      (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
      VALUES (${key}, ${FLOW}, -1, -1, 90, 'native', 0, now())`;
    await sql`INSERT INTO conditions.segment_speed
      (segment_id, from_fraction, to_fraction, los, confidence, contributing, is_estimated)
      VALUES ('1:f', 0, 1, 'heavy', 'measured', ${[FLOW]}, false),
             ('2:f', 0, 1, 'heavy', 'estimated', ${[FLOW]}, true),
             ('3:f', 0, 1, 'heavy', 'measured', ${[FLOW]}, false)`;
    await sql`INSERT INTO conditions.segment_profile
      (segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph, sample_count, computed_at)
      VALUES ('1:f', 0, 1, 1, 8, 50, 30, now()), ('3:f', 0, 1, 1, 8, 50, 30, now())`;

    expect(await eraseRecord(sql, { class: "feature", id }, context(T1))).toBe("erased");

    expect(await idsOf("feature")).toEqual([beside["id"]]);
    expect(await idsOf("situation")).toEqual([]);
    expect(await idsOf("offer")).toEqual([]);
    for (const table of [
      "observation_latest",
      "observation",
      "observation_rollup_hourly",
      "sensor_segment",
      "sensor_baseline",
      "record_relation",
    ]) {
      expect(await sql`SELECT 1 FROM ${sql(`conditions.${table}`)}`, table).toHaveLength(0);
    }
    // Speeds and profiles its readings went into go; those of other roads stay.
    for (const table of ["segment_speed", "segment_profile"]) {
      const roads = await sql`SELECT segment_id FROM ${sql(`conditions.${table}`)}`;
      expect(roads, table).toEqual([{ segment_id: "3:f" }]);
    }
    // What only referred to it stays, and names it nowhere, nor do its earlier revisions.
    for (const table of ["feature_revision", "feature_canonical"]) {
      const rows = await sql`SELECT * FROM ${sql(`conditions.${table}`)}`;
      expect(JSON.stringify(rows), table).not.toContain(`${id}"`);
    }
    const [referring] = await sql<{ record: Rec; revision: number }[]>`
      SELECT record, revision FROM conditions.feature WHERE id = ${beside["id"] as string}`;
    expect(referring).toMatchObject({ revision: 2, record: { revision: 2 } });
    expect(referring!.record).not.toHaveProperty("relations");

    const next = await poll(FLOW, flow(LATER), LATER);
    await poll("de-parking", { offers: [offer] }, LATER);
    expect(next).toMatchObject({ erased: 3, rejected: [] });
    // The reference its publisher goes on stating makes no revision of every poll.
    expect(next.counts.feature).toMatchObject({ unchanged: 1, updated: 0 });
    expect(await idsOf("offer")).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);

    await liftRecord(sql, id);
    expect((await standingErasures(sql)).none).toBe(true);
    await poll(FLOW, flow(LATER), LATER);
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(1);
    expect(await idsOf("situation")).toEqual([queue["id"]]);
  });
});
