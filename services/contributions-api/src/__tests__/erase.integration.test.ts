import { signReport, signSubClaim } from "@openconditions/contrib-core";
import {
  eraseRecord,
  publishSources,
  syncEventPublication,
  tombstoneRecords,
  writeSnapshot,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { applyCorroboration } from "../evidence/corroborate.js";
import { crossValidateAgainstFeeds } from "../evidence/crossValidate.js";
import { withdrawLapsedMatches } from "../evidence/crossValidateSweep.js";
import { landObservationReport } from "../landing/observation.js";
import { castObservationVote } from "../subclaim/observationVote.js";
import {
  enrolledKey,
  evidenceOf,
  INSTANCE,
  landAs,
  registry,
  seedFeedSituation,
  situationClaim,
} from "./crowd-fixtures.integration.js";
import { draftOf, fuelRecords, fuelStation } from "./facility-fixtures.integration.js";

type Rec = Record<string, unknown>;
type Point = { type: "Point"; coordinates: [number, number] };

const T0 = "2026-07-12T07:00:00.000Z";
const T1 = "2026-07-12T07:30:00.000Z";
const ERASED_AT = "2026-07-12T08:00:00.000Z";
const LATER = "2026-07-12T09:00:00.000Z";

/** Words of its own: what says the same as an erased report is taken for it. */
const saying = (text: string) => ({ headline: [{ lang: "de", text }] });

let db: TestDatabase;
let sql: postgres.Sql;

interface JournalRow {
  operation: string;
  revision: number;
  tombstone_reason: string | null;
}

async function journal(recordId: string): Promise<JournalRow[]> {
  return sql<JournalRow[]>`
    SELECT operation, revision, tombstone_reason
    FROM conditions.federation_outbox
    WHERE record_class = 'situation' AND record_id = ${recordId}
    ORDER BY seq`;
}

/** How often anyone who may hold the situation is told that what stood in its place is erased. */
async function erasures(id: string): Promise<number> {
  const rows = await sql`
    SELECT 1 FROM conditions.federation_outbox o JOIN conditions.situation s USING (position)
     WHERE o.operation = 'erase' AND o.record_class = 'situation' AND s.id = ${id}`;
  return rows.length;
}

async function history(id: string): Promise<number[]> {
  const rows = await sql<{ revision: number }[]>`
    SELECT revision FROM conditions.situation_revision WHERE situation_id = ${id} ORDER BY revision`;
  return rows.map((r) => r.revision);
}

async function stored(id: string) {
  const [row] = await sql<
    {
      revision: number;
      tombstone_reason: string | null;
      tombstoned_at: Date | null;
      canonical_id: string;
      record: Rec;
    }[]
  >`
    SELECT revision, tombstone_reason, tombstoned_at, canonical_id, record
    FROM conditions.situation WHERE id = ${id}`;
  return row!;
}

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 10 } });
  sql = db.sql;
});

/** Runs the rest of the test without events of any class. */
async function publishNothing() {
  await syncEventPublication(sql, []);
  onTestFinished(() => syncEventPublication(sql, ["situation"]));
}

afterAll(async () => {
  await db?.close();
}, 30_000);

describe("eraseRecord", () => {
  it("tombstones the record rights_revoked at a new revision and journals only where it stood", async () => {
    const id = await seedFeedSituation(sql, "E1", {}, T0);
    await seedFeedSituation(
      sql,
      "E1",
      { headline: [{ lang: "de", text: "Gegenstand auf der Fahrbahn" }] },
      T1,
    );
    const bystander = await seedFeedSituation(sql, "E2", {}, T0);
    expect(await journal(id)).toEqual([
      { operation: "create", revision: 1, tombstone_reason: null },
      { operation: "update", revision: 2, tombstone_reason: null },
    ]);

    expect(await history(id)).toEqual([1, 2]);
    expect(
      await eraseRecord(
        sql,
        { class: "situation", id },
        { registry, instanceId: INSTANCE, now: ERASED_AT },
      ),
    ).toBe("erased");

    const row = await stored(id);
    expect(row.revision).toBe(3);
    // No revision of the record keeps its content; another record's history stays.
    expect(await history(id)).toEqual([]);
    expect(await history(bystander)).toEqual([1]);
    expect(row.tombstone_reason).toBe("rights_revoked");
    expect(row.tombstoned_at?.toISOString()).toBe(ERASED_AT);
    expect(row.record["tombstone"]).toEqual({ reason: "rights_revoked", at: ERASED_AT });
    // The row keeps who and what it was, nothing of what it said or where.
    for (const key of ["headline", "description", "location", "effects", "validity", "details"]) {
      expect(row.record, key).not.toHaveProperty(key);
    }
    expect(row.record["id"]).toBe(id);
    const [geomRow] = await sql`SELECT geom FROM conditions.situation WHERE id = ${id}`;
    expect(geomRow).toBeDefined();
    expect(geomRow?.["geom"]).toBeNull();

    // No entry names the record any more; one says that what stood in its place is erased.
    expect(await journal(id)).toEqual([]);
    expect(await erasures(id)).toBe(1);
    const [snapshots] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.federation_outbox
      WHERE record_id = ${id} AND snapshot IS NOT NULL`;
    expect(snapshots!.n).toBe(0);
    // Another record's entries are untouched.
    expect(await journal(bystander)).toEqual([
      { operation: "create", revision: 1, tombstone_reason: null },
    ]);

    // The erasure fact is keyed by the digest of the full record id.
    expect(id).toBe("oc:situation:de-autobahn-events:E1");
    const facts = await sql<{ reason: string; tombstoned_at: Date; until: string }[]>`
      SELECT reason, tombstoned_at, expires_at::text AS until FROM conditions.federation_tombstone
      WHERE record_id_hash = encode(sha256(convert_to(${id},'UTF8')), 'hex')`;
    expect(facts).toHaveLength(1);
    expect(facts[0]!.reason).toBe("rights_revoked");
    expect(facts[0]!.tombstoned_at.toISOString()).toBe(ERASED_AT);
    // It stands until the operator lifts it.
    expect(facts[0]!.until).toBe("infinity");

    // A repeat erasure leaves the original revision, date and journal intact.
    expect(
      await eraseRecord(
        sql,
        { class: "situation", id },
        { registry, instanceId: INSTANCE, now: LATER },
      ),
    ).toBe("already erased");
    const unchanged = await stored(id);
    expect(unchanged.revision).toBe(3);
    expect(unchanged.tombstoned_at?.toISOString()).toBe(ERASED_AT);
    expect(await journal(id)).toEqual([]);
    expect(await erasures(id)).toBe(1);
    const [fact] = await sql<{ tombstoned_at: Date }[]>`
      SELECT tombstoned_at FROM conditions.federation_tombstone
      WHERE record_id_hash = encode(sha256(convert_to(${id},'UTF8')), 'hex')`;
    expect(fact!.tombstoned_at.toISOString()).toBe(ERASED_AT);
  }, 30_000);

  it("erases a record already tombstoned for another reason", async () => {
    const id = await seedFeedSituation(sql, "E3", saying("E3"), T0);
    const source = "de-autobahn-events";
    await publishSources(sql, [source], (publication) =>
      tombstoneRecords(publication, source, "situation", [id], "withdrawn", { registry, now: T1 }),
    );
    expect((await journal(id)).map((e) => e.operation)).toEqual(["create", "delete"]);

    expect(
      await eraseRecord(
        sql,
        { class: "situation", id },
        { registry, instanceId: INSTANCE, now: ERASED_AT },
      ),
    ).toBe("erased");
    expect((await stored(id)).tombstone_reason).toBe("rights_revoked");
    expect(await journal(id)).toEqual([]);
    expect(await erasures(id)).toBe(1);
  }, 30_000);

  it("keeps a record out that this instance does not hold", async () => {
    const id = "oc:situation:de-autobahn-events:missing";
    const ref = { class: "situation" as const, id };
    const ctx = { registry, instanceId: INSTANCE, now: ERASED_AT };
    expect(await eraseRecord(sql, ref, ctx)).toBe("kept out");
    expect(await eraseRecord(sql, ref, ctx)).toBe("already erased");
    await expect(seedFeedSituation(sql, "missing", {}, LATER)).rejects.toThrow(/was erased here/);
    expect(await sql`SELECT 1 FROM conditions.situation WHERE id = ${id}`).toHaveLength(0);
  }, 30_000);

  it("purges and retracts a journalled record after its class stopped having events", async () => {
    const id = await seedFeedSituation(sql, "E4", saying("E4"), T0);
    expect(await journal(id)).toHaveLength(1);
    await publishNothing();

    expect(
      await eraseRecord(
        sql,
        { class: "situation", id },
        { registry, instanceId: INSTANCE, now: ERASED_AT },
      ),
    ).toBe("erased");

    // Peers were given it while it was journalled: the snapshot must go and
    // the erasure must reach them.
    expect(await journal(id)).toEqual([]);
    expect(await erasures(id)).toBe(1);
  }, 30_000);

  it("journals no tombstone of a record never journalled while its class has no events", async () => {
    await publishNothing();
    const id = await seedFeedSituation(sql, "E5", saying("E5"), T0);
    expect(await journal(id)).toEqual([]);
    expect(
      await eraseRecord(
        sql,
        { class: "situation", id },
        { registry, instanceId: INSTANCE, now: ERASED_AT },
      ),
    ).toBe("erased");
    expect(await journal(id)).toEqual([]);
    expect(await erasures(id)).toBe(0);
  }, 30_000);

  it("takes an erased feature out of the canonical feature it was linked into", async () => {
    const station = draftOf(fuelStation(fuelRecords()));
    const twin = {
      ...station,
      id: "oc:feature:es-fuel-test:3119",
      provenance: { ...(station["provenance"] as Rec), sourceId: "es-fuel-test" },
    };
    const write = (source: string, feature: Rec) =>
      writeSnapshot(
        sql,
        source,
        { features: [feature] },
        { registry: registry, instanceId: INSTANCE, now: T0, complete: false },
      );
    await write("es-minetur-fuel", station);
    await write("es-fuel-test", twin);
    const membersOf = async (id: string) =>
      (
        await sql<{ member_ids: string[] }[]>`
          SELECT member_ids FROM conditions.feature_canonical WHERE ${id} = ANY(member_ids)`
      )[0]?.member_ids;
    expect(await membersOf(twin.id)).toEqual([twin.id, station["id"]]);

    expect(
      await eraseRecord(
        sql,
        { class: "feature", id: twin.id },
        { registry, instanceId: INSTANCE, now: ERASED_AT },
      ),
    ).toBe("erased");

    expect(await membersOf(station["id"] as string)).toEqual([station["id"]]);
    expect(await membersOf(twin.id)).toBeUndefined();
  }, 60_000);
});

describe("what reporters and voters left", () => {
  const erase = (cls: "situation" | "feature", id: string) =>
    eraseRecord(sql, { class: cls, id }, { registry, instanceId: INSTANCE, now: ERASED_AT });
  let nonces = 0;
  const nonce = () => `erase-nonce-${String(++nonces).padStart(8, "0")}`;

  /** A fuel station of its own source, far from any other. */
  async function station(source: string, lon: number): Promise<string> {
    const drafted = draftOf(fuelStation(fuelRecords()));
    const geometry = { type: "Point", coordinates: [lon, 40] };
    const id = `oc:feature:${source}:3119`;
    const feature = {
      ...drafted,
      id,
      externalIds: undefined,
      location: { ...(drafted["location"] as Rec), geometry },
      provenance: { ...(drafted["provenance"] as Rec), sourceId: source },
    };
    const ctx = { registry, instanceId: INSTANCE, now: T0, complete: false };
    expect((await writeSnapshot(sql, source, { features: [feature] }, ctx)).rejected).toEqual([]);
    return id;
  }

  /** A fresh reporter's price at the station, as of `at`. */
  async function price(featureId: string, lon: number, amount: string, at: string) {
    const key = await enrolledKey(sql, at);
    const claim = {
      v: 1,
      claimClass: "observation",
      property: "fuel.price",
      subject: { featureId, componentKey: "e5" },
      result: { type: "money", amount, currency: "EUR", per: "L" },
      geometry: { type: "Point", coordinates: [lon, 40] },
      reportedAt: at,
      nonce: nonce(),
    };
    const landed = await landObservationReport(
      sql,
      registry,
      await signReport(registry, claim as never, key),
      {
        instanceId: INSTANCE,
        now: at,
        attribution: { provider: INSTANCE, license: "ODbL-1.0" },
      },
    );
    return { id: landed.record.id, keyId: key.keyId };
  }

  async function confirm(id: string, at: string): Promise<string> {
    const key = await enrolledKey(sql, at);
    const vote = await signSubClaim(
      {
        v: 1,
        subject: { class: "observation", id },
        claimType: "confirm",
        reportedAt: at,
        nonce: nonce(),
      },
      key,
    );
    expect(await castObservationVote(sql, registry, id, vote, at)).toMatchObject({ code: 200 });
    return key.keyId;
  }

  /** Whoever the ledger and the votes still name, and the prices they still hold. */
  const left = async () =>
    JSON.stringify([
      await sql`SELECT record_id, actor_key_id, details FROM conditions.report_evidence`,
      await sql`SELECT subject_id, key_id FROM conditions.sub_claim`,
    ]);

  it("on a site goes with it, also of a reading that a later one replaced", async () => {
    const site = await station("es-fuel-gone", 10);
    const beside = await station("es-fuel-stays", 20);
    const first = await price(site, 10, "1.111", T0);
    const voter = await confirm(first.id, T0);
    const second = await price(site, 10, "1.222", T1);
    const other = await price(beside, 20, "1.333", T1);
    const otherVoter = await confirm(other.id, T1);
    // The first reading has no row any more, only what reporter and voter left of it.
    const rows = await sql<{ id: string }[]>`
      SELECT crowd_record_id AS id FROM conditions.observation_latest
       WHERE crowd_record_id = ANY(${[first.id, second.id]}::text[])`;
    expect(rows).toEqual([{ id: second.id }]);

    expect(await erase("feature", site)).toBe("erased");

    const said = await left();
    for (const gone of [first.id, second.id, first.keyId, second.keyId, voter, "1.111", "1.222"]) {
      expect(said, gone).not.toContain(gone);
    }
    for (const kept of [other.id, other.keyId, otherVoter, "1.333"]) expect(said).toContain(kept);
  }, 60_000);

  it("on another report does not name the erased one that confirmed it, and the match ends", async () => {
    const geometry: Point = { type: "Point", coordinates: [11.5, 49] };
    const location = { geometry, extent: "point", geometryOrigin: "source", fuzziness: "exact" };
    const official = await seedFeedSituation(
      sql,
      "E-official",
      { ...saying("E-official"), location },
      T0,
    );
    const key = await enrolledKey(sql, T1);
    const claim = situationClaim({ reportedAt: T1, nonce: nonce(), geometry });
    const { record } = await landAs(sql, key, claim, T1);
    expect(await crossValidateAgainstFeeds(sql, registry, record.id, T1)).toBe(official);
    expect(await left()).toContain(official);

    expect(await erase("situation", official)).toBe("erased");

    expect(await left()).not.toContain(official);
    // What confirmed it stands no longer, which the next sweep finds without the name.
    const problems: string[] = [];
    const sweep = () =>
      withdrawLapsedMatches(sql, registry, "2026-07-12T07:40:00.000Z", {
        log: (message) => problems.push(message),
      });
    expect([await sweep(), problems]).toEqual([1, []]);
    expect((await evidenceOf(sql, record.id)).routing_eligible).toBe(false);
    expect(await sweep()).toBe(0);
  }, 60_000);

  it("on the report it was merged into keeps the witness and not the name", async () => {
    const land = async (at: string) => {
      const key = await enrolledKey(sql, at);
      const geometry: Point = { type: "Point", coordinates: [9.5, 49] };
      const claim = situationClaim({ reportedAt: at, nonce: nonce(), geometry });
      return (await landAs(sql, key, claim, at)).record.id;
    };
    const survivor = await land(T0);
    const merged = await land(T1);
    await applyCorroboration(sql, registry, survivor, merged, T1);
    expect((await evidenceOf(sql, merged)).tombstone_reason).toBe("superseded");

    expect(await erase("situation", merged)).toBe("erased");

    expect(await left()).not.toContain(merged);
    const kept = await sql`
      SELECT evidence_kind FROM conditions.report_evidence WHERE record_id = ${survivor} ORDER BY id`;
    expect(kept.map((row) => row["evidence_kind"])).toEqual(["report", "confirm"]);
  }, 60_000);
});
