import { type CredentialPurpose, verifyInstanceId } from "@openconditions/core/server";
import {
  authorizationUrl,
  type CatalogFeed,
  type CredentialField,
  feedGrantRequest,
  type GrantRequest,
  OAuthGrants,
  oauthState,
  pastedAuthorization,
  pkcePair,
  type StoredGrant,
} from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  endManualWork,
  lockInstanceRevision,
  readInstanceRevision,
  StaleRevisionError,
} from "@openconditions/storage";
import type postgres from "postgres";
import { z } from "zod";
import { knownCommit } from "../authority/known-commit.js";
import { deploymentSet, variableOf } from "../credentials/deployment.js";
import { feedLogin, type RequiredAccount, requiredAccounts } from "../credentials/requirements.js";
import {
  openField,
  readSets,
  revokeSet,
  type StoredSet,
  setDigest,
  writeSet,
} from "../credentials/sets.js";
import {
  type CredentialContext,
  type CredentialGap,
  fieldsFor,
  valuesFor,
} from "../credentials/source.js";
import { writeGrant } from "../oauth-grants.js";
import { commandWork } from "../ops/command-work.js";
import { type Basis, type InstanceContext, readBasis } from "./basis.js";
import { InvalidChange } from "./configuration.js";
import { releaseFeeds } from "./credential-hosts.js";
import { type Actor, type Decision, recordDecision } from "./decisions.js";

/**
 * What an operator does about the provider accounts of the feeds: entering
 * their credentials, logging them in and revoking them. Each is a decision of
 * the instance, in force on every process from its next piece of work on. No
 * answer, record or error holds a value.
 */

const MAX_VALUE = 64 * 1024;

export const accountSchema = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/**
 * An account as whoever decides about it saw it. Whether new values are of the same
 * account says something only about the one that was seen, so another one by
 * now refuses the decision.
 */
const seenSchema = z.strictObject({
  version: z.int().nonnegative(),
  identity: z.int().nonnegative(),
});
type AccountSeen = z.infer<typeof seenSchema>;

/** What is held for an account that nothing was ever entered for. */
const NEVER_ENTERED: AccountSeen = { version: 0, identity: 0 };

const seenOf = (set: StoredSet | undefined): AccountSeen =>
  set === undefined ? NEVER_ENTERED : { version: set.version, identity: set.identity };

/**
 * Whose the new values are. `same`: the account that was entered before, with the
 * same access, so what was fetched and approved under it stands. `changed`:
 * another account or other access; the feeds that read by it are reviewed
 * again and start from nothing.
 */
const accessSchema = z.enum(["same", "changed"]);
type Access = z.infer<typeof accessSchema>;

export const credentialsChangeSchema = z.strictObject({
  account: accountSchema,
  /**
   * The whole set, by field. Left out, the deployment's own environment holds
   * the account's new values, and only says whose they are here.
   */
  values: z
    .record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.string().max(MAX_VALUE))
    .optional(),
  /** Required when replacing managed or deployment credentials. */
  access: accessSchema.optional(),
  /** The account as it was seen; left out, as it is now. */
  seen: seenSchema.optional(),
});
export type CredentialsChange = z.infer<typeof credentialsChangeSchema>;

const loginFields = { access: accessSchema.optional(), seen: seenSchema.optional() };
export const loginAnswerSchema = z.strictObject({
  /** The account the login was begun for. */
  account: accountSchema,
  /** What the start of the login handed out with its address. */
  login: z.string().max(8_192),
  /** What the provider showed: the authorization code, or the address it led to. */
  answer: z.string().min(1).max(8_192),
  ...loginFields,
});
export type LoginAnswer = z.infer<typeof loginAnswerSchema>;

export const grantImportSchema = z.strictObject({
  account: accountSchema,
  refreshToken: z.string().regex(/^[\x21-\x7e]{1,8192}$/),
  ...loginFields,
});
export type GrantImport = z.infer<typeof grantImportSchema>;

/** Where the values of an account come from now. */
type Authority = "entered" | "deployment" | "both" | "none";

export interface AccountStanding {
  account: string;
  fields: {
    field: string;
    name: string;
    title: string;
    description?: string;
    setup?: NonNullable<CredentialField["setup"]>;
    purpose: CredentialPurpose;
    optional: boolean;
    /** Whether a value of it is held, wherever. */
    held: boolean;
    /** The variable this image lets the deployment provision it by, where there is one. */
    variable?: string;
  }[];
  authority: Authority;
  /** Whether replacing credentials needs an explicit decision about access. */
  accessRequired: boolean;
  /** Advances with every replacement and revocation of what was entered here; 0 before the first. */
  version: number;
  /** Advances when another account takes this one's place; 0 while none was ever entered. */
  identity: number;
  updatedAt?: string;
  revokedAt?: string;
  /** Absent for an account its feeds do not log in to. */
  login?: {
    state: "none" | "valid" | "refused";
    refreshedAt?: string;
    accessExpiresAt?: string;
    error?: string;
  };
  /** The feeds of the catalogue that go by it. */
  feeds: string[];
  /** Those of them that are selected. */
  selected: string[];
  /** The feeds approved under it, whose work ends when it is revoked or becomes another account. */
  approved: string[];
  /** Those of them that are selected and have nothing to go by, and why. */
  waiting: { id: string; gap: CredentialGap }[];
}

/** Every provider account the installed release knows of, with what is held for it here. */
export function accountStandings(ctx: CredentialContext, basis: Basis): AccountStanding[] {
  const { installed, credentials, configuration, stored } = basis;
  if (installed === undefined) return [];
  const feeds = new Map(installed.catalog.feeds.map((feed) => [feed.id, feed]));
  const previous = new Set([...stored.approvals.values()].flatMap(({ accounts }) => accounts));
  return [...requiredAccounts(installed.catalog).values()].map((required): AccountStanding => {
    const { account, login } = required;
    const set = credentials.sets.get(account);
    const provisioned = deploymentSet(ctx.env, account).values;
    const grant = credentials.grants.get(account);
    const entered = (set?.fields.size ?? 0) > 0;
    const given = Object.keys(provisioned).length > 0;
    return {
      account,
      fields: required.fields.map((field) => {
        const variable = variableOf(field.name);
        return {
          ...field,
          held: set?.fields.has(field.field) === true || provisioned[field.field] !== undefined,
          ...(variable === undefined ? {} : { variable }),
        };
      }),
      authority: entered ? (given ? "both" : "entered") : given ? "deployment" : "none",
      accessRequired:
        set !== undefined ||
        grant !== undefined ||
        given ||
        (previous.has(account) &&
          required.fields.some(({ name }) => variableOf(name) !== undefined)),
      ...seenOf(set),
      ...(set === undefined
        ? {}
        : {
            updatedAt: set.updatedAt.toISOString(),
            ...(set.revokedAt ? { revokedAt: set.revokedAt.toISOString() } : {}),
          }),
      ...(login
        ? {
            login: {
              state:
                grant === undefined
                  ? "none"
                  : grant.rejectedAt || grant.overdue
                    ? "refused"
                    : "valid",
              ...(grant ? { refreshedAt: grant.refreshIssuedAt.toISOString() } : {}),
              ...(grant?.accessExpiresAt
                ? { accessExpiresAt: grant.accessExpiresAt.toISOString() }
                : {}),
              ...(grant?.lastError ? { error: grant.lastError } : {}),
            } as const,
          }
        : {}),
      feeds: required.feeds,
      selected: required.feeds.filter((id) => configuration.feeds.has(id)),
      approved: [...stored.approvals]
        .flatMap(([id, { review, accounts }]) =>
          review !== null && accounts.includes(account) ? [id] : [],
        )
        .sort(),
      waiting: required.feeds.flatMap((id) => {
        const feed = configuration.feeds.has(id) ? feeds.get(id) : undefined;
        const found = feed && valuesFor(ctx, feed, credentials);
        return found && "gap" in found ? [{ id, gap: found.gap }] : [];
      }),
    };
  });
}

function requirementOf(basis: Basis, account: string): RequiredAccount {
  const { installed, unreadable } = basis;
  if (installed === undefined) throw new InvalidChange(unreadable ?? "no release is installed yet");
  const required = requiredAccounts(installed.catalog).get(account);
  if (required === undefined) {
    throw new InvalidChange(`no feed of the installed release goes by an account ${account}`);
  }
  return required;
}

/** Who an account's new values belong to, which is asked wherever they take the place of others. */
function accessOf(
  basis: Basis,
  account: string,
  access: Access | undefined,
  deployed = false,
): Access {
  if (access !== undefined) return access;
  const known = basis.credentials.sets.has(account) || basis.credentials.grants.has(account);
  if (known || deployed) {
    throw new InvalidChange(
      `${account} ${known ? "was entered before" : "may already be in use"}: say whether the new ones are of the same account with the same access ("same") or not ("changed")`,
    );
  }
  return "same";
}

/**
 * Ends what rests on an account that is another one from now on: the approval
 * of every feed that reads by it, and with that its work under way and every
 * cell and validator kept under that approval. Needs no catalogue.
 */
async function endApprovals(tx: postgres.TransactionSql, account: string): Promise<string[]> {
  const ended = await tx<{ source_id: string }[]>`
    UPDATE conditions.source_approval SET epoch = epoch + 1, review = NULL, delegated = false,
      blocked = NULL, updated_at = now()
     WHERE review IS NOT NULL AND accounts @> ARRAY[${account}]::text[]
    RETURNING source_id`;
  await endManualWork(tx);
  return ended.map(({ source_id }) => source_id).sort();
}

/** Throws {@link StaleRevisionError} where an account is not the one that was seen. */
function assertSeen(account: string, now: StoredSet | undefined, seen: AccountSeen): void {
  const { version, identity } = seenOf(now);
  if (version === seen.version && identity === seen.identity) return;
  throw new StaleRevisionError(
    `the credentials of ${account} were changed meanwhile: look at them again`,
  );
}

/** Locks the instance and checks that the account is as it was when the change was judged, and as it was seen. */
async function lockAccount(
  tx: postgres.TransactionSql,
  basis: Basis,
  account: string,
  seen: AccountSeen | undefined,
): Promise<{ revision: number }> {
  const { revision } = await lockInstanceRevision(tx);
  const now = (await readSets(tx, [account])).get(account);
  assertSeen(account, now, seenOf(basis.credentials.sets.get(account)));
  if (seen !== undefined) assertSeen(account, now, seen);
  return { revision };
}

const identityOf = (basis: Basis, account: string, access: Access) =>
  (basis.credentials.sets.get(account)?.identity ?? 1) + (access === "changed" ? 1 : 0);

/** Replaces an account's credentials as one set, or says that the deployment replaced its own. */
export async function setCredentials(
  ctx: InstanceContext,
  change: CredentialsChange,
  who: Actor,
): Promise<Decision> {
  const { account, values } = change;
  const basis = await readBasis(ctx);
  const required = requirementOf(basis, account);
  const provisioned = deploymentSet(ctx.env, account);
  if (provisioned.problems.length > 0) throw new InvalidChange(provisioned.problems.join("; "));
  const given = Object.keys(provisioned.values);
  const set = basis.credentials.sets.get(account);

  const fields = new Map<string, { purpose: CredentialPurpose; value: string }>();
  if (values === undefined) {
    if ((set?.fields.size ?? 0) > 0) {
      throw new InvalidChange(
        `the credentials of ${account} were entered here: give the whole new set, or revoke them first to have the deployment provision them`,
      );
    }
    // A login through a public client needs none, and can still be another account's from now on.
    if (given.length === 0 && required.fields.some(({ optional }) => !optional)) {
      throw new InvalidChange(
        `no credential of ${account} was given, and the deployment provides none to this process: enter them, or run this where it does`,
      );
    }
  } else {
    if (given.length > 0) {
      const variables = given.map((field) => variableOf(`${account}.${field}`)).join(", ");
      throw new InvalidChange(
        `the deployment provisions ${account} itself (${variables}): remove that first, since only one of the two may say what is sent`,
      );
    }
    for (const field of Object.keys(values)) {
      if (!required.fields.some((known) => known.field === field)) {
        const known = required.fields.map((f) => f.field).join(", ") || "none";
        throw new InvalidChange(`${account} has no credential ${field}; it has: ${known}`);
      }
    }
    for (const { field, optional, purpose } of required.fields) {
      const value = values[field]?.trim();
      if (value) fields.set(field, { purpose, value });
      else if (!optional) {
        throw new InvalidChange(`${account} needs its ${field}: a set is replaced whole`);
      }
    }
    if (fields.size === 0) throw new InvalidChange(`no credential of ${account} was given`);
  }
  const entering =
    values === undefined
      ? provisioned.values
      : Object.fromEntries([...fields].map(([field, { value }]) => [field, value]));
  if (
    set?.revokedDigest &&
    Object.keys(entering).length > 0 &&
    set.revokedDigest === setDigest(ctx, account, entering)
  ) {
    throw new InvalidChange(`these are the credentials of ${account} that were revoked`);
  }
  return knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockAccount(tx, basis, account, change.seen);
    // A previous deployment may have supplied a mapped field to either role,
    // even if the command no longer sees that variable. Check under the decision lock.
    const mapped = required.fields.some(({ name }) => variableOf(name) !== undefined);
    const deployed =
      given.length > 0 ||
      (change.access === undefined &&
        mapped &&
        (
          await tx`SELECT 1 FROM conditions.source_approval
                 WHERE accounts @> ARRAY[${account}]::text[] LIMIT 1`
        ).length > 0);
    const access = accessOf(basis, account, change.access, deployed);
    const { version } = await writeSet(
      tx,
      ctx,
      account,
      identityOf(basis, account, access),
      fields,
    );
    const ended = access === "changed" ? await endApprovals(tx, account) : [];
    if (access === "changed")
      await tx`DELETE FROM conditions.oauth_grant WHERE grant_key = ${account}`;
    const advanced = await advanceInstanceRevision(tx);
    return recordDecision(tx, {
      ...who,
      action: "credentials",
      baseRevision: revision,
      revision: advanced,
      outcome: "committed",
      review: { account, access, fields: [...fields.keys()].sort() },
      result: { version, ended },
    });
  });
}

/**
 * Takes an account's credentials and login away at once, whatever else is
 * broken: no catalogue is read and no process asked. Work under way with them can
 * send nothing more, and new work finds none. Values the deployment provisions are
 * refused as well, until it provisions others. An account of which nothing is
 * held and by which no feed was ever approved is refused: whoever mistyped a name
 * must not take the leaked one for revoked.
 */
export async function revokeCredentials(
  ctx: CredentialContext & { sql: postgres.Sql },
  account: string,
  who: Actor,
): Promise<Decision> {
  if ((await verifyInstanceId(ctx.sql, ctx.instanceId)) !== "match") {
    throw new InvalidChange("the database belongs to no instance yet: there is nothing to revoke");
  }
  return knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockInstanceRevision(tx);
    const set = (await readSets(tx, [account])).get(account);
    const provisioned = deploymentSet(ctx.env, account);
    const given = Object.keys(provisioned.values).length + provisioned.problems.length > 0;
    const [used] = await tx<{ known: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM conditions.oauth_grant WHERE grant_key = ${account})
          OR EXISTS (SELECT 1 FROM conditions.source_approval
                      WHERE accounts @> ARRAY[${account}]::text[]) AS known`;
    if (set === undefined && !given && used?.known !== true) {
      throw new InvalidChange(
        `nothing of an account "${account}" is known here: see instance credentials for the names`,
      );
    }
    const digest = digestOf(ctx, account, set);
    const { version } = await revokeSet(tx, account, digest);
    const stopped = await tx<{ source_id: string }[]>`
      UPDATE conditions.source_approval SET generation = generation + 1, updated_at = now()
       WHERE review IS NOT NULL AND accounts @> ARRAY[${account}]::text[]
      RETURNING source_id`;
    await endManualWork(tx);
    // Remove precisely the revoked generation under the decision lock. A new
    // login can only commit after this, and a pending refresh loses its claim.
    await tx`DELETE FROM conditions.oauth_grant WHERE grant_key = ${account}`;
    const advanced = await advanceInstanceRevision(tx);
    return recordDecision(tx, {
      ...who,
      action: "revoke",
      baseRevision: revision,
      revision: advanced,
      outcome: "restricted",
      review: { account },
      result: { version, stopped: stopped.map(({ source_id }) => source_id).sort() },
    });
  });
}

/** The digest of the values an account goes by now; undefined where there are none this process can see. */
function digestOf(
  ctx: CredentialContext,
  account: string,
  set: StoredSet | undefined,
): string | undefined {
  if (set !== undefined && set.fields.size > 0) {
    try {
      return setDigest(
        ctx,
        account,
        Object.fromEntries(
          [...set.fields].map(([field, sealed]) => [field, openField(ctx, account, field, sealed)]),
        ),
      );
    } catch {
      return undefined;
    }
  }
  const { values } = deploymentSet(ctx.env, account);
  return Object.keys(values).length > 0 ? setDigest(ctx, account, values) : undefined;
}

/** How long the address of a login may be used: a person has to register, read and paste. */
const LOGIN_MS = 30 * 60_000;
const LOGIN_PLACE = { table: "oauth_grant", column: "login", row: "pending" };

/** What the login's own start remembers until the answer comes, kept by whoever asked and sealed from them. */
interface PendingLogin extends LoginSnapshot {
  instance: string;
  account: string;
  verifier: string;
  state: string;
  at: number;
}

const loginKey = ({ secretsKey }: CredentialContext) => secretsKey.derive("provider login");

/** A login begun: where the operator logs in, and what to hand back with the provider's answer. */
export interface LoginStart {
  account: string;
  url: string;
  login: string;
  expiresAt: string;
}

/** What must still match when the operator answers and when the grant is stored. */
export interface LoginSnapshot {
  seen: AccountSeen;
  declaration: string;
}

const noRequest: typeof fetch = () => Promise.reject(new Error("nothing is asked yet"));

/** The feed a login's requests are sent for, and how its provider wants them. */
function loginOf(
  ctx: CredentialContext,
  basis: Basis,
  account: string,
): { feed: CatalogFeed; request: GrantRequest; snapshot: LoginSnapshot } {
  requirementOf(basis, account);
  const catalog = basis.installed?.catalog;
  const { local } = basis.configuration;
  const goingBy = (found: readonly CatalogFeed[]) =>
    found.filter((feed) => feedLogin(feed) === account);
  // A definition of one's own says where a login goes only for an account the release does not have.
  const published = catalog ? goingBy(releaseFeeds(catalog, local)) : [];
  const feeds = published.length > 0 ? published : goingBy(catalog?.feeds ?? []);
  const feed = feeds.find(({ id }) => basis.configuration.feeds.has(id)) ?? feeds[0];
  if (feed === undefined) {
    throw new InvalidChange(`${account} is no account one logs in to: enter its credentials`);
  }
  const resolved = fieldsFor(ctx, feed, basis.credentials, "login");
  if ("gap" in resolved) throw new InvalidChange(resolved.gap.message);
  const request = feedGrantRequest(feed, noRequest, resolved.values);
  if (request === undefined) throw new InvalidChange(`${account} is no account one logs in to`);
  const declaration = ctx.secretsKey.fingerprint(
    JSON.stringify([feed.id, request.auth, request.clientId]),
    "provider login declaration",
  );
  return {
    feed,
    request,
    snapshot: { seen: seenOf(basis.credentials.sets.get(account)), declaration },
  };
}

/** The account and client before the CLI prompts for a refresh token. */
export async function loginSnapshot(ctx: InstanceContext, account: string): Promise<LoginSnapshot> {
  return loginOf(ctx, await readBasis(ctx), account).snapshot;
}

/** Begins the login of an account. It stores and sends nothing. */
export async function beginLogin(ctx: InstanceContext, account: string): Promise<LoginStart> {
  const basis = await readBasis(ctx);
  const {
    request: { auth, clientId },
    snapshot,
  } = loginOf(ctx, basis, account);
  const { verifier, challenge } = pkcePair();
  const state = oauthState();
  const at = Date.now();
  const pending: PendingLogin = {
    ...snapshot,
    instance: ctx.instanceId,
    account,
    verifier,
    state,
    at,
  };
  const { ciphertext, iv, tag } = loginKey(ctx).seal(JSON.stringify(pending), LOGIN_PLACE);
  return {
    account,
    url: authorizationUrl(auth, clientId, state, challenge),
    login: Buffer.concat([iv, tag, ciphertext]).toString("base64url"),
    expiresAt: new Date(at + LOGIN_MS).toISOString(),
  };
}

function pendingLogin(ctx: CredentialContext, login: string): PendingLogin {
  const bytes = Buffer.from(login, "base64url");
  let pending: PendingLogin;
  try {
    pending = JSON.parse(
      loginKey(ctx).openText(
        { iv: bytes.subarray(0, 12), tag: bytes.subarray(12, 28), ciphertext: bytes.subarray(28) },
        LOGIN_PLACE,
      ),
    ) as PendingLogin;
  } catch {
    throw new InvalidChange("this login was not begun here: begin it again");
  }
  if (pending.instance !== ctx.instanceId || Date.now() - pending.at > LOGIN_MS) {
    throw new InvalidChange("this login was begun too long ago, or elsewhere: begin it again");
  }
  return pending;
}

/** Ends a login with what the provider answered, and has the account's feeds go by it. */
export async function completeLogin(
  ctx: InstanceContext,
  given: LoginAnswer,
  who: Actor,
): Promise<Decision> {
  const pending = pendingLogin(ctx, given.login);
  if (pending.account !== given.account) {
    throw new InvalidChange(
      `this login was begun for another account than ${given.account}: begin it again`,
    );
  }
  const pasted = pastedAuthorization(given.answer);
  if (pasted === undefined) throw new InvalidChange("the answer holds no authorization code");
  if (pasted.state !== undefined && pasted.state !== pending.state) {
    throw new InvalidChange("the answer belongs to another login: begin it again");
  }
  return takeLogin(ctx, given, who, pending, (grants, request) =>
    grants.login(request, pasted.code, pending.verifier),
  );
}

/** Takes over a login made elsewhere by its refresh token, which is spent once to prove it. */
export const importGrant = (
  ctx: InstanceContext,
  given: GrantImport,
  who: Actor,
  pending?: LoginSnapshot,
): Promise<Decision> =>
  takeLogin(ctx, given, who, pending, (grants, request) =>
    grants.import(request, given.refreshToken),
  );

/** Has the provider give a grant, as admitted work of a feed, and only then stores it with the decision. */
async function takeLogin(
  ctx: InstanceContext,
  { account, seen, access: given }: Pick<GrantImport, "account" | "seen" | "access">,
  who: Actor,
  pending: LoginSnapshot | undefined,
  obtain: (grants: OAuthGrants, request: GrantRequest) => Promise<StoredGrant>,
): Promise<Decision> {
  const basis = await readBasis(ctx);
  const check = (current: Basis, original?: LoginSnapshot) => {
    const set = current.credentials.sets.get(account);
    if (original) assertSeen(account, set, original.seen);
    if (seen) assertSeen(account, set, seen);
    const login = loginOf(ctx, current, account);
    if (original && login.snapshot.declaration !== original.declaration) {
      throw new StaleRevisionError(`the login of ${account} changed meanwhile: begin it again`);
    }
    return login;
  };
  const { feed, request, snapshot } = check(basis, pending);
  const access = accessOf(basis, account, given);
  // A concurrent decision can leave this login untouched. Check its actual declaration
  // on a fresh basis outside the write transaction if the revision moved.
  const currentBasis = async () => {
    if ((await readInstanceRevision(ctx.sql)).revision === basis.revision.revision) return basis;
    const current = await readBasis(ctx);
    check(current, snapshot);
    return current;
  };
  // Kept back until the decision commits: a poll never finds another account's login under an approval of this one's.
  const held = new OAuthGrants({
    read: async () => undefined,
    locked: (_key, fn) =>
      fn(undefined, async () => {}, { reserve: async () => {}, release: async () => {} }),
  });
  const work = commandWork(ctx.sql, ctx.instanceId, "login", ctx.fetch);
  const grant = await work(feed, async ({ fetch }) => {
    await currentBasis();
    return obtain(held, { ...request, fetch });
  });
  const current = await currentBasis();
  return knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockAccount(tx, current, account, snapshot.seen);
    if (revision !== current.revision.revision) {
      throw new StaleRevisionError(
        `the instance changed during the login of ${account}: begin it again`,
      );
    }
    const identity = identityOf(basis, account, access);
    await tx`
      INSERT INTO conditions.provider_credential AS c (account, identity)
      VALUES (${account}, ${identity})
      ON CONFLICT (account) DO UPDATE SET version = c.version + 1, identity = excluded.identity,
        revoked_at = NULL, updated_at = now()`;
    const ended = access === "changed" ? await endApprovals(tx, account) : [];
    await writeGrant(tx, ctx.secretsKey, account, grant);
    const advanced = await advanceInstanceRevision(tx);
    return recordDecision(tx, {
      ...who,
      action: "login",
      baseRevision: revision,
      revision: advanced,
      outcome: "committed",
      review: { account, access },
      result: { ended },
    });
  });
}
