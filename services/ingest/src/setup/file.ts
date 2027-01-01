import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  type CredentialEnv,
  type SealedSecret,
  SecretsKey,
  strictCredential,
} from "@openconditions/core/server";
import { z } from "zod";
import { sha256 } from "../releases/release.js";

/**
 * The file of a setup export: a header anyone may read, and the contents sealed
 * under a recovery key that is kept apart from the host and from the instance's
 * own secrets key. The header is authenticated with them, so neither half can be
 * changed, cut short or put together with another.
 */

const FORMAT = "openconditions-setup/1";

/** The variable that names the key, mostly as a file, while one of the setup commands runs. */
export const RECOVERY_KEY = "OPENCONDITIONS_RECOVERY_KEY";

/** An export is as large as the setup: far below this, whatever the instance holds. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_CONTENT_BYTES = 128 * 1024 * 1024;

/** The export cannot be used: it is damaged, was changed, or is another key's. */
export class UnusableExport extends Error {}

const base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);
const headerFields = {
  format: z.literal(FORMAT),
  instance: z.string().max(253),
  exportedAt: z.iso.datetime(),
  /** The instance's revision the contents were read at. */
  revision: z.int().nonnegative(),
  /** The database schema they were read from, by the `when` of its last migration: what is in them. */
  schema: z.int().positive(),
  /** Tells recovery keys apart, and nothing of the key. */
  key: z.string().regex(/^[0-9a-f]{16}$/),
};
const fileSchema = z.strictObject({
  ...headerFields,
  iv: base64,
  tag: base64,
  contents: base64,
});

export type SetupHeader = Pick<
  z.infer<typeof fileSchema>,
  "format" | "instance" | "exportedAt" | "revision" | "schema" | "key"
>;

/** The recovery key from the environment or the file it names; undefined without one. */
export function recoveryKeyFromEnv(env: CredentialEnv): SecretsKey | undefined {
  const text = strictCredential(env, RECOVERY_KEY);
  return text === undefined ? undefined : recoveryKeyOf(text);
}

export function recoveryKeyOf(text: string): SecretsKey {
  try {
    return SecretsKey.parse(text);
  } catch {
    throw new UnusableExport(
      "the recovery key is 64 hexadecimal characters: make one with `openssl rand -hex 32`",
    );
  }
}

const keyId = (key: SecretsKey) => key.fingerprint("recovery key", "setup export").slice(0, 16);

/** Whether two keys are one: the recovery key must not be what it is meant to outlive. */
export const sameKey = (a: SecretsKey, b: SecretsKey): boolean => keyId(a) === keyId(b);

const placeOf = ({ format, instance, exportedAt, revision, schema, key }: SetupHeader) => ({
  table: "setup_export",
  column: "contents",
  row: JSON.stringify([format, instance, exportedAt, revision, schema, key]),
});

/** Seals the contents into a file. */
export async function sealSetup(
  key: SecretsKey,
  given: Omit<SetupHeader, "format" | "key">,
  contents: unknown,
): Promise<Buffer> {
  const header: SetupHeader = { format: FORMAT, ...given, key: keyId(key) };
  const plain = Buffer.from(JSON.stringify(contents));
  if (plain.length > MAX_CONTENT_BYTES)
    throw new UnusableExport("the setup contents are too large");
  const packed = await promisify(gzip)(plain, { level: 9 });
  const sealed = key.derive("setup export").seal(packed, placeOf(header));
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  const file = {
    ...header,
    iv: text(sealed.iv),
    tag: text(sealed.tag),
    contents: text(sealed.ciphertext),
  };
  const bytes = Buffer.from(`${JSON.stringify(file, null, 1)}\n`);
  if (bytes.length > MAX_FILE_BYTES) throw new UnusableExport("the setup file is too large");
  return bytes;
}

/** What a file says of itself, before anything of it is believed. */
function readHeader(file: Uint8Array): { header: SetupHeader; sealed: SealedSecret } {
  if (file.byteLength > MAX_FILE_BYTES)
    throw new UnusableExport("it is too large for a setup export");
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(file).toString("utf8"));
  } catch {
    throw new UnusableExport("it is no setup export, or was cut short");
  }
  const read = fileSchema.safeParse(value);
  if (!read.success) {
    throw new UnusableExport("it is no setup export this version of the service reads");
  }
  const { iv, tag, contents, ...header } = read.data;
  const bytes = (text: string) => Buffer.from(text, "base64");
  return { header, sealed: { iv: bytes(iv), tag: bytes(tag), ciphertext: bytes(contents) } };
}

/** Opens a file's contents; throws {@link UnusableExport} unless every byte is as it was written. */
export async function openSetup(
  key: SecretsKey,
  file: Uint8Array,
): Promise<{ header: SetupHeader; digest: string; contents: unknown }> {
  const { header, sealed } = readHeader(file);
  if (header.key !== keyId(key)) {
    throw new UnusableExport(
      `it was made with another recovery key (${header.key}) than the one given (${keyId(key)})`,
    );
  }
  let packed: Buffer;
  try {
    packed = key.derive("setup export").open(sealed, placeOf(header));
  } catch {
    throw new UnusableExport("it was changed or damaged since it was written");
  }
  const contents = await promisify(gunzip)(packed, { maxOutputLength: MAX_CONTENT_BYTES });
  return { header, digest: sha256(file), contents: JSON.parse(contents.toString("utf8")) };
}
