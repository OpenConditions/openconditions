import { createCipheriv, createDecipheriv } from "node:crypto";
import { placeInCursor } from "@openconditions/core";
import type { SecretsKey } from "@openconditions/core/server";

const SEALED = "sealed:";
const CIPHER = "aes-256-ctr";
const IV_BYTES = 16;

/**
 * Cursors as a reader may have them. A page can end at a record it leaves out: one
 * of a withheld source, or under a licence that is not public. That place is given
 * out encrypted and tells nobody of the record. Its IV is a fingerprint of the
 * place, so the same page always has the same cursor (and the same `ETag`), and
 * one that was changed or comes from elsewhere does not open.
 */
export function sealedCursors(secretsKey: SecretsKey) {
  const key = Buffer.from(secretsKey.fingerprint("key", "sealed cursor"), "hex");
  const ivOf = (cursor: string) =>
    Buffer.from(secretsKey.fingerprint(cursor, "place in a cursor"), "hex").subarray(0, IV_BYTES);
  return {
    /** The cursor of the page after one that `served` these records. */
    after(served: readonly Record<string, unknown>[], next: string | null): string | null {
      const id = next === null ? "" : placeInCursor(next);
      if (next === null || id === "" || served.some((record) => record["id"] === id)) return next;
      const iv = ivOf(next);
      const cipher = createCipheriv(CIPHER, key, iv);
      const sealed = Buffer.concat([iv, cipher.update(next, "utf8"), cipher.final()]);
      return `${SEALED}${sealed.toString("base64url")}`;
    },
    /** What a cursor says; one that does not open stays as it is, for the query to refuse. */
    open(cursor: string): string {
      if (!cursor.startsWith(SEALED)) return cursor;
      const sealed = Buffer.from(cursor.slice(SEALED.length), "base64url");
      const iv = sealed.subarray(0, IV_BYTES);
      if (sealed.length <= IV_BYTES) return cursor;
      const decipher = createDecipheriv(CIPHER, key, iv);
      const text =
        decipher.update(sealed.subarray(IV_BYTES), undefined, "utf8") + decipher.final("utf8");
      return ivOf(text).equals(iv) ? text : cursor;
    },
  };
}
