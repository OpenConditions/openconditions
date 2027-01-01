import { randomBytes } from "node:crypto";
import { SecretsKey } from "@openconditions/core/server";
import { expect, it } from "vitest";
import { sealSetup, UnusableExport } from "../setup/file.js";

const key = SecretsKey.parse("af".repeat(32));
const header = {
  instance: "test.example.org",
  exportedAt: "2027-01-01T00:00:00.000Z",
  revision: 1,
  schema: 1,
};

it("rejects compressible contents above the reader's decompression limit", async () => {
  // The two JSON quotation marks make this one byte too long.
  await expect(sealSetup(key, header, "x".repeat(128 * 1024 * 1024 - 1))).rejects.toThrow(
    UnusableExport,
  );
});

it("rejects a sealed file above the reader's file limit even when its contents fit", async () => {
  const opaque = randomBytes(25 * 1024 * 1024).toString("base64");
  await expect(sealSetup(key, header, opaque)).rejects.toThrow(UnusableExport);
});
