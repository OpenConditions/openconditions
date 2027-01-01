import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

// @openconditions/core is inlined into this bundle (noExternal), so its
// drizzle-kit migrations folder no longer travels with it. The main.ts entry
// migrates nothing, but waitForSchemaVersion() reads the journal at boot for
// the version this build expects, so copy the folder next to the bundle entry
// (dist/drizzle), the same layout as the ingest image; core resolves
// `./drizzle` there. Lives inside dist/ so it rides the turbo `dist/**` output
// cache and the Docker `COPY dist`.
const coreDrizzle = fileURLToPath(new URL("../../packages/core/drizzle", import.meta.url));
const bundledDrizzle = fileURLToPath(new URL("./dist/drizzle", import.meta.url));

export default defineConfig({
  // dts is emitted only for the subpath.
  entry: ["src/index.ts", "src/main.ts", "src/contrib.ts"],
  format: ["esm"],
  dts: {
    entry: { contrib: "src/contrib.ts" },
  },
  sourcemap: true,
  clean: true,
  outDir: "dist",
  // impit is a native module, imported lazily by the ingest framework's
  // impersonating fetch; esbuild cannot bundle its per-platform binaries.
  external: ["postgres", "impit"],
  noExternal: [/^@openconditions\//, "drizzle-orm"],
  bundle: true,
  async onSuccess() {
    await rm(bundledDrizzle, { recursive: true, force: true });
    await cp(coreDrizzle, bundledDrizzle, { recursive: true });
  },
});
