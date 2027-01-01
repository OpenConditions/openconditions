import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * SQL text is outside what a type can check, so every statement that writes a
 * table readers see is listed here with why it may. `published-rows.ts` stamps
 * its writes; each other statement either runs in `SourcePublication.write`
 * or changes only what no reader is shown.
 */
const WRITERS: Record<string, string> = {
  "packages/federation/src/receive/controls.ts": "the peer tables, by name",
  "packages/federation/src/receive/items.ts": "the peer tables, by name",
  "packages/federation/src/receive/landing.ts": "the peer tables, by name",
  "packages/storage/src/published-rows.ts": "stamps what it writes",
  "packages/storage/src/bulk.ts": "the statements published-rows.ts builds on",
  "packages/storage/src/canonical-view.ts": "a moved crowd reading, in a publication's write",
  "packages/storage/src/fused-rows.ts": "fused readings, which no source publishes",
  "packages/storage/src/observation-rollup.ts": "the rollup tables, by name",
  "packages/storage/src/observation-series-write.ts": "the receipt of an unchanged reading",
  "packages/storage/src/observation-transient.ts": "the receipt of an unchanged reading",
  "packages/storage/src/sweep.ts": "lapsed crowd evidence, in a publication's write, and reporters",
  "services/contributions-api/src/landing/land.ts": "a reviewer's flag",
  "services/contributions-api/src/reviewer/decide.ts": "a reviewer's flag",
  "services/contributions-api/src/reviewer/streetcomplete.ts": "a reviewer's flag",
  "services/contributions-api/src/subclaim/vote.ts": "a reviewer's flag",
  "services/ingest/src/pipeline/publish.ts": "when a level of service was last seen",
};

/** A write of one of the four tables by name, or of a table whose whole name is interpolated. */
const WRITE =
  /\b(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE|MERGE INTO)\s+(?:ONLY\s+)?(?:"?conditions"?\."?(?:situation|feature|offer|observation_latest)\b(?![\w"_])|conditions\.\$\{\w+\}(?!_))/;

const root = fileURLToPath(new URL("../../../../", import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "__tests__"].includes(entry.name)) yield* sources(path);
    } else if (/(?<!\.test|\.integration|\.d)\.ts$/.test(entry.name)) yield path;
  }
}

it("no statement writes a table readers see but the listed ones", () => {
  const found = new Set<string>();
  for (const area of ["packages", "services"]) {
    for (const name of readdirSync(join(root, area))) {
      for (const path of sources(join(root, area, name))) {
        if (WRITE.test(readFileSync(path, "utf8"))) {
          found.add(relative(root, path));
        }
      }
    }
  }
  expect([...found].sort()).toEqual(Object.keys(WRITERS).sort());
});
