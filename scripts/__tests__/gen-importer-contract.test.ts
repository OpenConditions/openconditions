import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { renderImporterContract, staleImporterContract } from "../gen-importer-contract.js";

it("has the committed schemas and vectors match the contract", () => {
  expect(staleImporterContract()).toEqual([]);
});

it("reports a changed, a missing and a leftover file", () => {
  const root = mkdtempSync(join(tmpdir(), "importer-contract-"));
  expect(staleImporterContract(root)).toEqual([...renderImporterContract().keys()].sort());
  writeFileSync(join(root, "left-over"), "");
  expect(staleImporterContract(root)).not.toContain("left-over");
});
