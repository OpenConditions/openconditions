import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    descriptor: "src/descriptor.ts",
    readers: "src/__tests__/helpers/readers.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  outDir: "dist",
  external: [
    "@openconditions/ingest-framework",
    "@openconditions/model",
    "@openconditions/model-roads",
    "zod",
  ],
});
