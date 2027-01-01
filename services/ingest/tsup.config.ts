import { readdirSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";
import { buildLaunchers } from "./tools/build-importers.js";
import { buildRelease } from "./tools/build-release.js";

// @openconditions/core is inlined into this bundle (noExternal), so its
// drizzle-kit migrations folder no longer travels with it. runMigrations()
// reads those files at runtime, so copy them next to the bundle entry
// (dist/drizzle); core resolves `./drizzle` there. Lives inside dist/ so it
// rides the existing turbo `dist/**` output cache and the Docker `COPY dist`.
const coreDrizzle = fileURLToPath(new URL("../../packages/core/drizzle", import.meta.url));
const bundledDrizzle = fileURLToPath(new URL("./dist/drizzle", import.meta.url));

// The importer release this image carries: the readers, which the service starts
// as child processes and holds none of the code of, the feed catalogue, and the
// manifest that names every byte of both. Lives in dist/ so it rides the turbo
// dist/** cache and the Docker `COPY dist`.
const release = fileURLToPath(new URL("./dist", import.meta.url));
// What starts those readers on Linux. It is this service's own, whatever release they are of.
const launchers = fileURLToPath(new URL("./dist/launchers", import.meta.url));

// The roots published releases go back to, where there are any: an image trusts the newest.
const repoTrust = fileURLToPath(new URL("./trust", import.meta.url));
const bundledTrust = fileURLToPath(new URL("./dist/trust/root.json", import.meta.url));

export default defineConfig({
  // The operator's commands (`node dist/feed-review.js` in the image) run from
  // files of their own, next to the entry.
  entry: {
    index: "src/index.ts",
    raw: "src/ops/raw.ts",
    bootstrap: "src/ops/bootstrap.ts",
    instance: "src/ops/instance.ts",
  },
  format: ["esm"],
  sourcemap: true,
  clean: true,
  outDir: "dist",
  // impit is a native module, imported lazily by the ingest framework's
  // impersonating fetch; esbuild cannot bundle its per-platform binaries.
  external: ["fastify", "postgres", "croner", "impit"],
  noExternal: [/^@openconditions\//, "fast-xml-parser", "drizzle-orm"],
  bundle: true,
  async onSuccess() {
    await rm(bundledDrizzle, { recursive: true, force: true });
    await cp(coreDrizzle, bundledDrizzle, { recursive: true });
    await buildRelease(release);
    await buildLaunchers(launchers);
    const [newest] = readdirSync(repoTrust)
      .filter((name) => /^\d+\.root\.json$/.test(name))
      .sort((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10));
    if (newest !== undefined) await cp(`${repoTrust}/${newest}`, bundledTrust);
  },
});
