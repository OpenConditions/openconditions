import { createHash } from "node:crypto";
import { jsonOf } from "@openconditions/ingest-framework/importer";
import { z } from "zod";

const MAX_PUN_MANIFEST = 16 * 1024 * 1024;
const MAX_PUN_SHARD = 8 * 1024 * 1024;
const MAX_TOTAL = 96 * 1024 * 1024;
const manifestSchema = z.object({
  sources: z.object({
    pun: z.object({
      status: z.literal("ok"),
      last_run: z.iso.datetime({ offset: true }),
      files: z
        .array(
          z.object({
            key: z.string().regex(/^pun\/[0-9]{6}\.json$/),
            size: z.number().int().positive().max(MAX_PUN_SHARD),
            md5: z.string().regex(/^[a-f0-9]{32}$/),
          }),
        )
        .min(1)
        .max(10000),
    }),
  }),
});

/** Only the PUN generation matters; other products may change during the pass. */
export function punManifest(body: Buffer) {
  if (body.length > MAX_PUN_MANIFEST) throw Error("PUN manifest exceeds byte budget");
  const pun = manifestSchema.parse(jsonOf(body, "the PUN manifest")).sources.pun;
  pun.files.sort((a, b) => a.key.localeCompare(b.key));
  if (new Set(pun.files.map((f) => f.key)).size !== pun.files.length)
    throw Error("PUN duplicate manifest paths");
  if (pun.files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL)
    throw Error("PUN generation exceeds byte budget");
  return pun;
}
export function checkPunShard(body: Buffer, file: ReturnType<typeof punManifest>["files"][number]) {
  if (body.length !== file.size || createHash("md5").update(body).digest("hex") !== file.md5)
    throw Error(`PUN size/digest mismatch: ${file.key}`);
}
