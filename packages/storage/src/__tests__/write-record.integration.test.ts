import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { writeRecord } from "../write-record.js";
import { writeSnapshot } from "../write-records.js";
import { FETCHED_AT, observationDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

let sql: postgres.Sql;
const registry = productionRegistry();
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:05:05.000Z";
const ctx = (now: string) => ({ registry, instanceId: "test.local", now });

useStorageDatabase(registry, T1, (db) => {
  sql = db.sql;
});

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.observation_latest CASCADE`;
});

/** A crowd report of an accident, as landing a claim drafts it. */
function crowdDraft(over: Record<string, unknown> = {}) {
  const base = situationDraft("r1");
  return {
    ...base,
    id: "oc:situation:test.local:r1",
    certainty: "unknown",
    severity: { label: "unknown" },
    provenance: {
      origin: "crowd",
      sourceId: "crowd",
      sourceFormat: "crowd",
      accessMode: "bulk",
      recordId: "r1",
      attribution: { provider: "OpenConditions contributors", license: "CC0-1.0" },
      privacy: { class: "crowd_pseudonym" },
    },
    freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T10:30:00.000Z" },
    ...over,
  };
}

async function revisions(id: string) {
  return sql`SELECT revision, change_kinds FROM conditions.situation_revision
    WHERE situation_id = ${id} ORDER BY revision`;
}

describe("writeRecord with a draft", () => {
  it("seals and stores a crowd report, then revises it only when its content changes", async () => {
    expect(await writeRecord(sql, { draft: crowdDraft() }, ctx(T1))).toEqual({
      status: "created",
      class: "situation",
      id: "oc:situation:test.local:r1",
      revision: 1,
    });
    expect(await writeRecord(sql, { draft: crowdDraft() }, ctx(T2))).toMatchObject({
      status: "unchanged",
      revision: 1,
    });
    const worse = crowdDraft({ severity: { label: "major", level: 4, source: "declared" } });
    expect(await writeRecord(sql, { draft: worse }, ctx(T2))).toMatchObject({
      status: "updated",
      revision: 2,
    });
    expect(await revisions("oc:situation:test.local:r1")).toEqual([
      { revision: 1, change_kinds: ["created"] },
      { revision: 2, change_kinds: ["severity_change"] },
    ]);
    const [row] = await sql`SELECT source_id, origin, privacy_class, instance_id, expires_at
      FROM conditions.situation`;
    expect(row).toEqual({
      source_id: "crowd",
      origin: "crowd",
      privacy_class: "crowd_pseudonym",
      instance_id: "test.local",
      expires_at: new Date("2026-10-01T10:30:00.000Z"),
    });
  });

  it("rejects a draft that fails validation", async () => {
    const result = await writeRecord(sql, { draft: crowdDraft({ kind: "volcano" }) }, ctx(T1));
    expect(result.status).toBe("rejected");
    const [row] = await sql`SELECT count(*)::int AS count FROM conditions.situation`;
    expect(row?.["count"]).toBe(0);
  });
});

describe("on-demand records", () => {
  it("are stored with their expiry and keep no revisions", async () => {
    const draft = situationDraft("od", {
      provenance: { ...(situationDraft("od")["provenance"] as object), accessMode: "on_demand" },
      freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T10:15:00.000Z" },
    });
    const summary = await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [draft] },
      { ...ctx(T1), complete: true },
    );
    expect(summary.counts.situation.created).toBe(1);
    const [row] = await sql`SELECT access_mode, expires_at FROM conditions.situation`;
    expect(row).toEqual({
      access_mode: "on_demand",
      expires_at: new Date("2026-10-01T10:15:00.000Z"),
    });
    expect(await revisions("oc:situation:nl-ndw-events:od")).toEqual([]);
  });

  it("live until the expiry the latest answer states, when its content is the same", async () => {
    const answer = (expiresAt: string) =>
      situationDraft("od", {
        provenance: { ...(situationDraft("od")["provenance"] as object), accessMode: "on_demand" },
        freshness: { fetchedAt: FETCHED_AT, expiresAt },
      });
    await writeRecord(sql, { draft: answer("2026-10-01T10:15:00.000Z") }, ctx(T1));
    expect(
      await writeRecord(sql, { draft: answer("2026-10-01T10:20:00.000Z") }, ctx(T2)),
    ).toMatchObject({ status: "unchanged" });
    const [row] = await sql`SELECT expires_at FROM conditions.situation`;
    expect(row).toEqual({ expires_at: new Date("2026-10-01T10:20:00.000Z") });
  });
});

describe("writeRecord with an observation", () => {
  it("adds the reading to its series and recognises a repeat", async () => {
    const reading = observationDraft(
      "traffic.speed",
      { type: "quantity", value: 42, unit: "km/h" },
      { at: "2026-10-01T10:00:00Z" },
    );
    expect(await writeRecord(sql, { draft: reading }, ctx(T1))).toMatchObject({
      status: "updated",
      class: "observation",
    });
    expect(await writeRecord(sql, { draft: reading }, ctx(T2))).toMatchObject({
      status: "unchanged",
    });
  });
});
