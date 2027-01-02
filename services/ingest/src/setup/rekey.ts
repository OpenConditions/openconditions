import {
  sealSecretsKeyCheck,
  verifyInstanceId,
  verifySecretsKeyCheck,
} from "@openconditions/core/server";
import { advanceInstanceRevision, lockInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import type { InstanceContext } from "../instance/basis.js";
import { InvalidChange } from "../instance/configuration.js";
import { type Actor, type Decision, recordDecision } from "../instance/decisions.js";
import { resealing, stillUnreadable } from "../instance/reseal.js";

export interface RekeyRequest extends Actor {
  /** Says that whatever the earlier key sealed is given up. Nothing brings it back. */
  discardSealed: boolean;
}

/** What has to be given again after the secrets key was replaced. */
export interface Rekeyed {
  /** Accounts whose entered credentials are gone. */
  accounts: string[];
  /** Accounts to log in to again. */
  logins: string[];
  /** Whether peers knew this instance by a key that is gone. */
  identity: boolean;
  /** How many keys of contributors' tokens are gone. */
  issuerKeys: number;
  /** Why the installed release cannot be read under the new key either. */
  unreadable?: string;
}

/** Whether the check value opens with this key; also where somebody deleted it. */
const fits = (sql: postgres.Sql, { secretsKey }: InstanceContext) =>
  verifySecretsKeyCheck(sql, secretsKey).then(
    (found) => found === "match",
    () => false,
  );

/**
 * Gives an instance whose secrets key is lost, or known to others, the key its
 * deployment has now. What the earlier one sealed is dropped: entered
 * credentials, logins, contributors' issuer keys and the federation identity.
 * Everything that needs no key stays, approvals and what was taken away first
 * of all: a revoked account stays revoked although its values can no longer be
 * recognised, until its operator says that the deployment provides others.
 * Only for an instance nothing runs of.
 */
export async function replaceKey(
  ctx: InstanceContext,
  { discardSealed, ...who }: RekeyRequest,
): Promise<Decision> {
  if (!discardSealed) {
    throw new InvalidChange(
      "every credential, login and private key that the earlier secrets key sealed is given up by this: say so with --discard-sealed",
    );
  }
  if ((await verifyInstanceId(ctx.sql, ctx.instanceId)) !== "match") {
    throw new InvalidChange("the database belongs to no instance yet: start the primary once");
  }
  if (await fits(ctx.sql, ctx)) {
    throw new InvalidChange(
      "the instance has this secrets key already: give this command the new one",
    );
  }
  const reseal = await resealing(ctx);
  const decision = await knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockInstanceRevision(tx);
    await assertStopped(tx);
    const accounts = await tx<{ account: string }[]>`
      SELECT DISTINCT account FROM conditions.provider_credential_value ORDER BY 1`;
    await tx`DELETE FROM conditions.provider_credential_value`;
    // A digest under the earlier key recognises nothing: the revocation itself has to stand.
    await tx`
      UPDATE conditions.provider_credential SET version = version + 1, revoked_digest = NULL,
             updated_at = now()`;
    const logins = await tx<{ account: string }[]>`
      DELETE FROM conditions.oauth_grant RETURNING grant_key AS account`;
    const issuers = await tx`DELETE FROM conditions.issuer_key`;
    const identity = await tx`DELETE FROM conditions.federation_instance_key`;
    await tx`DELETE FROM conditions.secrets_key_check`;
    await sealSecretsKeyCheck(tx as unknown as postgres.Sql, ctx.secretsKey);
    await reseal(tx);
    const names = (rows: readonly { account: string }[]) => rows.map((row) => row.account).sort();
    const result: Rekeyed = {
      accounts: names(accounts),
      logins: names(logins),
      identity: identity.count > 0,
      issuerKeys: issuers.count,
    };
    return recordDecision(tx, {
      ...who,
      action: "rekey",
      baseRevision: revision,
      revision: await advanceInstanceRevision(tx),
      outcome: "committed",
      review: {},
      result,
    });
  });
  const unreadable = await stillUnreadable(ctx);
  return unreadable === undefined
    ? decision
    : { ...decision, result: { ...(decision.result as Rekeyed), unreadable } };
}

/** Throws while a process of the instance may still work with the earlier key, and seal with it. */
async function assertStopped(tx: postgres.TransactionSql): Promise<void> {
  const [busy] = await tx<{ who: string }[]>`
    SELECT 'the ' || role || ' process' AS who FROM conditions.ingest_role_lease
     WHERE released_at IS NULL AND expires_at > clock_timestamp()
    UNION ALL
    SELECT 'a service logged in as ' || usename FROM pg_stat_activity
     WHERE datname = current_database()
       AND usename IN ('openconditions_contributions', 'openconditions_federation')
    LIMIT 1`;
  if (busy) {
    throw new InvalidChange(`stop every service of the instance first: ${busy.who} still runs`);
  }
}
