import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The same budgets as the repository's unit project; the default 5 s is too
    // tight for the provider tests that build thousands of records on a shared runner.
    testTimeout: 15_000,
    hookTimeout: 30_000,
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["*/__tests__/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "jsdom",
          environment: "jsdom",
          include: ["*/__tests__/**/*.test.tsx"],
        },
      },
    ],
  },
});
