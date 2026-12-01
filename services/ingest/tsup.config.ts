import { cp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

// @openconditions/core is inlined into this bundle (noExternal), so its
// drizzle-kit migrations folder no longer travels with it. runMigrations()
// reads those files at runtime, so copy them next to the bundle entry
// (dist/drizzle); core resolves `./drizzle` there. Lives inside dist/ so it
// rides the existing turbo `dist/**` output cache and the Docker `COPY dist`.
const coreDrizzle = fileURLToPath(new URL("../../packages/core/drizzle", import.meta.url));
const bundledDrizzle = fileURLToPath(new URL("./dist/drizzle", import.meta.url));

// The feed catalogue is read at runtime, so the repo's `feeds/` (every domain's
// region files and the shared credentials) is copied next to the entry, where
// the baked catalogue layer finds it at ./feeds. Lives in dist/ so it rides the
// turbo dist/** cache and the Docker `COPY dist`.
const repoFeeds = fileURLToPath(new URL("../../feeds", import.meta.url));
const bundledFeeds = fileURLToPath(new URL("./dist/feeds", import.meta.url));
const holidaysNotice = fileURLToPath(new URL("./src/pipeline/holidays/NOTICE", import.meta.url));
const bundledHolidaysNotice = fileURLToPath(new URL("./dist/holidays-NOTICE", import.meta.url));

export default defineConfig({
  // The parse child process runs from a file of its own, next to the entry, as
  // does the operator's OAuth2 login (`node dist/feed-auth.js` in the image).
  entry: {
    index: "src/index.ts",
    "jma-native-child": "src/pipeline/jma-native-child.ts",
    "parse-child": "src/pipeline/parse-child.ts",
    "feed-auth": "src/ops/feed-auth.ts",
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
    await rm(bundledFeeds, { recursive: true, force: true });
    await cp(repoFeeds, bundledFeeds, { recursive: true });
    await cp(holidaysNotice, bundledHolidaysNotice, { force: true });
  },
});
