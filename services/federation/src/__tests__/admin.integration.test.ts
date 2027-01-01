import { sealInstanceId } from "@openconditions/core/server";
import { isPeerBlocked, landPushedPage } from "@openconditions/federation";
import { schemaVersions } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AdminDeps, runAdminCommand, sealedInstanceId } from "../ops/admin.js";
import { syncNdwSource } from "./ndw-fixtures.js";
import {
  holdGrant,
  OWN_INSTANCE,
  ownSituation,
  pageOf,
  peerSituation,
  registry,
  shownSituations,
  situationId,
  storeSituation,
} from "./record-fixtures.js";

let db: TestDatabase;
let sql: postgres.Sql;

const PEER = "peer.example.net";
const NOW = "2026-11-17T12:00:00.000Z";

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
  await syncNdwSource(sql);
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

/** Runs a command, returning its exit code and what it printed. */
async function run(...args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const deps: AdminDeps = {
    sql,
    registry,
    instanceId: OWN_INSTANCE,
    operator: "ops@example.org",
    now: () => NOW,
    out: (line) => lines.push(line),
  };
  return { code: await runAdminCommand(args, deps), lines };
}

describe("the federation admin command", () => {
  it("blocks, lists and unblocks a peer", async () => {
    expect(await run("blocked")).toEqual({ code: 0, lines: ["no peer is blocked"] });
    expect(await run("block", "bad.example.net", "--reason", "spam")).toEqual({
      code: 0,
      lines: ["blocked bad.example.net: spam"],
    });
    expect(await isPeerBlocked(sql, "bad.example.net")).toBe(true);
    expect(await run("blocked")).toEqual({
      code: 0,
      lines: [`blocked: bad.example.net (since ${NOW} by ops@example.org: spam)`],
    });
    expect(await run("unblock", "bad.example.net")).toEqual({
      code: 0,
      lines: ["unblocked bad.example.net"],
    });
    expect(await isPeerBlocked(sql, "bad.example.net")).toBe(false);
    expect(await run("unblock", "bad.example.net")).toEqual({
      code: 0,
      lines: ["bad.example.net was not blocked"],
    });
  });

  it("erases a record held here once, keeps out one that is not, and lifts either", async () => {
    await storeSituation(sql, ownSituation("admin-erase"));
    const id = situationId("admin-erase");
    expect(await run("erase", "situation", id)).toEqual({ code: 0, lines: ["erased"] });
    const [row] = await sql<{ tombstone_reason: string | null }[]>`
      SELECT tombstone_reason FROM conditions.situation WHERE id = ${id}`;
    expect(row?.tombstone_reason).toBe("rights_revoked");
    expect(await run("erase", "situation", id)).toEqual({ code: 0, lines: ["already erased"] });
    expect(await run("erase", "offer", "oc:offer:none:missing")).toEqual({
      code: 0,
      lines: ["nothing is held of it here: kept out from now on"],
    });
    expect(await run("lift", "oc:offer:none:missing")).toEqual({
      code: 0,
      lines: ["lifted: it may come back"],
    });
    expect(await run("lift", "oc:offer:none:missing")).toEqual({
      code: 1,
      lines: ["no erasure of it stands here"],
    });
  });

  it("shows what is read from peers, erases a record of theirs and keeps it out", async () => {
    expect(await run("received")).toEqual({
      code: 0,
      lines: ["no source is read from a peer"],
    });
    await holdGrant(sql, PEER, "nl-rws");
    const push = async (local: string, seq: number) =>
      landPushedPage(
        {
          sql,
          registry,
          localInstanceId: OWN_INSTANCE,
          now: () => new Date().toISOString(),
          peerVersions: schemaVersions(registry),
        },
        PEER,
        pageOf([{ seq, txid: "1", record: peerSituation(PEER, local, 1, "nl-rws") }]),
      );
    expect(await push("theirs", 1)).toEqual({ landed: 1, unused: 0, skipped: [] });
    const received = await run("received");
    expect(received.lines).toEqual([
      expect.stringMatching(/^nl-rws from peer\.example\.net: current, 1 records, read never, /),
    ]);

    const id = "oc:situation:nl-rws:theirs";
    // A failed removal may not commit a successful erasure beside a readable peer copy.
    const before = await sql`SELECT revision, restricted_revision FROM conditions.instance_state`;
    const erasures =
      await sql`SELECT record_id_hash FROM conditions.federation_tombstone ORDER BY 1`;
    await sql`CREATE FUNCTION conditions.refuse_removal() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'could not erase the peer copy'; END $$`;
    await sql`CREATE TRIGGER refuse_removal BEFORE DELETE ON conditions.peer_record
      FOR EACH ROW EXECUTE FUNCTION conditions.refuse_removal()`;
    try {
      await expect(run("erase", "situation", id)).rejects.toThrow("could not erase the peer copy");
      expect(
        await sql`SELECT revision, restricted_revision FROM conditions.instance_state`,
      ).toEqual(before);
      expect(
        await sql`SELECT record_id_hash FROM conditions.federation_tombstone ORDER BY 1`,
      ).toEqual(erasures);
      expect((await shownSituations(sql)).has(id)).toBe(true);
    } finally {
      await sql`DROP TRIGGER refuse_removal ON conditions.peer_record`;
      await sql`DROP FUNCTION conditions.refuse_removal()`;
    }
    expect(await run("erase", "situation", id)).toEqual({
      code: 0,
      lines: ["erased what was received from peer.example.net"],
    });
    expect((await shownSituations(sql)).has(id)).toBe(false);
    expect(await sql`SELECT 1 FROM conditions.peer_record WHERE record_id = ${id}`).toEqual([]);
    expect(await push("theirs", 2)).toEqual({ landed: 0, unused: 1, skipped: [] });
  });

  it("names the approved alias blocking a return to local data until it can poll", async () => {
    const id = "nl-ndw-events";
    const alias = "events-mirror";
    await sql`INSERT INTO conditions.source_approval (source_id,review,reviewed,execution,schedule,blocked)
      VALUES (${id},'approved','{}','poll','main=60','paused')`;
    await run("origin", alias, PEER, "--alias", id);
    const changed = await run("origin", alias, "local");
    const paused = expect.stringContaining(
      `${alias} awaits a complete local poll of ${id} (paused)`,
    );
    expect(changed.lines).toContainEqual(paused);
    expect((await run("received")).lines).toContainEqual(paused);
    expect((await run("origin", alias, "local")).lines).toContainEqual(paused);
    await sql`UPDATE conditions.source_approval SET blocked='unused' WHERE source_id=${id}`;
    expect((await run("received")).lines).toContainEqual(expect.stringContaining(`${id} (unused)`));
    await sql`UPDATE conditions.source_approval SET blocked=NULL WHERE source_id=${id}`;
    expect((await run("received")).lines).toContain(
      `${alias} awaits a complete local poll of ${id}`,
    );
    await sql`UPDATE conditions.source_approval SET review=NULL WHERE source_id=${id}`;
    expect((await run("received")).lines.join("\n")).not.toContain(`poll of ${id}`);
  });

  it("chooses who a source is read from, by every name it has here", async () => {
    await sql`INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, chosen_at, chosen_by)
      VALUES ('nl-rws', 'nl-rws', ${PEER}, now(), 'test') ON CONFLICT DO NOTHING`;
    expect(await run("origin", "nl-rws", "local", "--alias", "rijkswaterstaat")).toEqual({
      code: 0,
      lines: [
        "nl-rws, rijkswaterstaat: read from this instance's own collection from now on; what was there before is shown until this instance's own collection has been read whole, as long as it stands by itself",
      ],
    });
    // Nothing of its own has been collected yet.
    const shown = await sql`SELECT source_id FROM conditions.peer_grants_in_force(now())`;
    expect(shown).toEqual([{ source_id: "nl-rws" }]);
    expect(await run("origin", "nl-rws", "local")).toEqual({
      code: 0,
      lines: [expect.stringMatching(/already read from this instance's own collection$/)],
    });
    expect((await run("origin", "nl-rws", PEER)).lines[0]).toMatch(
      /read from peer\.example\.net from now on/,
    );
    const names = await sql`SELECT source_id, origin FROM conditions.source_authority
      WHERE logical_id = 'nl-rws' ORDER BY source_id`;
    expect(names).toEqual([
      { source_id: "nl-rws", origin: PEER },
      { source_id: "rijkswaterstaat", origin: PEER },
    ]);
    await sql`UPDATE conditions.source_authority SET required_selections=ARRAY['one','two'] WHERE source_id='nl-rws'`;
    expect((await run("received")).lines).toContain(
      `nl-rws from ${PEER} awaits 2 required grants before handover`,
    );
    // This instance is named as local, so a typing slip never reads it as a peer.
    expect((await run("origin", "nl-rws", OWN_INSTANCE)).code).toBe(2);
  });

  it("lists what peers were granted", async () => {
    expect(await run("granted")).toEqual({ code: 0, lines: ["no peer holds a grant"] });
    await sql`
      INSERT INTO conditions.federation_grant
        (audience, source_id, selection, selection_hash, since_version, rights_digest, epoch, issued_at,
         expires_at)
      VALUES (${PEER}, 'nl-ndw-events', ${sql.json({ source: "nl-ndw-events" })}, 'x', 0, '',
              gen_random_uuid(), ${NOW}, '2026-11-24T12:00:00Z')`;
    expect((await run("granted")).lines).toEqual([
      'peer.example.net: nl-ndw-events until 2026-11-24T12:00:00.000Z {"source":"nl-ndw-events"}',
    ]);
  });

  it("prints the usage and exits 2 on bad usage", async () => {
    for (const args of [
      [],
      ["unknown"],
      ["block"],
      ["block", "peer", "--reason"],
      ["block", "peer", "--why", "x"],
      ["erase", "observation", "x"],
      ["erase", "situation"],
      ["origin", "nl-rws"],
      ["origin", "nl-rws", "local", "--alias"],
      ["received", "extra"],
      ["blocked", "extra"],
    ]) {
      const { code, lines } = await run(...args);
      expect(code).toBe(2);
      expect(lines[0]).toMatch(/^usage: federation-admin/);
    }
  });

  it("runs as the sealed instance id only", async () => {
    const env = { OPENCONDITIONS_INSTANCE_ID: OWN_INSTANCE };
    await expect(sealedInstanceId(sql, env)).rejects.toThrow(
      /conditions\.instance_identity is empty/,
    );
    await sealInstanceId(sql, OWN_INSTANCE);
    try {
      await expect(sealedInstanceId(sql, env)).resolves.toBe(OWN_INSTANCE);
      await expect(
        sealedInstanceId(sql, { OPENCONDITIONS_INSTANCE_ID: "other.example.org" }),
      ).rejects.toThrow(/differs from/);
      await expect(sealedInstanceId(sql, {})).rejects.toThrow(/is required/);
    } finally {
      await sql`TRUNCATE conditions.instance_identity`;
    }
  });
});
