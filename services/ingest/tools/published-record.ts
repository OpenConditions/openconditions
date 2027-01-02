import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  sha256Schema,
  type Withdrawal,
  withdrawalsSchema,
} from "@openconditions/importer-contract";
import { z } from "zod";
import type { Bundle } from "../src/releases/bundle.js";

/**
 * What the owners recorded of the last publication, beside the trust roots and reviewed
 * like them. A signature tells who signed, never that nothing newer was signed since. The
 * branch a bundle is fetched from cannot tell either, and whoever writes there
 * cannot write here.
 */
const recordSchema = z.strictObject({
  /** The `targets.json` that stands; null before the first publication. */
  targets: z.strictObject({ version: z.int().positive(), digest: sha256Schema }).nullable(),
  /** Every digest that was ever withdrawn. */
  withdrawn: withdrawalsSchema.shape.withdrawn,
});

type PublishedRecord = z.infer<typeof recordSchema>;

const RECORD_FILE = "published.json";

/** The record in the directory of the roots; throws where there is none, since nothing could be held to it. */
export async function readRecord(roots: string): Promise<PublishedRecord> {
  const path = join(roots, RECORD_FILE);
  return recordSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

function withdrawnBy({ targets }: Pick<Bundle, "targets">): readonly Withdrawal[] {
  const file = targets.get("withdrawals.json");
  return file ? withdrawalsSchema.parse(JSON.parse(file.toString("utf8"))).withdrawn : [];
}

/** What a bundle that was published is recorded as. */
export function recordOf(bundle: Pick<Bundle, "metadata" | "targets">): PublishedRecord {
  const bytes = bundle.metadata.get("targets.json");
  if (bytes === undefined) throw new Error("the bundle has no targets");
  const { signed } = JSON.parse(bytes.toString("utf8")) as { signed: { version: number } };
  return recordSchema.parse({
    targets: {
      version: signed.version,
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
    withdrawn: withdrawnBy(bundle),
  });
}

/**
 * Throws where a bundle to sign on from is not what the record knows to stand: an
 * earlier one, another of the same version, or one that lacks a withdrawal. With
 * `exactly`, for a signature nobody looks at, a later one is refused too: it may itself
 * be superseded, which only its record would tell.
 */
export function assertStands(
  bundle: Pick<Bundle, "metadata" | "targets"> | undefined,
  record: PublishedRecord,
  options: { exactly?: boolean } = {},
): void {
  const { targets } = record;
  if (bundle === undefined) {
    if (targets === null) return;
    throw new Error(`version ${targets.version} was published: sign on from that`);
  }
  const found = recordOf(bundle);
  const version = found.targets?.version ?? 0;
  const recorded = targets?.version ?? 0;
  if (version < recorded) {
    throw new Error(`the bundle is of version ${version}, which version ${recorded} superseded`);
  }
  if (version === recorded && found.targets?.digest !== targets?.digest) {
    throw new Error(`the bundle has another version ${version} than the one that was published`);
  }
  const known = new Set(found.withdrawn.map(({ digest }) => digest));
  const lost = record.withdrawn.find(({ digest }) => !known.has(digest));
  if (lost !== undefined) {
    throw new Error(`the bundle does not say that ${lost.digest} was withdrawn`);
  }
  if (options.exactly && version > recorded) {
    throw new Error(
      `version ${version} is not recorded in ${RECORD_FILE} yet, so nobody can tell whether it still stands`,
    );
  }
}
