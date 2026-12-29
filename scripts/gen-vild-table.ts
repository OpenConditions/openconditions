/** Regenerate one reviewed VILD release; never download "latest".
 * pnpm exec tsx scripts/gen-vild-table.ts --edition 6.14.A [--archive /path/to/VILD6.14.A.zip]
 * Optional --out writes a candidate elsewhere for byte-for-byte verification. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildVildSnapshot,
  verifyVildArchive,
  vildRelease,
} from "../packages/roads/src/tmc/vild-import.js";

async function main() {
  const { values } = parseArgs({
    options: {
      edition: { type: "string" },
      archive: { type: "string" },
      out: { type: "string" },
    },
    strict: true,
  });
  const release = vildRelease(values.edition);
  let archive: Buffer;
  if (values.archive) archive = readFileSync(values.archive);
  else {
    const response = await fetch(release.source.url);
    if (!response.ok) throw new Error(`VILD download failed: HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  verifyVildArchive(archive, release);
  const dir = mkdtempSync(join(tmpdir(), "oc-vild-import-"));
  try {
    const zip = join(dir, "source.zip");
    writeFileSync(zip, archive);
    execFileSync("unzip", ["-q", zip, "-d", dir]);
    const snapshot = buildVildSnapshot(
      {
        mainDbf: readFileSync(join(dir, `VILD${release.edition}.dbf`)),
        pointDbf: readFileSync(join(dir, "WGS84/vild_point.dbf")),
        pointShp: readFileSync(join(dir, "WGS84/vild_point.shp")),
        projection: readFileSync(join(dir, "WGS84/vild_point.prj"), "utf8"),
      },
      release,
    );
    if (snapshot.points.length !== release.pointCount)
      throw new Error(`VILD point count changed: ${snapshot.points.length}`);
    const out = resolve(
      values.out ?? `packages/roads/src/tmc/snapshots/vild-nl-${release.edition}.json`,
    );
    writeFileSync(out, `${JSON.stringify(snapshot)}\n`);
    console.log(`wrote ${snapshot.points.length} points from VILD ${snapshot.edition} to ${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
