import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", "nsw-rfs": "src/__tests__/helpers/nsw-rfs.ts" },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  outDir: "dist",
  external: [
    "@openconditions/ingest-framework",
    "@openconditions/model",
    "@openconditions/model-hazards",
    "fast-xml-parser",
  ],
});
