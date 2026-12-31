/**
 * A record read by a parser only its publisher has, between two instances
 * with their own databases and the real route handlers: neither service here
 * depends on an ingest domain, so nothing on either side knows the format.
 */
import { listSituations } from "@openconditions/core";
import { InMemoryNonceStore, type RecordFilter } from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import { publishSources, tombstoneRecords, writeSnapshot } from "@openconditions/storage";
import type postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { refreshPeers } from "../peering.js";
import { pullPeer } from "../puller.js";
import { reconcilePeer } from "../reconcile.js";
import { A, type ArchiveFixture, createArchiveFixture, D } from "./archive-fixtures.integration.js";
import { suiteResources } from "./dedicated-database.integration.js";
import closure from "./fixtures/caltrans-closure.json" with { type: "json" };
import { registry } from "./record-fixtures.js";

const SOURCE = closure.provenance.sourceId;
const FILTER: RecordFilter = { classes: ["situation"], domains: ["roads"], kinds: ["closure"] };
const resources = suiteResources();
let fixture: ArchiveFixture;
let sqlA: postgres.Sql;
let sqlD: postgres.Sql;

type Closure = typeof closure;
/** The parsed closure under another local id, as a parser of `sourceFormat` hands it over. */
function draft(local: string, sourceFormat: string, over: Partial<Closure> = {}) {
  return {
    ...closure,
    ...over,
    id: `oc:situation:${SOURCE}:${local}`,
    provenance: { ...closure.provenance, sourceFormat, recordId: local },
  };
}

const writeAtA = async (situation: ReturnType<typeof draft>) => {
  const summary = await writeSnapshot(
    sqlA,
    SOURCE,
    { situations: [situation] },
    { registry, instanceId: A, now: new Date().toISOString(), complete: false },
  );
  expect(summary.rejected).toEqual([]);
};

const context = () => ({
  registry,
  localInstanceId: D,
  signingKey: fixture.keyD,
  fetchImpl: fixture.fetchImpl,
  nonceStore: new InMemoryNonceStore(),
  now: () => new Date().toISOString(),
});
const peerA = () => ({ ...fixture.peersD.find(A)!, pull: { filter: FILTER } });
const pull = async () => {
  const result = await pullPeer(sqlD, peerA(), {
    ...context(),
    archiveFetch: fixture.archiveServer(),
  });
  expect(result.error).toBeUndefined();
  return result;
};

interface Row {
  revision: number;
  tombstone_reason: string | null;
  record: Closure & { provenance: { instanceId: string } };
}
const heldAt = async (sql: postgres.Sql, id: string) =>
  (
    await sql<Row[]>`
      SELECT revision, tombstone_reason, record FROM conditions.situation WHERE id = ${id}`
  )[0];

beforeAll(async () => {
  fixture = await createArchiveFixture(resources, "foreign-format", FILTER, "0.3");
  ({ sqlA, sqlD } = fixture);
  const { settingsD, peersD, fetchImpl, now } = fixture;
  await refreshPeers(sqlD, settingsD, peersD, { fetchImpl, now });
  await pull();
}, 180_000);

describe("a closure of a parser this instance does not have", () => {
  it.each(["caltrans-lcs", "a-parser-of-the-peers-own"])(
    "is received, corrected, repaired and withdrawn as any other (%s)",
    async (format) => {
      const local = `T1-${format}`;
      const { id } = draft(local, format);
      await writeAtA(draft(local, format));
      expect(await pull()).toMatchObject({ accepted: 1, skipped: 0 });
      const held = await heldAt(sqlD, id);
      expect(held).toMatchObject({
        revision: 1,
        tombstone_reason: null,
        record: {
          effects: closure.effects,
          location: closure.location,
          provenance: { sourceFormat: format, sourceId: SOURCE, instanceId: A },
        },
      });

      // Read back as an API here lists it, for the public.
      const db = {
        execute: async <T>(query: string, params: unknown[] = []) =>
          (await sqlD.unsafe(query, params as never[])) as T,
      };
      const page = await listSituations(db, {
        scope: "public",
        sources: [SOURCE],
        at: new Date("2026-07-31T12:05:00.000Z"),
        limit: 100,
      });
      expect(page.records.map((r) => r["id"])).toContain(id);

      const headline = [{ lang: "en", text: "Off ramp closed until further notice" }];
      await writeAtA(draft(local, format, { headline }));
      expect(await pull()).toMatchObject({ accepted: 1, skipped: 0 });
      const corrected = await heldAt(sqlD, id);
      expect(corrected).toMatchObject({
        revision: 2,
        record: { headline, provenance: { sourceFormat: format } },
      });

      // The copy is lost here; the comparison with the publisher brings it back.
      await sqlD`DELETE FROM conditions.situation WHERE id = ${id}`;
      await sqlD`
        UPDATE conditions.federation_peer_cursor
           SET reconcile_due_since = now(), reconcile_class = NULL, reconcile_after = NULL`;
      expect(await reconcilePeer(sqlD, peerA(), context())).toMatchObject({
        status: "finished",
        counts: { updated: 1, refused: 0 },
      });
      const repaired = await heldAt(sqlD, id);
      expect(repaired?.revision).toBe(2);
      expect(repaired?.record.effects).toEqual(closure.effects);
      expect(repaired?.record.provenance.sourceFormat).toBe(format);

      await publishSources(sqlA, [SOURCE], (publication) =>
        tombstoneRecords(publication, SOURCE, "situation", [id], "withdrawn", {
          registry,
          now: new Date().toISOString(),
        }),
      );
      expect(await pull()).toMatchObject({ tombstoned: 1, skipped: 0 });
      expect(await heldAt(sqlD, id)).toMatchObject({ tombstone_reason: "withdrawn" });
    },
    60_000,
  );

  it("needs no format in what the two instances agree on", () => {
    const advertised = schemaVersions(registry);
    expect(advertised).toContain("kernel@2.0");
    expect(advertised.join(" ")).not.toMatch(/caltrans|datex/);
  });
});
