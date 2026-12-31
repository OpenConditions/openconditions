/**
 * A peer that starts pulling, or returns, beyond the publisher's live window:
 * it lands the publisher's archive, checked against the signed page, before
 * the pages that carry what changed since the archive's night.
 */
import { InMemoryNonceStore, type RecordFilter } from "@openconditions/federation";
import type { ArchivableRecord } from "@openconditions/publishers";
import {
  publishSources,
  seedFederation,
  tombstoneRecords,
  writeSnapshot,
} from "@openconditions/storage";
import type postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { refreshPeers } from "../peering.js";
import { pullPeer } from "../puller.js";
import { A, type ArchiveFixture, createArchiveFixture, D } from "./archive-fixtures.integration.js";
import { suiteResources } from "./dedicated-database.integration.js";
import { SOURCE, situationDraft, syncNdwSource } from "./ndw-fixtures.js";
import { registry, situationId } from "./record-fixtures.js";

const DAY = 86_400_000;
const resources = suiteResources();
let fixture: ArchiveFixture;
let sqlA: postgres.Sql;
let sqlD: postgres.Sql;

const FILTER: RecordFilter = { classes: ["situation"], domains: ["roads"], kinds: ["incident"] };

/** Writes A's archive of what it holds now, as the ingest's nightly build does. */
async function buildArchive(builtAt: string): Promise<void> {
  const rows = await sqlA<{ record: ArchivableRecord }[]>`
    SELECT record FROM conditions.situation WHERE tombstoned_at IS NULL`;
  await fixture.writeArchive(
    builtAt,
    rows.map((r) => r.record),
  );
}

beforeAll(async () => {
  fixture = await createArchiveFixture(resources, "archive", FILTER);
  ({ sqlA, sqlD } = fixture);
  const { settingsD, peersD, fetchImpl, now } = fixture;
  await syncNdwSource(sqlA);
  await writeSnapshot(
    sqlA,
    SOURCE,
    { situations: [situationDraft("ancient"), situationDraft("changed"), situationDraft("gone")] },
    { registry, instanceId: A, now, complete: true },
  );
  // D subscribes to pull, which has A journal its records (A's seed).
  const [upkeep] = await refreshPeers(sqlD, settingsD, peersD, { fetchImpl, now });
  expect(upkeep).toMatchObject({ pullSubscription: { ok: true, status: "created" } });
  await seedFederation(sqlA);
  // All of it was journalled long ago: before D's 30-day window.
  await sqlA`UPDATE conditions.federation_outbox SET created_at = now() - interval '40 days'`;
  await buildArchive(new Date(Date.now() - DAY).toISOString());
  // Since the archive's night: one record changed, one was withdrawn.
  await writeSnapshot(
    sqlA,
    SOURCE,
    { situations: [situationDraft("changed", { headline: "changed since" })] },
    { registry, instanceId: A, now: new Date().toISOString(), complete: false },
  );
  await publishSources(sqlA, [SOURCE], (publication) =>
    tombstoneRecords(publication, SOURCE, "situation", [situationId("gone")], "withdrawn", {
      registry,
      now: new Date().toISOString(),
    }),
  );
}, 180_000);

const pull = (archiveFetch: typeof fetch) =>
  pullPeer(
    sqlD,
    { ...fixture.peersD.find(A)!, pull: { filter: FILTER } },
    {
      registry,
      localInstanceId: D,
      signingKey: fixture.keyD,
      fetchImpl: fixture.fetchImpl,
      archiveFetch,
      nonceStore: new InMemoryNonceStore(),
      now: () => new Date().toISOString(),
    },
  );

const atD = async () =>
  Object.fromEntries(
    (
      await sqlD<{ id: string; revision: number; tombstone_reason: string | null }[]>`
        SELECT id, revision, tombstone_reason FROM conditions.situation ORDER BY id`
    ).map((r) => [r.id.slice(r.id.lastIndexOf(":") + 1), [r.revision, r.tombstone_reason]]),
  );

describe("a peer beyond the publisher's window", () => {
  it("lands nothing of an archive file that is not the one the signed page states", async () => {
    const tampered = await pull(
      fixture.archiveServer((bytes) => Buffer.concat([bytes, Buffer.from("x")])),
    );
    expect(tampered.error).toMatch(/is larger than the page states|is not the one the page states/);
    expect(await atD()).toEqual({});
    // The page's epoch is noted, but the cursor has not moved.
    expect(
      (await sqlD<{ cursor: string }[]>`SELECT cursor FROM conditions.federation_peer_cursor`).map(
        (r) => r.cursor,
      ),
    ).toEqual(["0.0"]);
  }, 60_000);

  it("lands the archive once and applies changes since its night even when the page is replayed", async () => {
    const result = await pull(fixture.archiveServer());
    expect(result.error).toBeUndefined();
    expect(result.beyondWindow).toBe(true);
    expect(result.archive).toMatchObject({ accepted: 3, skipped: 0 });
    expect(await atD()).toEqual({
      // Only the archive still holds it.
      ancient: [1, null],
      changed: [2, null],
      gone: [2, "withdrawn"],
    });

    // The cursor is past the window's start: the next pull reads no archive.
    const again = await pull(fixture.archiveServer(() => Buffer.from("not read")));
    expect(again.error).toBeUndefined();
    expect(again.archive).toBeUndefined();

    // Replay the original page with the archive watermark from the successful import.
    const reset = await sqlD`UPDATE conditions.federation_peer_cursor SET cursor = '0.0'
      WHERE peer_instance_id = ${A} AND archive_built_at IS NOT NULL`;
    expect(reset.count).toBe(1);
    const replayed = await pull(fixture.archiveServer(() => Buffer.from("not read")));
    expect(replayed.error).toBeUndefined();
    expect(replayed.beyondWindow).toBe(true);
    expect(replayed.archive).toBeUndefined();
    expect(await atD()).toMatchObject({ ancient: [1, null], changed: [2, null] });
  }, 60_000);
});
