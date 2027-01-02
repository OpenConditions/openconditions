import { type CredentialEnv, strictCredential } from "@openconditions/core/credentials";
import type { CatalogFeed, CredentialField, FeedDefinition } from "./types.js";

/** A field of the feed (`api_key`) or a shared field (`@mobilithek.cert`). */
export type CredentialRef = string;

/**
 * The credentials one piece of work goes by, each by its name
 * (`mobilithek.cert`): read once, from one place and at one version, before the
 * first request, and the same for every retry and for what is scrubbed from a
 * message. Who hands them out decides where they come from; nothing here looks
 * for a value anywhere else.
 */
export type CredentialValues = Readonly<Record<string, string | undefined>>;

/** What work of a feed that needs none goes by. */
export const NO_CREDENTIALS: CredentialValues = {};

export interface FeedCredentialName {
  ref: CredentialRef;
  /** The provider account the field belongs to: a shared group, else the feed that declares it. */
  account: string;
  field: string;
  /** `<account>.<field>`: what {@link CredentialValues} and every message call it. */
  name: string;
  optional: boolean;
  default?: string;
  /** A field of a group of settings (see {@link isSettingsGroup}): a base URL, not a secret. */
  setting?: true;
}

/**
 * A `${ref}` placeholder in a request text. It matches anything between the
 * braces, so an undeclared `${HOME}` is still read as a ref: the lint reports
 * it and filling a template throws on it.
 */
export const CREDENTIAL_PLACEHOLDER = /\$\{([^}]*)\}/g;

function envSegment(s: string): string {
  return s.toUpperCase().replaceAll("-", "_");
}

/** A shared ref, `@group.field`: one dot, both sides named. */
const SHARED_REF = /^@([^.]+)\.([^.]+)$/;

/**
 * The provider account and the field a ref names: the shared group's for
 * `@group.field`, else the declaring feed's own. Throws on a shared ref that is
 * not `@group.field`.
 */
export function credentialField(
  ownerId: string,
  ref: CredentialRef,
): { account: string; field: string } {
  if (!ref.startsWith("@")) return { account: ownerId, field: ref };
  const match = SHARED_REF.exec(ref);
  if (!match) throw new Error(`${ref} is not a shared credential ref (@group.field)`);
  return { account: match[1] as string, field: match[2] as string };
}

/**
 * The variable a deployment may provision a credential by, `<ACCOUNT>_<FIELD>`:
 * the rule the image's fixed mapping is generated with. A running service reads
 * that mapping and never derives a name, which a catalogue could then choose.
 */
export function credentialEnvName(ownerId: string, ref: CredentialRef): string {
  const { account, field } = credentialField(ownerId, ref);
  return `${envSegment(account)}_${envSegment(field)}`;
}

/**
 * The name of the OAuth2 grant an `oauth2-authorization-code` auth reads: the
 * provider account of its `clientId`, so every feed of one account shares
 * one login.
 */
export const oauthGrantKey = (ownerId: string, clientIdRef: CredentialRef): string =>
  credentialField(ownerId, clientIdRef).account;

/** A credential's value: what was handed out for it, else the default its field declares. */
export function credentialValue(
  values: CredentialValues,
  { name, default: fallback }: Pick<FeedCredentialName, "name" | "default">,
): string | undefined {
  return values[name]?.trim() || fallback;
}

export { strictCredential };

/**
 * A secret the service cannot start without (`DATABASE_URL`), read like a
 * credential: the env var, else the file `<NAME>_FILE` names (how OpenMapX
 * mounts a vault secret). Throws naming both when neither is set, and naming
 * the file and the cause when `<NAME>_FILE` yields nothing.
 */
export function requireCredential(env: CredentialEnv, name: string): string {
  const value = strictCredential(env, name);
  if (value === undefined) {
    throw new Error(`${name} is required: set it, or ${name}_FILE to a file holding it`);
  }
  return value;
}

function authRefs(auth: FeedDefinition["auth"]): { ref: CredentialRef; optional?: boolean }[] {
  if (!auth) return [];
  switch (auth.kind) {
    case "none":
      return [];
    case "query-key":
    case "header-key":
    case "bearer":
      return [{ ref: auth.credential }];
    case "basic":
      return [{ ref: auth.user }, { ref: auth.password }];
    case "oauth2-client-credentials":
      return [{ ref: auth.clientId }, { ref: auth.clientSecret }];
    case "oauth2-authorization-code":
      return [{ ref: auth.clientId }];
    case "mtls":
      return [
        { ref: auth.cert },
        { ref: auth.key },
        ...(auth.ca ? [{ ref: auth.ca, optional: true }] : []),
      ];
  }
}

function placeholders(text: string | undefined): CredentialRef[] {
  return text ? [...text.matchAll(CREDENTIAL_PLACEHOLDER)].map((m) => m[1] as string) : [];
}

/** Every credential ref a feed definition reads, once each: from `auth`, from
 *  `${ref}` placeholders in its endpoints and from endpoint `expand`. A ref is
 *  optional only when every use of it is. */
export function credentialRefs(
  feed: Pick<FeedDefinition, "auth" | "endpoints">,
): { ref: CredentialRef; optional?: boolean }[] {
  const found = new Map<CredentialRef, { optional?: boolean }>();
  const add = (ref: CredentialRef, optional?: boolean) => {
    const seen = found.get(ref);
    if (!seen) found.set(ref, { optional });
    else if (optional !== true) seen.optional = undefined;
  };

  for (const a of authRefs(feed.auth)) add(a.ref, a.optional);
  for (const endpoint of Object.values(feed.endpoints)) {
    const texts = [
      endpoint.url,
      ...(endpoint.urls ?? []),
      endpoint.body,
      ...Object.values(endpoint.headers ?? {}),
    ];
    for (const text of texts) for (const ref of placeholders(text)) add(ref);
    if (endpoint.expand) add(endpoint.expand);
  }
  return [...found].map(([ref, { optional }]) => ({ ref, optional }));
}

/**
 * Whether a shared group holds instance settings rather than an account: it
 * has fields and every one has a default (where the instance reaches
 * Overpass). Such a group may serve a single feed, and its values are plain
 * configuration, not secrets. An empty group is not one.
 */
export function isSettingsGroup(fields: Readonly<Record<string, CredentialField>>): boolean {
  const all = Object.values(fields);
  return all.length > 0 && all.every((field) => field.default !== undefined);
}

/** Every credential a feed reads (see {@link credentialRefs}), by the account it
 *  belongs to. A catalogue child uses its parent's. */
export function feedCredentialNames(feed: CatalogFeed): FeedCredentialName[] {
  const ownerId = feed.parentSourceId ?? feed.id;
  return credentialRefs(feed).map(({ ref, optional }) => {
    const declared = ref.startsWith("@") ? feed.sharedFields?.[ref] : feed.credentials?.[ref];
    const { account, field } = credentialField(ownerId, ref);
    const out: FeedCredentialName = {
      ref,
      account,
      field,
      name: `${account}.${field}`,
      optional: optional === true || declared?.optional === true,
    };
    if (declared?.default !== undefined) out.default = declared.default;
    if (feed.settingRefs?.includes(ref)) out.setting = true;
    return out;
  });
}

/** The account whose login (an OAuth2 grant) a feed reads with. */
export const feedLogin = (feed: CatalogFeed): string | undefined =>
  feed.auth?.kind === "oauth2-authorization-code"
    ? oauthGrantKey(feed.parentSourceId ?? feed.id, feed.auth.clientId)
    : undefined;

/** The provider accounts a feed goes by. */
export function feedAccounts(feed: CatalogFeed): string[] {
  const login = feedLogin(feed);
  return [
    ...new Set([
      ...feedCredentialNames(feed)
        .filter(({ setting }) => !setting)
        .map(({ account }) => account),
      ...(login ? [login] : []),
    ]),
  ].sort();
}
