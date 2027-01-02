import type { CredentialEnv } from "@openconditions/core/server";
import {
  type CatalogFeed,
  type CredentialValues,
  credentialField,
  REFRESH_UNKNOWN,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { configuredSetting, deploymentSet } from "./deployment.js";
import { feedLogin, feedSecrets, type ReadCredential, serves } from "./requirements.js";
import { type CredentialKeeper, openField, readSets, type StoredSet, setDigest } from "./sets.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Where a feed's credentials come from: for each provider account the
 * deployment or what was entered here, and never one in place of the other. An
 * account that has both serves neither until one of them is gone.
 */

export interface CredentialContext extends CredentialKeeper {
  /** The deployment's environment. */
  env: CredentialEnv;
}

/** Why a feed cannot be asked for now: nothing is sent for it until that is put right. */
export interface CredentialGap {
  reason:
    | "missing"
    /** What the deployment provisions contradicts itself or cannot be read. */
    | "deployment"
    /** The deployment and the values entered here both claim the account. */
    | "conflict"
    | "revoked"
    /** Stored, and not by this key for this place. */
    | "unreadable"
    /** Entered for a less exposed purpose than the release now has for it. */
    | "repurposed"
    /** The account is to be logged in. */
    | "login";
  /** The credentials concerned, by name. */
  names: string[];
  message: string;
}

/** An outstanding refresh after this long needs attention. Its token remains reserved. */
export const OVERDUE_REFRESH_SEC = 60;

/** An account's login as far as anyone but its feeds may know of it. */
interface GrantStanding {
  refreshIssuedAt: Date;
  accessExpiresAt: Date | null;
  overdue: boolean;
  rejectedAt: Date | null;
  lastError: string | null;
}

/** What is held for the accounts of the catalogue, without a value. */
export interface HeldCredentials {
  sets: ReadonlyMap<string, StoredSet>;
  grants: ReadonlyMap<string, GrantStanding>;
}

/** What an instance holds before anything was entered. */
const NOTHING_HELD: HeldCredentials = { sets: new Map(), grants: new Map() };

export async function readHeld(sql: Sql, accounts?: readonly string[]): Promise<HeldCredentials> {
  const sets = await readSets(sql, accounts);
  const grants = await sql<
    {
      grant_key: string;
      refresh_issued_at: Date;
      access_expires_at: Date | null;
      overdue: boolean;
      rejected_at: Date | null;
      last_error: string | null;
    }[]
  >`
    SELECT grant_key, refresh_issued_at, access_expires_at, rejected_at, last_error,
           COALESCE(refresh_started_at < now() - ${OVERDUE_REFRESH_SEC} * interval '1 second', false) AS overdue
      FROM conditions.oauth_grant
     WHERE ${accounts === undefined} OR grant_key = ANY(${[...(accounts ?? [])]}::text[])`;
  return {
    sets,
    grants: new Map(
      grants.map((row) => [
        row.grant_key,
        {
          refreshIssuedAt: row.refresh_issued_at,
          accessExpiresAt: row.access_expires_at,
          overdue: row.overdue,
          rejectedAt: row.rejected_at,
          lastError: row.overdue ? "refresh still outstanding" : row.last_error,
        },
      ]),
    ),
  };
}

const gap = (reason: CredentialGap["reason"], names: string[], message: string): CredentialGap => ({
  reason,
  names,
  message,
});

/** The values of one account for the credentials a feed reads of it, or why there are none. */
function accountValues(
  context: CredentialContext,
  account: string,
  asked: readonly ReadCredential[],
  set: StoredSet | undefined,
): { values: Record<string, string> } | { gap: CredentialGap } {
  const names = asked.map(({ name }) => name);
  const provisioned = deploymentSet(context.env, account);
  const given = Object.keys(provisioned.values).map((field) => `${account}.${field}`);
  const entered = set !== undefined && set.fields.size > 0;
  if (provisioned.problems.length > 0) {
    return { gap: gap("deployment", names, provisioned.problems.join("; ")) };
  }
  if (entered && given.length > 0) {
    const message = `${account} has credentials entered here and others in the deployment's environment (${given.join(", ")}): remove one of them`;
    return { gap: gap("conflict", given, message) };
  }
  const values: Record<string, string> = {};
  for (const { field, name, purpose } of asked) {
    const given = provisioned.values[field];
    if (given !== undefined) values[name] = given;
    const stored = set?.fields.get(field);
    if (stored === undefined) continue;
    if (!serves(stored.purpose, purpose)) {
      const message = `${name} was entered for another use than the release now has for it: enter the credentials of ${account} again if you agree to that use`;
      return { gap: gap("repurposed", [name], message) };
    }
    try {
      values[name] = openField(context, account, field, stored);
    } catch {
      const message = `${name} was not sealed here by this instance's secrets key: enter the credentials of ${account} again`;
      return { gap: gap("unreadable", [name], message) };
    }
  }
  // The deployment's own count as new once they are known to be others than the revoked ones.
  const renewed =
    given.length > 0 &&
    set?.revokedDigest != null &&
    set.revokedDigest !== setDigest(context, account, provisioned.values);
  if (set?.revokedAt && !renewed) {
    const message = `the credentials of ${account} were revoked at ${set.revokedAt.toISOString()}: enter new ones`;
    return { gap: gap("revoked", names, message) };
  }
  const missing = asked
    .filter(
      ({ name, optional, default: fallback }) =>
        !optional && fallback === undefined && !values[name],
    )
    .map(({ name }) => name);
  if (missing.length > 0) {
    return { gap: gap("missing", missing, `missing credentials: ${missing.join(", ")}`) };
  }
  return { values };
}

/** A login that can no longer be refreshed, as far as its own dates tell. */
const outlived = ({ refreshIssuedAt }: GrantStanding, ttlSec: number | undefined, now: Date) =>
  ttlSec !== undefined && refreshIssuedAt.getTime() + ttlSec * 1000 <= now.getTime();

/** Resolve the client before there is a login, or all the fields of a poll in one pass. */
export function fieldsFor(
  context: CredentialContext,
  feed: CatalogFeed,
  held: HeldCredentials,
  use: "login" | "poll",
): { values: CredentialValues } | { gap: CredentialGap } {
  const values: Record<string, string> = {};
  const client = feed.auth?.kind === "oauth2-authorization-code" ? feed.auth.clientId : undefined;
  // A public client in a group of settings can have a fixed deployment override.
  if (client && feed.settingRefs?.includes(client)) {
    const { account, field } = credentialField(feed.parentSourceId ?? feed.id, client);
    const name = `${account}.${field}`;
    const { value, problem } = configuredSetting(context.env, name);
    if (problem) return { gap: gap("deployment", [name], problem) };
    if (value !== undefined) values[name] = value;
  }
  const secrets = feedSecrets(feed).filter(({ ref }) => use === "poll" || ref === client);
  for (const account of new Set(secrets.map((secret) => secret.account))) {
    const asked = secrets.filter((secret) => secret.account === account);
    const found = accountValues(context, account, asked, held.sets.get(account));
    if ("gap" in found) return found;
    Object.assign(values, found.values);
  }
  return { values: Object.freeze(values) };
}

/** Why a feed's login does not serve; it can lapse or be refused without anybody deciding anything. */
export function loginGap(
  feed: CatalogFeed,
  held: HeldCredentials,
  now: Date = new Date(),
): CredentialGap | undefined {
  const login = feedLogin(feed);
  if (login === undefined) return undefined;
  const set = held.sets.get(login);
  if (set?.revokedAt) {
    const message = `the login of ${login} was revoked at ${set.revokedAt.toISOString()}: log in again`;
    return gap("revoked", [login], message);
  }
  const grant = held.grants.get(login);
  const ttlSec =
    feed.auth?.kind === "oauth2-authorization-code" ? feed.auth.refreshTokenTtlSec : undefined;
  let why: string | undefined;
  if (grant === undefined) why = "has no login";
  else if (grant.overdue) why = "has an outstanding refresh";
  else if (grant.lastError === REFRESH_UNKNOWN) why = "has an unknown refresh outcome";
  else if (grant.rejectedAt !== null)
    why = `is refused by its provider (${grant.lastError ?? "rejected"})`;
  else if (outlived(grant, ttlSec, now)) {
    why = `has a login that lapsed: it was renewed last at ${grant.refreshIssuedAt.toISOString()}`;
  }
  return why === undefined
    ? undefined
    : gap("login", [login], `the account ${login} ${why}: log in again`);
}

/** What a feed's work would go by now, each account's from one place, or why it has nothing to go by. */
export function valuesFor(
  context: CredentialContext,
  feed: CatalogFeed,
  held: HeldCredentials,
  now: Date = new Date(),
): { values: CredentialValues } | { gap: CredentialGap } {
  const resolved = fieldsFor(context, feed, held, "poll");
  if ("gap" in resolved) return resolved;
  const lapsed = loginGap(feed, held, now);
  return lapsed === undefined ? resolved : { gap: lapsed };
}

/** Why a feed cannot be asked for now; undefined when nothing keeps it. */
export function gapOf(
  context: CredentialContext,
  feed: CatalogFeed,
  held: HeldCredentials,
  now?: Date,
): CredentialGap | undefined {
  const found = valuesFor(context, feed, held, now);
  return "gap" in found ? found.gap : undefined;
}

/** Admitted work that has no credentials to go by: it ends before its first request. */
export class CredentialsUnavailable extends Error {
  constructor(readonly gap: CredentialGap) {
    super(gap.message);
  }
}

/** Hands admitted work the credentials it goes by from its first request to its last. */
export interface CredentialSource {
  /**
   * Read anew for each piece of work, once it is admitted: a revocation that
   * commits before is seen here, and one that commits later ends the work at its
   * next request. Throws {@link CredentialsUnavailable}.
   */
  of(feed: CatalogFeed): Promise<CredentialValues>;
}

export const credentialSource = (sql: Sql, context: CredentialContext): CredentialSource => ({
  async of(feed) {
    const login = feedLogin(feed);
    const accounts = new Set(feedSecrets(feed).map(({ account }) => account));
    if (login !== undefined) accounts.add(login);
    // A feed that needs nothing asks the database nothing.
    const held = accounts.size === 0 ? NOTHING_HELD : await readHeld(sql, [...accounts]);
    const found = valuesFor(context, feed, held);
    if ("gap" in found) throw new CredentialsUnavailable(found.gap);
    return found.values;
  },
});
