import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("keeps prepare/review validation read-only and inputs data-only and owned public tool acquisition", () => {
  const w = parse(
    readFileSync(new URL("../../.github/workflows/product-release.yml", import.meta.url), "utf8"),
  );
  expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual(["operation", "version", "notes"]);
  expect(w.on.workflow_dispatch.inputs.operation.options).toEqual(["prepare", "review", "publish"]);
  expect(w.jobs.qualify.permissions).toEqual({ contents: "read", actions: "read" });
  for (const step of w.jobs.qualify.steps) if (step.run) expect(step.run).not.toContain("${{");
  expect(Object.keys(w.jobs)).toEqual(["qualify", "publication", "preparation-pr"]);
  expect(w.jobs.publication.environment).toBe("product-release");
  expect(w.jobs.publication.permissions).toEqual({
    contents: "write",
    packages: "write",
    actions: "read",
  });
  expect(w.jobs.publication.if).toContain("inputs.operation == 'publish'");
});
