import { readSeries, seriesKeyOf } from "@openconditions/core";
import {
  readLatestObservation,
  readObservationHistory,
  readObservationNeighbours,
  readRecord,
  readRevisions,
} from "@openconditions/core/server";
import { sealRecord } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { describe, expect, it } from "vitest";
import { writeSnapshot } from "../write-records.js";
import { observationDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

let sql: postgres.Sql;
const registry = productionRegistry();
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:05:05.000Z";
const PAYLOAD = "d".repeat(64);

useStorageDatabase(registry, T1, (db) => {
  sql = db.sql;
});

const ctx = (now: string) => ({ registry, instanceId: "test.local", now, complete: true });

describe("record readers", () => {
  it("read a stored record and its revisions, oldest first", async () => {
    await writeSnapshot(sql, "nl-ndw-events", { situations: [situationDraft("a")] }, ctx(T1));
    const worse = situationDraft("a", { certainty: "likely" });
    await writeSnapshot(sql, "nl-ndw-events", { situations: [worse] }, ctx(T2));
    const record = await readRecord(sql, "situation", "oc:situation:nl-ndw-events:a");
    expect(record).toMatchObject({ certainty: "likely", revision: 2, recordedAt: T2 });
    expect(record).not.toHaveProperty("evidence");
    const db = {
      execute: async <T>(query: string, params: unknown[] = []) =>
        (await sql.unsafe(query, params as never[])) as T,
    };
    const id = "oc:situation:nl-ndw-events:a";
    const revisions = await readRevisions(db, "situation", id, 10);
    expect(revisions.map((r) => [r.revision, r.changeKinds, r.record["certainty"]])).toEqual([
      [1, ["created"], "observed"],
      [2, ["classification_change"], "likely"],
    ]);
    const [newest, ...older] = await readRevisions(db, "situation", id, 1);
    expect([newest?.revision, older]).toEqual([2, []]);
    expect(await readRecord(sql, "situation", "oc:situation:nl-ndw-events:none")).toBeUndefined();
  });

  it("merge a situation's materialised evidence back into it", async () => {
    const seed = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("evidence")] },
      { ...ctx(T1), complete: false },
    );
    expect(seed.counts.situation.created).toBe(1);
    await sql`UPDATE conditions.situation
      SET evidence_state = 'corroborated', confidence_score = 0.8, routing_eligible = false,
          corroborations = 2
      WHERE id = 'oc:situation:nl-ndw-events:evidence'`;
    expect(
      (await readRecord(sql, "situation", "oc:situation:nl-ndw-events:evidence"))?.["evidence"],
    ).toEqual({
      state: "corroborated",
      confidenceScore: 0.8,
      routingEligible: false,
      corroborations: 2,
    });
  });

  it("read a series' latest reading and its history, with the payload each came from", async () => {
    const [attemptRow] = await sql`
      INSERT INTO conditions.source_poll_attempt (source, attempted_at, finished_at, outcome,
        network_validated, published, payload_hashes)
      VALUES ('nl-ndw-flow', ${T1}, ${T1}, 'changed', true, true, ARRAY[${PAYLOAD}]) RETURNING id`;
    if (!attemptRow) throw new Error("expected source_poll_attempt row");
    const fetchId = attemptRow["id"];
    const reading = (value: number, at: string) =>
      observationDraft(
        "traffic.speed",
        { type: "quantity", value, unit: "km/h" },
        {
          at,
          provenance: {
            ...(observationDraft("traffic.speed", {})["provenance"] as object),
            rawRef: { hash: PAYLOAD },
          },
        },
      );
    await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        observations: [
          reading(90, "2026-10-01T09:58:00.000Z"),
          reading(70, "2026-10-01T09:59:00.000Z"),
        ],
      },
      { ...ctx(T1), fetchId: Number(fetchId), payloadHashes: [PAYLOAD] },
    );
    const key = seriesKeyOf(reading(70, "2026-10-01T09:59:00.000Z"));
    expect((await readLatestObservation(sql, key))?.["result"]).toEqual({
      type: "quantity",
      value: 70,
      unit: "km/h",
    });
    const history = await readObservationHistory(sql, registry, key, {
      from: "2026-10-01T00:00:00Z",
      to: "2026-10-02T00:00:00Z",
    });
    expect(history.map((o) => (o["result"] as { value: number }).value)).toEqual([90, 70]);
    expect(history[0]!["provenance"]).toMatchObject({ rawRef: { hash: PAYLOAD } });
  });
});

it.each([false, true])(
  "keeps the acquired identity, hash and credit across a move and a historical correction (newest first %s)",
  async (reverse) => {
    const subject = { kind: "feature", featureId: `oc:feature:nl-ndw-flow:move-${reverse}` };
    const make = (at: string, longitude: number, recordId: string, license: string) =>
      observationDraft(
        "traffic.speed",
        { type: "quantity", value: 55, unit: "km/h" },
        {
          at,
          subject,
          aggregation: "mean",
          location: {
            geometry: { type: "Point", coordinates: [longitude, 52] },
            extent: "point",
            geometryOrigin: "site_table",
            fuzziness: "exact",
          },
          provenance: {
            ...(observationDraft("traffic.speed", {})["provenance"] as object),
            recordId,
            attribution: { provider: recordId, license },
            rawRef: { hash: PAYLOAD },
          },
        },
      );
    const a = make("2026-09-30T23:59:00.000Z", 5, "old", "CC0-1.0");
    const b = make("2026-10-01T00:01:00.000Z", 6, "moved", "CC-BY-4.0");
    const corrected = make("2026-09-30T23:59:00.000Z", 5.5, "corrected", "CC0-1.0");
    const [attempt] = await sql`
    INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated, payload_hashes)
    VALUES ('nl-ndw-flow', ${T1}, 'changed', true, ARRAY[${PAYLOAD}]) RETURNING id`;
    const store = (draft: Record<string, unknown>) =>
      writeSnapshot(
        sql,
        "nl-ndw-flow",
        { observations: [draft] },
        { ...ctx(T1), complete: false, fetchId: Number(attempt!.id), payloadHashes: [PAYLOAD] },
      );
    const sealed = (draft: Record<string, unknown>) => {
      const record = sealRecord(registry, draft, {
        instanceId: "test.local",
        revision: 1,
        recordedAt: T1,
      });
      if (!record.ok) throw new Error(JSON.stringify(record.issues));
      return record.value;
    };
    const key = seriesKeyOf(a);
    const range = { from: "2026-09-30T23:00:00Z", to: T1 };
    const read = () => readObservationHistory(sql, registry, key, range);
    const db = {
      execute: async <T>(query: string, params: unknown[] = []) =>
        (await sql.unsafe(query, params as never[])) as T,
    };
    const page = (cursor?: string) =>
      readSeries(
        db,
        registry,
        { ...key, scope: "operator" },
        { from: new Date(range.from), to: new Date(T1), now: new Date(T1), limit: 1, cursor },
      );
    for (const draft of reverse ? [b, a] : [a, b])
      expect((await store(draft)).rejected).toEqual([]);
    expect(await read()).toEqual([sealed(a), sealed(b)]);
    const first = await page();
    if (first.status !== "found" || !first.next) throw new Error("Missing page");
    expect(first.records).toEqual([sealed(a)]);
    expect((await store(corrected)).observations).toMatchObject({ history: 1, latest: 0 });
    expect(await read()).toEqual([sealed(corrected), sealed(b)]);
    const [series] =
      await sql`SELECT series_id FROM conditions.observation_latest WHERE subject_key = ${key.subjectKey}`;
    expect(
      await readObservationNeighbours(
        sql,
        registry,
        String(series!.series_id),
        new Date("2026-10-01T00:00Z"),
        new Date(T1),
      ),
    ).toEqual([sealed(corrected), sealed(b)]);
    expect(await page(first.next)).toMatchObject({ records: [sealed(b)], next: null });
    const last = await readLatestObservation(sql, key);
    expect(last).toMatchObject(sealed(b));
  },
);
