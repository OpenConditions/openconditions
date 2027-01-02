import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    descriptor: "src/descriptor.ts",
    resolvers: "src/resolvers.ts",
    readers: "src/__tests__/helpers/readers.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
  outDir: "dist",
  external: [
    "@openconditions/core",
    "@openconditions/datex2",
    "@openconditions/ingest-framework",
    "@openconditions/road-network",
    "zod",
  ],
});
