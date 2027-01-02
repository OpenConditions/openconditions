import type { SecretsKey } from "@openconditions/core/server";
import { StaleRevisionError } from "@openconditions/storage";
import type postgres from "postgres";
import { storedTrust, storeRelease, vouchAgain } from "../releases/store.js";
import { signedDecision } from "../releases/trust.js";
import { type InstanceContext, readBasis } from "./basis.js";

type Resealing = Pick<InstanceContext, "sql" | "env" | "image"> & { secretsKey: SecretsKey };

/**
 * Prepares to vouch once more for the stored releases that no voucher of this
 * key stands for: the image's own by the image, and a publisher's by what it signed, as
 * far as that is current. The signatures are checked before the transaction
 * that uses them, which ends where the metadata moved on meanwhile.
 */
export async function resealing(ctx: Resealing) {
  const trust = await storedTrust(ctx.sql);
  const signed = await signedDecision(ctx.env, trust);
  return async (tx: postgres.TransactionSql): Promise<string[]> => {
    const now = await storedTrust(tx);
    const same =
      now.length === trust.length &&
      now.every(({ name, data }) => trust.find((known) => known.name === name)?.data.equals(data));
    if (!same)
      throw new StaleRevisionError("the publisher's metadata changed meanwhile: try again");
    const resealed: string[] = [];
    const { image, secretsKey } = ctx;
    if (image !== undefined) {
      const [installed] = await tx`
        SELECT 1 FROM conditions.instance_state WHERE release = ${image.digest}`;
      if (installed !== undefined) {
        await storeRelease(tx, secretsKey, image, { origin: "image" }, false);
        resealed.push(image.digest);
      }
    }
    return signed ? [...resealed, ...(await vouchAgain(tx, secretsKey, signed))] : resealed;
  };
}

/** Why the installed release still cannot be read, with the way out; undefined where it can. */
export async function stillUnreadable(ctx: InstanceContext): Promise<string | undefined> {
  const { unreadable } = await readBasis(ctx);
  return unreadable === undefined
    ? undefined
    : `${unreadable}: run instance check or import its publisher's current bundle`;
}
