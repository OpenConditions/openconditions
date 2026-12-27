import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", zip: "src/__tests__/helpers/zip.ts" },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  outDir: "dist",
  external: ["@openconditions/core", "proj4", "undici", "zod", "jsonc-parser"],
});
