import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("retires tag publisher and confines manual qualification to trusted main read-only tooling", () => {
  const root = new URL("../../", import.meta.url);
  expect(existsSync(new URL(".github/workflows/release.yml", root))).toBe(false);
  const raw = readFileSync(new URL(".github/workflows/product-release.yml", root), "utf8"),
    w = parse(raw);
  expect(Object.keys(w.on)).toEqual(["workflow_dispatch"]);
  expect(Object.keys(w.on.workflow_dispatch.inputs)).toEqual(["operation", "version", "notes"]);
  expect(w.permissions).toEqual({ contents: "read" });
  expect(w.concurrency).toEqual({ group: "product-release", "cancel-in-progress": false });
  expect(Object.keys(w.jobs)).toEqual(["qualify", "publication", "preparation-pr"]);
  expect(w.jobs.qualify.permissions).toEqual({ contents: "read", actions: "read" });
  expect(w.jobs.qualify.if).toContain("github.workflow_sha == github.sha");
  expect(w.jobs.qualify.if).toContain("github.repository_id == '1276024943'");
  function checkReadOnly(value: unknown) {
    if (typeof value === "string") {
      expect(value).not.toMatch(
        /packages:|contents: write|pull-requests:|id-token:|push:|gh release|workflow_run|secrets\.(?!GITHUB_TOKEN)/,
      );
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        expect(["packages", "pull-requests", "id-token", "push", "workflow_run"]).not.toContain(
          key,
        );
        if (key === "contents") expect(child).not.toBe("write");
        checkReadOnly(child);
      }
    }
  }
  checkReadOnly(w.jobs.qualify);
  const checkout = w.jobs.qualify.steps[0];
  expect(checkout.with).toMatchObject({
    ref: `\${{ github.sha }}`,
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  for (const step of w.jobs.qualify.steps) if (step.run) expect(step.run).not.toContain("${{");
});
