import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { pythonTest } from "./product-python.js";

pythonTest(
  "creates only exact preparation Git/PR payloads, reuses identical retries and stops conflicts/drift",
  "test_preparation_pr.py",
);
it("grants write permissions only to successful trusted-main preparation PR creation", () => {
  const w = parse(
    readFileSync(new URL("../../.github/workflows/product-release.yml", import.meta.url), "utf8"),
  );
  expect(w.jobs["preparation-pr"].permissions).toEqual({
    contents: "write",
    "pull-requests": "write",
    actions: "read",
  });
  expect(w.jobs["preparation-pr"].if).toContain("inputs.operation == 'prepare'");
  expect(w.jobs["preparation-pr"].if).toContain("needs.qualify.result == 'success'");
  expect(w.jobs["preparation-pr"].if).toContain("github.workflow_sha == github.sha");
  expect(JSON.stringify(w)).not.toContain("id-token");
});
