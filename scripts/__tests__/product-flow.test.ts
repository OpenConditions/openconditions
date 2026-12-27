import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("requires explicit publish intent and a protected environment for publication", () => {
  const w = parse(
    readFileSync(new URL("../../.github/workflows/product-release.yml", import.meta.url), "utf8"),
  );
  expect(w.on.workflow_dispatch.inputs.operation.options).toEqual(["prepare", "review", "publish"]);
  expect(w.jobs.publication.environment).toBe("product-release");
  expect(w.jobs.publication.permissions).toEqual({
    contents: "write",
    packages: "write",
    actions: "read",
  });
  expect(w.jobs.publication.if).toContain("inputs.operation == 'publish'");
});
