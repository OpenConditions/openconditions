import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import { type DomainDescriptor, loadCatalog } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import { permitAcquisition } from "../acquisition/permit.js";
import { INGEST_DOMAINS } from "../domains.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { lastAttempt } from "./helpers/fuel-poll.js";
import { fakeLookup } from "./helpers/on-demand.js";

/**
 * A format whose next request depends on an earlier answer, added as the guide
 * says (`docs/adding-feeds.md`): operations in the descriptor of its domain, a
 * `plan` beside the parser and a feed in an operator's catalogue. It keeps no
 * state, and nothing of the service is touched for it.
 */
vi.mock("@openconditions/roads/descriptor", async (importOriginal) => {
  const original = await importOriginal<{ roadsDomain: DomainDescriptor }>();
  const { roadsDomain } = original;
  const demo: SlotDescriptor = {
    id: "demo",
    family: "demo",
    kind: "situations",
    products: ["events"],
    modes: ["full"],
    roles: { main: { required: true }, items: { required: true } },
    operations: {
      index: { role: "main", arguments: {}, most: 1 },
      item: {
        role: "items",
        arguments: { id: { type: "string", pattern: "\\d{3}", from: ["index"] } },
        most: 50,
      },
    },
    acquisition: {
      name: "Demo",
      rounds: 3,
      requests: 51,
      answerBytes: 100_000,
      totalBytes: 1_000_000,
      timeoutSec: 30,
    },
  };
  return { ...original, roadsDomain: { ...roadsDomain, slots: { ...roadsDomain.slots, demo } } };
});

const directory = mkdtempSync(join(tmpdir(), "planned-format-"));
let db: TestDatabase;
let runner: ImporterRunner;

beforeAll(async () => {
  mkdirSync(join(directory, "feeds/roads"), { recursive: true });
  writeFileSync(
    join(directory, "feeds/roads/lu.jsonc"),
    JSON.stringify({
      $schema: "../schema/roads.schema.json",
      feeds: [
        {
          operator: "demo",
          product: "events",
          name: "Closures of a format of their own",
          tier: "authoritative",
          format: "demo",
          endpoints: {
            main: { url: "https://demo.example/index", cadenceSec: 300 },
            items: { url: "https://demo.example/items/{id}", cadenceSec: 300 },
          },
          freshnessWindowSec: 900,
          license: "CC0-1.0",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "Demo",
          privacyUrl: "https://demo.example/privacy",
          homepage: "https://demo.example/",
        },
      ],
    }),
  );
  const artifact = await writeArtifact({
    family: "roads/demo",
    entry: entryOf(join(import.meta.dirname, "importers/planned-format.ts")),
    directory,
    name: (digest) => `demo.${digest.slice(0, 16)}.mjs`,
    slots: [{ slot: "roads/demo", modes: ["full"], decoders: [], plan: true }],
  });
  runner = createImporterRunner({ artifacts: { current: async () => artifact } });
  db = await createTestDatabase();
}, 120_000);
afterAll(async () => {
  await runner?.close();
  await db?.close();
  rmSync(directory, { recursive: true, force: true });
});

it("a format that plans its requests and keeps no state runs on the service as it is", async () => {
  const { feeds } = loadCatalog(INGEST_DOMAINS, join(directory, "feeds"));
  const feed = permitAcquisition(feeds.find(({ format }) => format === "demo")!);
  expect(feed.id).toBe("lu-demo-events");
  await syncSources(db.sql, [feed]);

  const items: Record<string, object> = {
    "007": { road: "A 7", at: [6.1, 49.7] },
    "008": { road: "B 8", at: [6.2, 49.8] },
    "009": { road: "N 9", at: [6.3, 49.6] },
  };
  let index = ["007", "008", "009"];
  const down = new Set<string>();
  let asked: string[] = [];
  const roles = createRoleState();
  const poll = async (minute: number) => {
    asked = [];
    return runSource(feed, {
      sql: db.sql,
      importers: runner,
      roles,
      lookup: fakeLookup,
      now: () => new Date(Date.parse("2027-01-01T08:00:00Z") + minute * 60_000).toISOString(),
      fetch: (async (url: string | URL | Request) => {
        const { pathname } = new URL(String(url));
        asked.push(pathname);
        if (down.has(pathname)) return new Response(null, { status: 503 });
        if (pathname === "/index") return new Response(index.join("\n"));
        return Response.json(items[pathname.slice("/items/".length)]);
      }) as typeof fetch,
    });
  };
  const live = async () =>
    (
      await db.sql<{ id: string }[]>`
        SELECT id FROM conditions.situation
         WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
    ).map(({ id }) => id.split(":").at(-1));

  expect(await poll(0)).toMatchObject({ outcome: "changed", inserted: 3 });
  expect(asked).toEqual(["/index", "/items/007", "/items/008", "/items/009"]);
  expect(await live()).toEqual(["007", "008", "009"]);
  expect(await db.sql`SELECT 1 FROM conditions.importer_checkpoint`).toHaveLength(0);

  // Every request of the plan belongs to the poll: with one failed nothing is concluded.
  index = ["007"];
  down.add("/items/007");
  expect((await poll(5)).error).toContain("503");
  expect(await live()).toEqual(["007", "008", "009"]);
  expect((await lastAttempt(db.sql, feed.id)).outcome).toBe("failed");
  down.clear();

  // One its publisher names as over ends, and so does one the whole answer leaves out.
  index = ["007", "008"];
  items["008"] = { over: true };
  expect(await poll(10)).toMatchObject({ deleted: 2 });
  expect(await live()).toEqual(["007"]);

  // An index of nothing is held back like the empty answer of any other feed.
  index = [];
  expect((await poll(15)).error).toMatch(/shrank from 1 to 0/);
  expect(await live()).toEqual(["007"]);
}, 120_000);
