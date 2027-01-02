import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretsKey } from "@openconditions/core/server";
import type postgres from "postgres";
import { expect, it } from "vitest";
import { resolveRelease } from "../instance/basis.js";
import { ExecutionCache } from "../releases/store.js";
import { memoryRelease, servedBy } from "./helpers/releases.js";

const reader = (text: string) => ({
  family: "charging/irve",
  code: Buffer.from(text),
  slots: servedBy("charging/irve"),
});

it.each(["same", "shared", "different", "absent"] as const)(
  "a cold installed reader comes from storage when the image is %s, and a warm one needs no second copy",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "oc-stored-reader-"));
    try {
      const code = reader("installed");
      const selected = memoryRelease(2, { readers: [code] });
      // Neither a missing file nor a valid default reader may decide what runs.
      const image =
        kind === "absent"
          ? undefined
          : kind === "same"
            ? selected
            : memoryRelease(1, { readers: [kind === "shared" ? code : reader("other")] });
      const artifact = selected.manifest.artifacts[0]!;
      const secretsKey = SecretsKey.parse("42".repeat(32));
      const { digest } = selected;
      const seal = secretsKey.seal(
        JSON.stringify({ origin: "publisher", publisher: "test", sequence: 2 }),
        { table: "importer_release", column: "attestation", row: digest },
      );
      let reads = 0;
      let content: Buffer | undefined = code.code;
      const sql = (async (query: TemplateStringsArray, wanted: string) => {
        if (query.join("").includes("FROM conditions.importer_release"))
          return [{ ...seal, digest }];
        if (wanted === digest) return [{ data: selected.bytes }];
        expect(wanted).toBe(artifact.digest);
        reads++;
        return content ? [{ data: content }] : [];
      }) as unknown as postgres.Sql;
      const ctx = { sql, secretsKey, image, cache: new ExecutionCache(directory) };
      const get = async () => (await resolveRelease(ctx, digest, "stored")).locate(artifact);
      expect(reads).toBe(0);
      const file = await get();
      expect(await readFile(file.path)).toEqual(code.code);
      expect(await get()).toEqual(file);
      expect(reads).toBe(1);
      await rm(file.path);
      content = undefined;
      await expect(get()).rejects.toThrow("not stored");
      content = Buffer.from("corrupt");
      await expect(get()).rejects.toThrow("was altered");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
