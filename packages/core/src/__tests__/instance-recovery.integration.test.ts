import {
  contributionsRoleUrl,
  createTestDatabase,
  federationRoleUrl,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sealInstanceId } from "../instance-identity.js";
import {
  holdRestored,
  isInstanceHeld,
  readRecovery,
  releaseHold,
  waitForRecovery,
} from "../instance-recovery.js";

let db: TestDatabase;
const open: TestDatabase[] = [];
beforeEach(async () => {
  db = await createTestDatabase();
  open.push(db);
  await db.sql`SELECT conditions.grant_consumer_roles()`;
  await sealInstanceId(db.sql, "a.example.org");
}, 120_000);
afterEach(async () => {
  for (const database of open.splice(0)) await database.close();
}, 30_000);

/** What a backup of the database is once it was restored into another one. */
async function restored(): Promise<TestDatabase> {
  const copy = await createTestDatabase({ copyOf: db });
  open.push(copy);
  return copy;
}

/** What the services beside the ingest service wait for at their start, under their own logins. */
it.each([
  ["contributions", contributionsRoleUrl],
  ["federation", federationRoleUrl],
] as const)(
  "has the %s service wait while a restored instance is held, and no other",
  async (_, url) => {
    const service = postgres(url(db), { max: 1, onnotice: () => {} });
    try {
      await waitForRecovery(service, { onWait: () => expect.unreachable() });
    } finally {
      await service.end();
    }
    // Nobody said a word of the restore: the database tells it all the same.
    const copy = await restored();
    const beside = postgres(url(copy), { max: 1, onnotice: () => {} });
    try {
      let told = 0;
      let started = false;
      const waiting = waitForRecovery(beside, { pollMs: 20, onWait: () => (told += 1) }).then(
        () => {
          started = true;
        },
      );
      await new Promise((done) => setTimeout(done, 200));
      expect([told, started]).toEqual([1, false]);
      await holdRestored(copy.sql);
      await new Promise((done) => setTimeout(done, 100));
      expect(started).toBe(false);
      await copy.sql.begin((tx) => releaseHold(tx));
      await waiting;
      expect(told).toBe(1);
    } finally {
      await beside.end();
    }
  },
);

describe("a restored database", () => {
  it("is held from the moment a host says so, since when the backup was taken", async () => {
    await db.sql`INSERT INTO conditions.instance_state (revision) VALUES (41)`;
    await db.sql`
      INSERT INTO conditions.source_approval
        (source_id, epoch, review, reviewed, execution, generation, schedule, blocked)
      VALUES ('runs', 1, 'r1.aa', '{}', 'e', 3, 's', NULL), ('idle', 1, 'r1.bb', '{}', 'e', 3, 's', 'unused'),
             ('ended', 2, NULL, '{}', NULL, 3, NULL, NULL)`;
    const takenAt = new Date("2026-12-30T04:00:00.000Z");
    const notice = await holdRestored(db.sql, { backup: "weekly", takenAt });
    expect(notice).toMatch(/is held.*since 2026-12-30T04:00:00\.000Z.*setup resume/s);
    expect(await isInstanceHeld(db.sql)).toBe(true);
    expect(await readRecovery(db.sql)).toMatchObject({
      origin: "database",
      exportedAt: takenAt,
      exportedRevision: 41,
      resumedAt: null,
    });
    // What was under way when it was lost is under way no more.
    expect(
      await db.sql`SELECT source_id, generation::int, blocked FROM conditions.source_approval ORDER BY 1`,
    ).toEqual([
      { source_id: "ended", generation: 3, blocked: null },
      { source_id: "idle", generation: 4, blocked: "unused" },
      { source_id: "runs", generation: 4, blocked: "recovering" },
    ]);
    expect(
      await db.sql`SELECT revision::int, restricted_revision::int FROM conditions.instance_state`,
    ).toEqual([{ revision: 42, restricted_revision: 42 }]);
    expect(
      await db.sql`SELECT action, actor, revision::int, review ->> 'backup' AS backup
                     FROM conditions.instance_decision`,
    ).toEqual([{ action: "restore", actor: "host:restore", revision: 42, backup: "weekly" }]);
    // Said twice, it stays the one restore it was.
    await holdRestored(db.sql, { backup: "another" });
    expect(await readRecovery(db.sql)).toMatchObject({ exportedAt: takenAt, exportedRevision: 41 });
  });

  it("is told from the one the instance was sealed in, until it goes on there", async () => {
    expect(await isInstanceHeld(db.sql)).toBe(false);
    const copy = await restored();
    expect(await isInstanceHeld(copy.sql)).toBe(true);
    expect(await isInstanceHeld(db.sql)).toBe(false);
    await holdRestored(copy.sql);
    expect(await copy.sql.begin((tx) => releaseHold(tx))).toBe(true);
    expect(await isInstanceHeld(copy.sql)).toBe(false);
  });

  it("serves no measured speed by its tile function while it is held", async () => {
    await db.sql`INSERT INTO conditions.road_graph_state
      (generation, regions, highway_classes, pbf_provenance, imported_at, activated_at)
      VALUES ('current','[]','[]','[]',now(),now())`;
    await db.sql`INSERT INTO conditions.segment_speed_publication (published_at, travel_times_ready, graph_generation)
      VALUES (now(), true, 'current')`;
    const current = async ({ sql }: TestDatabase) =>
      (await sql<{ now: boolean }[]>`SELECT conditions.segment_speeds_current() AS now`)[0]?.now;
    expect(await current(db)).toBe(true);
    const copy = await restored();
    expect(await current(copy)).toBe(false);
    await copy.sql.begin((tx) => releaseHold(tx));
    expect(await current(copy)).toBe(true);
  });

  it("leaves a database alone that no instance is sealed in", async () => {
    await db.sql`TRUNCATE conditions.instance_identity`;
    expect(await holdRestored(db.sql)).toBeUndefined();
    expect(await readRecovery(db.sql)).toBeUndefined();
  });
});
