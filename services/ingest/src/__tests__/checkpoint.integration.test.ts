import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { NOTHING_PUBLISHED, WorkSuperseded } from "../authority/permit.js";
import type { InstalledArtifact } from "../importers/artifacts.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { type CheckpointedPoll, readCheckpoint, runCheckpointed } from "../pipeline/checkpoint.js";
import { asPoll, openAttempt } from "./helpers/authority.js";
import { buildLedger, ledgerFacts, ledgerFeed, ledgerPort } from "./helpers/ledger.js";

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

const minute = (n: number) => `2026-12-31T08:${String(n).padStart(2, "0")}:00.000Z`;

/** One poll with the reader named; `over` replaces a step of it. */
async function poll(reader: string, n: number, over: Partial<CheckpointedPoll<string>> = {}) {
  installed = readers[reader]!;
  const at = minute(n);
  const permit = await openAttempt(db.sql, feed, at);
  const port = ledgerPort();
  const held = await readCheckpoint(db.sql, feed.id);
  const run = asPoll(db.sql, permit, at, (attempt) =>
    runCheckpointed<string>({
      src: feed,
      deps: { importers: runner },
      attempt,
      held,
      facts: ledgerFacts(at),
      port,
      signal: AbortSignal.timeout(20_000),
      check: () => ({ until: at }),
      publish: async () => ({
        result: "published",
        terminal: { ...NOTHING_PUBLISHED, outcome: "changed", error: null, durationMs: 1 },
      }),
      ...over,
    }),
  );
  return { run, port, permit };
}
const done = async (reader: string, n: number) => (await poll(reader, n)).run;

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
  const rows = await db.sql`SELECT importer FROM conditions.importer_checkpoint`;
  expect(rows).toEqual([{ importer: readers["one"]!.digest }]);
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
  const { run, port } = await poll("one", 3);
  await expect(run).rejects.toThrow(
    /the state of hazards\/geonet is in version 2 \(revision 2, of 2026-12-31T08:02:00\.000Z\).*reads version 1/,
  );
  expect(port.asked).toEqual([]);
  expect(await state()).toEqual(before);
  // Put back, the newer reader goes on as if nothing had been.
  await done("two", 4);
  expect(await state()).toEqual(after(2, 1, 2, 4));
});

it("is not replaced by a proposal made from an older revision", async () => {
  await done("one", 1);
  const stale = await readCheckpoint(db.sql, feed.id);
  await done("one", 2);
  const { run } = await poll("one", 3, { held: stale });
  await expect(run).rejects.toThrow(
    /read at revision 1 is at 2 now; nothing of the poll was stored/,
  );
  const { run: first } = await poll("one", 3, { held: undefined });
  await expect(first).rejects.toThrow(/read at revision none is at 2 now/);
  expect(await state()).toEqual(after(1, 1, 2));
});

it("never goes back in time", async () => {
  await done("one", 5);
  const { run } = await poll("one", 4);
  await expect(run).rejects.toThrow("nothing of the poll was stored");
  expect(await state()).toEqual(after(1, 5));
});

it("stays with a publication that fails, one that is refused and one that lost its authority", async () => {
  await done("one", 1);
  const before = await state();
  const marker = () => db.sql`SELECT 1 FROM conditions.jma_download`;
  const failing = await poll("one", 2, {
    publish: async ({ tx }) => {
      await tx`INSERT INTO conditions.jma_download VALUES ('marker', ${feed.id}, '{}')`;
      throw new Error("canonical publication failed");
    },
  });
  await expect(failing.run).rejects.toThrow("canonical publication failed");
  expect(await marker()).toEqual([]);
  expect(await state()).toEqual(before);

  let published = false;
  const refused = await poll("one", 3, {
    check: () => {
      throw new Error("the proposed state forgets a cancellation");
    },
    publish: async () => {
      published = true;
      throw new Error("published");
    },
  });
  await expect(refused.run).rejects.toThrow("forgets a cancellation");
  expect(published).toBe(false);

  const denied = await poll("one", 4, {
    publish: async ({ tx }) => {
      await db.sql`UPDATE conditions.source_approval SET epoch = epoch + 1 WHERE source_id = ${feed.id}`;
      await tx`INSERT INTO conditions.jma_download VALUES ('marker', ${feed.id}, '{}')`;
      return {
        result: "published",
        terminal: { ...NOTHING_PUBLISHED, outcome: "changed", error: null, durationMs: 1 },
      };
    },
  });
  await expect(denied.run).rejects.toThrow(WorkSuperseded);
  expect(await marker()).toEqual([]);
  expect(await state()).toEqual(before);
});

it("survives a child killed between its rounds", async () => {
  await done("one", 1);
  const before = await state();
  const answering = ledgerPort();
  const { run } = await poll("one", 2, {
    port: {
      async perform(request) {
        if (request.operation === "window") {
          for (const { pid } of runner.children().small) process.kill(pid!, "SIGKILL");
        }
        return answering.perform(request);
      },
    },
  });
  // The next round may start another child: it either ends the poll whole or not at all.
  await run.catch(() => undefined);
  expect([before, after(1, 1, 2)]).toContainEqual(await state());
  await done("one", 3);
  expect((await state())!.polls.at(-1)).toBe(minute(3));
});
