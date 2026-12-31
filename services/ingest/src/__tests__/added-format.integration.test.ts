import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlotDescriptor } from "@openconditions/importer-contract";
import { createFetchState, type DomainDescriptor } from "@openconditions/ingest-framework";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { entryOf, writeArtifact } from "../../tools/build-importers.js";
import { permitAcquisition } from "../acquisition/permit.js";
import { loadIngestCatalog } from "../domains.js";
import { families, SLOTS } from "../importers/registry.js";
import { createImporterRunner, type ImporterRunner } from "../importers/runner.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { fakeLookup } from "./helpers/on-demand.js";

/**
 * A format is added as its authors add one: a descriptor in its domain's
 * package, a reader package and a feed in an operator's catalogue. The one mock
 * stands for the changed domain package. Nothing of the service is touched, or
 * knows the format's name.
 */

vi.mock("@openconditions/parking/descriptor", async (importOriginal) => {
  const original = await importOriginal<{ parkingDomain: DomainDescriptor }>();
  const { parkingDomain } = original;
  const boards: SlotDescriptor = {
    id: "boards",
    family: "boards",
    kind: "features",
    products: ["parking"],
    produces: { kinds: ["parking_site"], properties: ["parking.available"] },
    modes: ["full", "status"],
    roles: {
      main: { required: true },
      status: { required: false, status: true, states: "whole" },
    },
    facts: { cadenceSec: "required" },
  };
  return {
    ...original,
    parkingDomain: { ...parkingDomain, slots: { ...parkingDomain.slots, boards } },
  };
});

const ROOT = join(import.meta.dirname, "../../../..");
const directory = mkdtempSync(join(tmpdir(), "added-format-"));
let db: TestDatabase;
let runner: ImporterRunner;

beforeAll(async () => {
  mkdirSync(join(directory, "feeds/parking"), { recursive: true });
  writeFileSync(
    join(directory, "feeds/parking/li.jsonc"),
    JSON.stringify({
      $schema: "../schema/parking.schema.json",
      feeds: [
        {
          operator: "boards",
          product: "parking",
          name: "Car parks of a format of their own",
          tier: "authoritative",
          format: "boards",
          endpoints: {
            main: { url: "https://boards.example/sites", cadenceSec: 3600 },
            status: { url: "https://boards.example/free", cadenceSec: 60 },
          },
          freshnessWindowSec: 900,
          license: "CC0-1.0",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "Boards",
          privacyUrl: "https://boards.example/privacy",
          homepage: "https://boards.example/",
        },
      ],
    }),
  );
  const family = families().find((entry) => entry.family === "parking/boards");
  expect([...(family?.slots.keys() ?? [])]).toEqual(["parking/boards"]);
  const artifact = await writeArtifact({
    family: "parking/boards",
    entry: entryOf(join(import.meta.dirname, "importers/added-format.ts")),
    directory,
    name: (digest) => `boards.${digest.slice(0, 16)}.mjs`,
    slots: [{ slot: "parking/boards", modes: ["full", "status"], decoders: [], plan: false }],
  });
  runner = createImporterRunner({
    artifacts: {
      current: async (name) => {
        if (name !== artifact.family) throw new Error(`no importer is installed for ${name}`);
        return artifact;
      },
    },
  });
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await runner?.close();
  await db?.close();
  rmSync(directory, { recursive: true, force: true });
});

it("a format of a domain runs on the service as it is, by its package and a feed", async () => {
  expect(SLOTS.has("parking/boards")).toBe(true);
  const catalog = await loadIngestCatalog({ OPENCONDITIONS_FEEDS_DIR: join(directory, "feeds") });
  const listed = catalog.feeds.find((candidate) => candidate.format === "boards");
  if (listed === undefined) throw new Error("the operator's catalogue brought no feed");
  const feed = permitAcquisition(listed);
  await syncSources(db.sql, [feed]);

  let free = "a|12\nb|3\n";
  const asked: string[] = [];
  const roles = createRoleState();
  const fetchState = createFetchState();
  const poll = (now: string) =>
    runSource(feed, {
      sql: db.sql,
      importers: runner,
      roles,
      fetchState,
      lookup: fakeLookup,
      now: () => now,
      fetch: (async (url: string | URL | Request) => {
        const { pathname } = new URL(String(url));
        asked.push(pathname);
        return new Response(
          pathname === "/sites" ? "a|9.52|47.14|Station\nb|9.53|47.15|Castle\n|nowhere\n" : free,
        );
      }) as typeof fetch,
    });
  const held = async () => {
    const rows = await db.sql<{ site: string; free: string }[]>`
      SELECT feature_id AS site, value_num::text AS free FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND property = 'parking.available' ORDER BY feature_id`;
    return rows.map((row) => `${row.site.split(":").at(-1)}=${Number(row.free)}`);
  };

  expect(await poll("2026-12-01T00:00:00Z")).toMatchObject({
    outcome: "changed",
    skipped: { malformed: 1 },
  });
  expect(await held()).toEqual(["a=12", "b=3"]);

  // The next poll reads live states alone, placed by the reader's own index.
  free = "a|11\nb|3\nunknown|5\n";
  expect(await poll("2026-12-01T00:01:00Z")).toMatchObject({ outcome: "changed", rejected: 1 });
  expect(await held()).toEqual(["a=11", "b=3"]);
  expect(asked).toEqual(["/sites", "/free", "/free"]);

  const [stored] = await db.sql`
    SELECT record #>> '{provenance,sourceFormat}' AS format,
           record #>> '{provenance,attribution,provider}' AS provider
      FROM conditions.feature WHERE source_id = ${feed.id} LIMIT 1`;
  expect(stored).toEqual({ format: "boards", provider: "Boards" });
});

it("no file of the service names the format", () => {
  const named = execFileSync(
    "git",
    [
      "grep",
      "--untracked",
      "-lwE",
      "parking/boards|['\"]boards['\"]",
      "--",
      "services",
      "packages",
      "scripts",
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  const files = named.split("\n").filter(Boolean);
  expect(files.filter((file) => !file.includes("/__tests__/"))).toEqual([]);
});
