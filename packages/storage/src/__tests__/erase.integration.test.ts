import { readRecord, recordErasure, standingErasures } from "@openconditions/core/server";
import { buildRegistry, defineProperty, featureSubjectKey } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { historyModules } from "@openconditions/test-database/registry";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import {
  enforceErasures,
  eraseRecord,
  eraseRecords,
  eraseRecordWithOrigins,
  liftRecord,
} from "../erase.js";
import { conditionsOf, NAMING_PLACES, namingValues } from "../erasure-places.js";
import { publishSources, syncEventPublication } from "../publication.js";
import { upsertRecords, upsertSeries } from "../published-rows.js";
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
import { useStorageDatabase } from "./storage-database.integration.js";

type Rec = Record<string, unknown>;

/** The production registry with a property a reading has of a situation: the model allows one, and no module has it yet. */
const registry = buildRegistry([
  ...historyModules(productionModules),
  {
    name: "situation-readings",
    entries: [
      defineProperty({
        code: "test.situation_delay",
        domain: "roads",
        version: "1.0",
        description: "How long a situation delays whoever passes it.",
        result: { type: "quantity", unit: "s" },
        subjects: [{ kind: "situation" }],
      }),
    ],
  },
]);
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
    conditions.segment_profile, conditions.sensor_segment, conditions.sensor_baseline,
    conditions.sub_claim, conditions.report_evidence, conditions.reporter,
    conditions.feature_canonical, conditions.feature_link,
    conditions.observation_descriptor CASCADE`;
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
    const swept = { historyDays: 0 };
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
    const [columns] = await sql<Rec[]>`
      SELECT severity, severity_level, certainty, planned, validity_status, evidence_state,
             confidence_score, valid_from, geom FROM conditions.situation WHERE id = ${id}`;
    const nothing = [null, false, "unknown"];
    expect(
      Object.entries(columns!).filter(([, value]) => !nothing.includes(value as null)),
    ).toEqual([]);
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

/** Every row of every table, by its table, for whoever looks for a name in them. */
async function everything(): Promise<[string, string][]> {
  const tables = await sql<{ name: string }[]>`
    SELECT relname AS name FROM pg_class
     WHERE relnamespace = 'conditions'::regnamespace AND relkind = 'r'`;
  const rows = tables.map(async ({ name }): Promise<[string, string][]> => {
    const held = await sql<{ row: string }[]>`
      SELECT to_jsonb(t)::text AS row FROM ${sql(`conditions.${name}`)} t`;
    return held.map(({ row }) => [name, row]);
  });
  return (await Promise.all(rows)).flat();
}
/** The tables with a row that holds one of `words`. */
const saying = async (...words: string[]) =>
  [
    ...new Set(
      (await everything()).flatMap(([table, row]) =>
        words.some((word) => row.includes(word)) ? [table] : [],
      ),
    ),
  ].sort();

describe("a reading of a situation", () => {
  const draft = situationDraft("delayed");
  const id = draft["id"] as string;
  const delay = (at: string, value: number) =>
    observationDraft(
      "test.situation_delay",
      { type: "quantity", value, unit: "s" },
      { at, sourceId: EVENTS, subject: { kind: "situation", situationId: id } },
    );

  it("goes with it, and is kept out while the erasure stands", async () => {
    const stated = { situations: [draft], observations: [delay(T0, 300)] };
    expect((await poll(EVENTS, stated, T0)).rejected).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(1);

    expect(await eraseRecord(sql, { class: "situation", id }, context(T1))).toBe("erased");
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
    // Whoever was given the reading is told that it is gone, as for the situation.
    const told = await sql`SELECT record_class FROM conditions.federation_erasure ORDER BY 1`;
    expect(told.map((row) => row["record_class"])).toEqual(["observation", "situation"]);

    const again = { situations: [draft], observations: [delay(LATER, 300)] };
    expect(await poll(EVENTS, again, LATER)).toMatchObject({ erased: 2, rejected: [] });
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
  });

  it("cannot be stored by a writer that does not ask", async () => {
    await recordErasure(sql, id, T1);
    await expect(
      publishSources(sql, [EVENTS], (publication) =>
        upsertSeries(
          publication,
          EVENTS,
          ["subject_key"],
          [{ name: "situation_id", type: "text" }],
          [{ situation_id: id }],
          { returning: "series_id" },
        ),
      ),
    ).rejects.toThrow(/the operator erased/);
  });
});

it("names the peer that sent nothing but a reading of an erased situation", async () => {
  const id = "oc:situation:nl-ndw-events:theirs";
  await sql`
    INSERT INTO conditions.peer_series (origin, source_id, projection, subject_key, property,
      subject_kind, polled_state, template_hash, template)
    VALUES ('peer.example.org', ${EVENTS}, 'p', ${`situation:${id}`}, 'test.situation_delay',
            'situation', false, 'h', '{}')`;
  const ref = { class: "situation" as const, id };
  expect(await eraseRecordWithOrigins(sql, ref, context(T1))).toEqual({
    outcome: "erased",
    from: ["peer.example.org"],
  });
  await sql`DELETE FROM conditions.peer_series`;
});

describe("what a restored backup brought back of erased records", () => {
  const enforce = { registry, instanceId: "test.local", now: () => LATER };
  const gone = "oc:feature:nl-ndw-flow:zzgone";
  const ended = "oc:situation:nl-ndw-events:zzgone";
  const other = situationDraft("stays", {
    relations: [{ ref: { class: "situation", id: ended }, relation: "related" }],
  });
  const key = `feature:${gone}`;

  /** Everything that can be about a record which is not in the backup itself. */
  async function seed() {
    const queue = situationDraft("zzqueue", {
      id: `oc:situation:${FLOW}:zzgone:congestion`,
      headline: [{ lang: "nl", text: "File" }],
      provenance: {
        ...(featureDraft("zzgone")["provenance"] as Rec),
        origin: "derived",
        derivedFrom: {
          records: [{ class: "feature", id: gone }],
          method: "los_threshold",
          version: "1",
        },
      },
    });
    const offer = offerDraft("zzoffer", { subject: { class: "feature", id: gone } });
    const reading = observationDraft(
      "traffic.speed",
      { type: "quantity", value: 41.5, unit: "km/h" },
      { at: T0, aggregation: "mean", subject: { kind: "feature", featureId: gone } },
    );
    const past = situationDraft("past", {
      headline: [{ lang: "nl", text: "Eerder" }],
      relations: [{ ref: { class: "situation", id: ended }, relation: "related" }],
    });
    for (const { rejected } of [
      await poll(EVENTS, { situations: [other, past] }, T0),
      await poll(
        EVENTS,
        { situations: [other, { ...past, relations: undefined }] },
        "2026-10-01T10:01:00.000Z",
      ),
      await poll(FLOW, { situations: [queue], observations: [reading] }, T0),
      await poll("de-parking", { offers: [offer] }, T0),
    ]) {
      expect(rejected).toEqual([]);
    }
    await sql`INSERT INTO conditions.sensor_segment
      (subject_key, segment_id, from_fraction, to_fraction, location_hash, offset_m, matched_at)
      VALUES (${key}, '1:f', 0, 1, 'x', 0, now())`;
  }

  it("goes however it is known: by what is of it, about it, made from it or refers to it", async () => {
    await seed();
    await recordErasure(sql, gone, T1);
    await recordErasure(sql, ended, T1);
    expect(await enforceErasures(sql, enforce)).toBe(2);
    // The ended queue is named after the site it was derived from: its row alone says that it ended.
    expect(await saying("zzgone")).toEqual(["situation"]);
    expect(await saying("41.5", "File")).toEqual([]);
    expect(await idsOf("situation")).toEqual(["oc:situation:nl-ndw-events:past", other["id"]]);
    expect(await idsOf("offer")).toEqual([]);
    expect(await enforceErasures(sql, enforce)).toBe(0);
  });

  it("is found by its past alone", async () => {
    await seed();
    await sql`DELETE FROM conditions.record_relation WHERE to_id = ${ended}`;
    await sql`UPDATE conditions.situation SET record = record - 'relations'`;
    expect(await saying(ended)).toEqual(["federation_outbox", "situation_revision"]);
    await recordErasure(sql, ended, T1);
    expect(await enforceErasures(sql, enforce)).toBe(1);
    expect(await saying(ended)).toEqual([]);
    expect(await enforceErasures(sql, enforce)).toBe(0);
  });

  it("is taken out of the past of every class that referred to it", async () => {
    const relations = [{ ref: { class: "situation", id: ended }, relation: "related" }];
    const { provenance } = situationDraft("zzsite");
    const past = async (now: string, over: Rec) => {
      const site = { id: `oc:feature:${EVENTS}:zzsite`, provenance, ...over };
      const { rejected } = await poll(
        EVENTS,
        {
          situations: [situationDraft("zzpast", over)],
          features: [featureDraft("zzsite", 1, site)],
        },
        now,
      );
      expect(rejected).toEqual([]);
    };
    await past(T0, { relations });
    await past(T1, { relations: undefined });
    expect(await saying(ended)).toEqual([
      "feature_revision",
      "federation_outbox",
      "situation_revision",
    ]);
    await eraseRecord(sql, { class: "situation", id: ended }, context(LATER));
    expect(await saying(ended)).toEqual([]);
  });

  it("is told by what it said from then on, also under another id", async () => {
    const draft = situationDraft("restored");
    const id = draft["id"] as string;
    await poll(EVENTS, { situations: [draft] }, T0);
    await recordErasure(sql, id, T1);
    await enforceErasures(sql, enforce);
    const renamed = situationDraft("renamed");
    expect((await poll(EVENTS, { situations: [renamed] }, LATER)).erased).toBe(1);
    expect(await idsOf("situation")).toEqual([]);
  });

  it("goes with the decision that repeats its erasure, which several records share", async () => {
    await seed();
    const draft = situationDraft("restored");
    await poll(EVENTS, { situations: [other, draft] }, "2026-10-01T10:02:00.000Z");
    const ids = [gone, ended, draft["id"] as string];
    const revisions: number[] = [];
    const found = await eraseRecords(sql, ids, context(T1), async (_tx, { revision }) => {
      revisions.push(revision);
    });
    expect(found).toMatchObject({ held: true, stood: false });
    expect(await saying("zzgone")).toEqual(["situation"]);
    expect(await idsOf("situation")).toEqual([other["id"]]);
    // Said again, it stands already, and what is to be recorded with it still is.
    const again = await eraseRecords(sql, ids, context(LATER), async (_tx, { revision }) => {
      revisions.push(revision);
    });
    expect(again).toMatchObject({ held: false, stood: true });
    expect(revisions).toHaveLength(2);
    expect(await enforceErasures(sql, enforce)).toBe(0);
  });
});

describe("the erasure of a record something else was made from", () => {
  const site = featureDraft("s9", 1, { relations: undefined });
  const id = site["id"] as string;

  it("leaves no reference to what went with it", async () => {
    const queue = situationDraft("s9:congestion", {
      id: `oc:situation:${FLOW}:s9:congestion`,
      headline: [{ lang: "nl", text: "File" }],
      provenance: {
        ...(site["provenance"] as Rec),
        origin: "derived",
        recordId: "s9:congestion",
        derivedFrom: { records: [{ class: "feature", id }], method: "los_threshold", version: "1" },
      },
    });
    const beside = situationDraft("beside", {
      relations: [{ ref: { class: "situation", id: queue["id"] }, relation: "caused_by" }],
    });
    await poll(FLOW, { features: [site], situations: [queue] }, T0);
    await poll(EVENTS, { situations: [beside] }, T0);
    await eraseRecord(sql, { class: "feature", id }, context(T1));
    expect(await idsOf("situation")).toEqual([beside["id"]]);
    // Named after the site, only its own row may hold the name.
    const naming = (await everything()).filter(([, row]) => row.includes("s9:congestion"));
    expect(naming.map(([table]) => table)).toEqual(["situation"]);
  });

  it("leaves the journal of a tariff that moved to another site", async () => {
    await poll(FLOW, { features: [site] }, T0);
    const at = (subject: string) =>
      offerDraft("moved", { subject: { class: "feature", id: subject } });
    await syncEventPublication(sql, ["situation", "offer"]);
    await poll("de-parking", { offers: [at(id)] }, T0);
    await poll("de-parking", { offers: [at("oc:feature:nl-ndw-flow:s2")] }, T1);
    await eraseRecord(sql, { class: "feature", id }, context(T1));
    await syncEventPublication(sql, ["situation"]);
    expect(await idsOf("offer")).toEqual([at(id)["id"]]);
    expect(await saying(`${id}"`)).toEqual(["feature"]);
    // Peers would keep what is erased by its place out for good, and this tariff stands.
    const told = await sql`SELECT record_class FROM conditions.federation_erasure`;
    expect(told.map((row) => row["record_class"])).toEqual(["feature"]);
  });

  it("looks into the journal by its indexes alone", async () => {
    const places = NAMING_PLACES.filter(({ part }) => part === "history");
    expect(places).toHaveLength(3);
    for (const place of places) {
      const plan = await sql.begin(async (tx) => {
        await tx`SET LOCAL enable_seqscan = off`;
        return tx.unsafe<Rec[]>(
          `EXPLAIN WITH given AS (SELECT $1::text[], $2::text[], $3::text[])
           SELECT 1 FROM conditions.${place.table} r WHERE ${conditionsOf(place)}`,
          namingValues([id]),
        );
      });
      const text = plan.map((row) => row["QUERY PLAN"]).join("\n");
      const named = /record_id|subject,id|derivedFrom/.exec(place.naming)?.[0];
      expect(text, place.naming).toMatch(new RegExp(`Index Cond: .*${named}`));
    }
  });

  it("takes the relations along that outlived the record they are of", async () => {
    for (const [from, to] of [
      [id, "oc:feature:nl-ndw-flow:s2"],
      ["oc:situation:nl-ndw-events:dropped", id],
    ]) {
      await sql`INSERT INTO conditions.record_relation (from_class, from_id, relation, to_class, to_id)
        VALUES ('situation', ${from!}, 'related', 'feature', ${to!})`;
    }
    expect(await eraseRecord(sql, { class: "feature", id }, context(T1))).toBe("erased");
    expect(await saying(`${id}"`)).toEqual([]);
  });

  it("finds a tariff the journal alone still holds", async () => {
    await syncEventPublication(sql, ["situation", "offer"]);
    await poll(
      "de-parking",
      { offers: [offerDraft("journalled", { subject: { class: "feature", id } })] },
      T0,
    );
    await syncEventPublication(sql, ["situation"]);
    await sql`DELETE FROM conditions.offer`;
    expect(await eraseRecord(sql, { class: "feature", id }, context(T1))).toBe("erased");
    expect(await saying("journalled")).toEqual([]);
  });

  it("finds the road of a site whose id has the delimiter of a component in it", async () => {
    const hashed = "oc:feature:nl-ndw-flow:zz#1é";
    for (const table of ["sensor_segment", "sensor_baseline"]) {
      await sql`DELETE FROM ${sql(`conditions.${table}`)}`;
    }
    const bind = () => sql`INSERT INTO conditions.sensor_segment
      (subject_key, segment_id, from_fraction, to_fraction, location_hash, offset_m, matched_at)
      VALUES (${featureSubjectKey(hashed)}, '1:f', 0, 1, 'x', 0, now())`;
    await bind();
    expect(await eraseRecord(sql, { class: "feature", id: hashed }, context(T1))).toBe("erased");
    expect(await saying("zz#1é")).toEqual([]);
    // And the other way round, from the key to the erased id.
    await bind();
    expect(
      await enforceErasures(sql, { registry, instanceId: "test.local", now: () => LATER }),
    ).toBe(1);
    expect(await saying("zz#1é")).toEqual([]);
  });
});
