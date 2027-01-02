import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WorkSuperseded } from "../authority/permit.js";
import { slotOf } from "../domains.js";
import type { InstalledArtifact } from "../importers/artifacts.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { readCheckpoint } from "../pipeline/checkpoint.js";
import type { RunResult } from "../pipeline/run.js";
import { runSession, type TrustedChecks } from "../pipeline/session.js";
import { asPoll, openAttempt, testAuthority } from "./helpers/authority.js";
import { buildLedger, ledgerFeed } from "./helpers/ledger.js";
import { registry } from "./helpers/situations.js";

/**
 * The state of a source across the readers that take turns with it. Each
 * version of the ledger reader appends the poll it runs, so a state that was
 * ever rewound, or read from an older copy, shows a missing or repeated one.
 */

let db: TestDatabase;
let directory: string;
let installed: InstalledArtifact;
let runner: ImporterRunner;
const readers: Record<string, InstalledArtifact> = {};
const feed: CatalogFeed = ledgerFeed();

beforeAll(async () => {
  db = await createTestDatabase();
  directory = mkdtempSync(join(tmpdir(), "checkpoint-"));
  readers["one"] = await buildLedger(directory, 1, [1]);
  readers["bridge"] = await buildLedger(directory, 1, [1, 2]);
  readers["two"] = await buildLedger(directory, 2, [1, 2]);
  runner = createImporterRunner({ artifacts: { current: async () => installed } });
}, 120_000);
afterAll(async () => {
  await runner?.close();
  await db?.close();
  rmSync(directory, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.importer_checkpoint, conditions.source_poll_attempt CASCADE`;
});

const minute = (n: number) =>
  new Date(Date.parse("2026-12-31T08:00:00Z") + n * 60_000).toISOString();

const ANSWER = { features: ["2026p000001", "2026p000002"] };

/** One poll with the reader named; `checks` are its trusted ones, `answer` what the publisher says. */
async function poll(
  reader: string,
  n: number,
  {
    answer = async () => ANSWER,
    ...over
  }: Partial<TrustedChecks> & { answer?: (url: string) => Promise<object> } = {},
  checks: TrustedChecks | undefined = {
    check: () => ({ coverage: { until: minute(n) } }),
    ...over,
  },
) {
  installed = readers[reader]!;
  const at = minute(n);
  const permit = await openAttempt(db.sql, feed, at);
  const asked: string[] = [];
  const run = asPoll(db.sql, permit, at, async (attempt) =>
    runSession(
      feed,
      slotOf(feed).acquisition!,
      {
        sql: db.sql,
        authority: await testAuthority(db.sql),
        importers: runner,
        now: () => at,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: async (input) => {
          asked.push(String(input));
          return Response.json(await answer(String(input)));
        },
        model: { registry, instanceId: "test.local" },
      },
      attempt,
      checks,
    ),
  );
  return { run, asked, permit };
}
const done = async (reader: string, n: number) => {
  const { error } = await (await poll(reader, n)).run;
  if (error !== undefined) throw new Error(error);
};
const errorOf = async (run: Promise<RunResult>) => (await run).error;

const state = async () => {
  const held = await readCheckpoint(db.sql, feed.id);
  return (
    held && {
      version: held.version,
      revision: held.revision,
      asOf: held.asOf,
      coverage: held.coverage,
      polls: (JSON.parse(Buffer.from(held.data).toString()) as { polls: string[] }).polls,
    }
  );
};
const after = (version: number, ...polls: number[]) => ({
  version,
  revision: String(polls.length),
  asOf: minute(polls.at(-1)!),
  coverage: { until: minute(polls.at(-1)!) },
  polls: polls.map(minute),
});

it("moves with each publication, and is one row however many readers wrote it", async () => {
  await done("one", 1);
  await done("one", 2);
  expect(await state()).toEqual(after(1, 1, 2));
  const rows = await db.sql`SELECT slot, importer FROM conditions.importer_checkpoint`;
  expect(rows).toEqual([{ slot: "hazards/geonet", importer: readers["one"]!.digest }]);
});

it("rejects a different slot's state before acquisition even at the same version", async () => {
  await done("one", 1);
  await db.sql`UPDATE conditions.importer_checkpoint SET slot = 'hazards/jma-xml'`;
  const { run, asked } = await poll("one", 2);
  expect(await errorOf(run)).toMatch(/hazards\/jma-xml.*hazards\/geonet/);
  expect(asked).toEqual([]);
  expect(await state()).toEqual(after(1, 1));
});

it("goes on through an upgrade, a rollback that can read it and a second upgrade", async () => {
  await done("one", 1);
  await done("bridge", 2);
  await done("two", 3);
  expect(await state()).toEqual(after(2, 1, 2, 3));
  // Rolled back: the older reader goes on from the current state, not from its own last one.
  await done("bridge", 4);
  expect(await state()).toEqual(after(1, 1, 2, 3, 4));
  await done("two", 5);
  expect(await state()).toEqual(after(2, 1, 2, 3, 4, 5));
});

it("stands still under a reader that cannot read it, which is told why and asks for nothing", async () => {
  await done("one", 1);
  await done("two", 2);
  const before = await state();
  const { run, asked } = await poll("one", 3);
  expect(await errorOf(run)).toMatch(
    /the state of hazards\/geonet is in version 2 \(revision 2, of 2026-12-31T08:02:00\.000Z\).*reads version 1/,
  );
  expect(asked).toEqual([]);
  expect(await state()).toEqual(before);
  // Put back, the newer reader goes on as if nothing had been.
  await done("two", 4);
  expect(await state()).toEqual(after(2, 1, 2, 4));
});

it("is not replaced by a proposal made from an older revision", async () => {
  /** A poll that another one, of `m`, overtakes while it waits for its answers. */
  const overtaken = async (n: number, m: number) => {
    let first = true;
    const { run } = await poll("one", n, {
      answer: async () => {
        if (first) {
          first = false;
          await done("one", m);
        }
        return ANSWER;
      },
    });
    return errorOf(run);
  };
  expect(await overtaken(1, 2)).toMatch(/read at revision none is at 1 now/);
  expect(await overtaken(3, 4)).toMatch(
    /read at revision 1 is at 2 now; nothing of the poll was stored/,
  );
  expect(await state()).toEqual(after(1, 2, 4));
});

it("never goes back in time", async () => {
  await done("one", 5);
  const { run, asked } = await poll("one", 4);
  expect(await errorOf(run)).toMatch(/cannot follow one of/);
  expect(asked).toEqual([]);
  expect(await state()).toEqual(after(1, 5));
});

it("stays with a publication that fails, one that is refused and one that lost its authority", async () => {
  await done("one", 1);
  const before = await state();
  const marker = () => db.sql`SELECT 1 FROM conditions.jma_download`;
  const mark = (tx: postgres.TransactionSql) =>
    tx`INSERT INTO conditions.jma_download VALUES ('marker', ${feed.id}, '{}')`;
  const failing = await poll("one", 2, {
    check: () => ({
      coverage: {},
      confirm: async (tx) => {
        await mark(tx);
        throw new Error("a unit in force would end");
      },
    }),
  });
  expect(await errorOf(failing.run)).toContain("a unit in force would end");
  expect(await marker()).toEqual([]);
  expect(await state()).toEqual(before);

  const refused = await poll("one", 3, {
    check: () => {
      throw new Error("the proposed state forgets a cancellation");
    },
  });
  expect(await errorOf(refused.run)).toContain("forgets a cancellation");
  expect(await state()).toEqual(before);

  const denied = await poll("one", 4, {
    check: () => ({
      coverage: {},
      confirm: async (tx) => {
        await db.sql`UPDATE conditions.source_approval SET epoch = epoch + 1 WHERE source_id = ${feed.id}`;
        await mark(tx);
      },
    }),
  });
  await expect(denied.run).rejects.toThrow(WorkSuperseded);
  expect(await marker()).toEqual([]);
  expect(await state()).toEqual(before);
});

describe("a session nothing in the service knows by name", () => {
  const live = async () =>
    (
      await db.sql<{ id: string; reason: string | null }[]>`
        SELECT record #>> '{provenance,recordId}' AS id, tombstone_reason AS reason
          FROM conditions.situation WHERE source_id = ${feed.id} ORDER BY id`
    ).map(({ id, reason }) => `${id} ${reason ?? "live"}`);
  const session = async (n: number, answer: object) =>
    (await poll("one", n, { answer: async () => answer }, undefined)).run;

  it("has its records and its state committed together, and ends what its publisher ends", async () => {
    await db.sql`DELETE FROM conditions.situation WHERE source_id = ${feed.id}`;
    const quakes = ["2026p000001", "2026p000002"];
    expect(await session(1, { ...ANSWER, quakes })).toMatchObject({ outcome: "changed", count: 2 });
    expect(await live()).toEqual(["2026p000001 live", "2026p000002 live"]);
    expect(await state()).toMatchObject({ coverage: {}, polls: [minute(1)] });
    // One left out has not ended; one the publisher names as ended has.
    expect(await session(2, { ...ANSWER, ended: ["2026p000002"] })).toMatchObject({ deleted: 1 });
    expect(await live()).toEqual(["2026p000001 live", "2026p000002 withdrawn"]);
    // Past its own end, a record the publisher says nothing more of expires.
    expect(await session(62, ANSWER)).toMatchObject({ outcome: "complete_empty" });
    expect(await live()).toEqual(["2026p000001 expired", "2026p000002 withdrawn"]);
    expect((await state())?.polls).toEqual([minute(1), minute(2), minute(62)]);
  });

  it("ends nothing that only its state names", async () => {
    await session(1, ANSWER);
    const before = await state();
    const result = await session(2, { ...ANSWER, recall: true });
    expect(result.error).toContain("is ended without an answer that names it");
    expect(await state()).toEqual(before);
  });

  it("advances no state past a record that cannot be stored", async () => {
    await session(1, ANSWER);
    const before = await state();
    const result = await session(2, { ...ANSWER, quakes: ["2026p\u0000"] });
    expect(result.error).toBeDefined();
    expect(await state()).toEqual(before);
  });
});

it("survives a child killed between its rounds", async () => {
  await done("one", 1);
  const before = await state();
  const { run } = await poll("one", 2, {
    answer: async (url) => {
      if (url.includes("starttime")) {
        for (const { pid } of runner.children().small) process.kill(pid!, "SIGKILL");
      }
      return ANSWER;
    },
  });
  // The next round may start another child: it either ends the poll whole or not at all.
  await run.catch(() => undefined);
  expect([before, after(1, 1, 2)]).toContainEqual(await state());
  await done("one", 3);
  expect((await state())!.polls.at(-1)).toBe(minute(3));
});
