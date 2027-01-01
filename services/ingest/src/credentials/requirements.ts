import type { CredentialPurpose } from "@openconditions/core/server";
import {
  type Catalog,
  type CatalogFeed,
  type CredentialField,
  type CredentialRef,
  credentialField,
  type FeedCredentialName,
  feedCredentialNames,
  oauthGrantKey,
} from "@openconditions/ingest-framework";

/**
 * What the feeds of a release need of their operator, by provider account: the
 * release describes it, and nothing of the image or the deployment has to
 * change for a provider that only arrives with it.
 */

/** From what no one but this instance's own host sees to what goes out with each request. */
const EXPOSURE: Readonly<Record<CredentialPurpose, number>> = { tls: 0, token: 1, request: 2 };

/** Whether a value entered for one purpose may serve another: only a less exposed one. */
export const serves = (entered: CredentialPurpose, asked: CredentialPurpose): boolean =>
  EXPOSURE[asked] <= EXPOSURE[entered];

/** What the feed's own authentication does with the refs it names; any other ref is filled into requests. */
function authPurposes({ auth }: CatalogFeed): Map<CredentialRef, CredentialPurpose> {
  switch (auth?.kind) {
    case "mtls":
      return new Map(
        [auth.cert, auth.key, ...(auth.ca ? [auth.ca] : [])].map((ref) => [ref, "tls"]),
      );
    case "oauth2-client-credentials":
      return new Map([auth.clientId, auth.clientSecret].map((ref) => [ref, "token"]));
    case "oauth2-authorization-code":
      return new Map([[auth.clientId, "token"]]);
    default:
      return new Map();
  }
}

/** Whether a request text of the feed names the ref, beside what its authentication does. */
function inRequests({ endpoints }: CatalogFeed, ref: CredentialRef): boolean {
  const placeholder = `\${${ref}}`;
  return Object.values(endpoints).some(
    ({ url, urls = [], body, headers = {}, expand }) =>
      expand === ref ||
      [url, body, ...urls, ...Object.values(headers)].some((text) => text?.includes(placeholder)),
  );
}

/** A credential one feed reads, with what it does with it. */
export interface ReadCredential extends FeedCredentialName {
  purpose: CredentialPurpose;
}

/** The secrets a feed reads; instance settings are the deployment's and none of these. */
export function feedSecrets(feed: CatalogFeed): ReadCredential[] {
  const purposes = authPurposes(feed);
  return feedCredentialNames(feed)
    .filter((name) => !name.setting)
    .map((name) => ({
      ...name,
      purpose: inRequests(feed, name.ref) ? "request" : (purposes.get(name.ref) ?? "request"),
    }));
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
    ...new Set([...feedSecrets(feed).map(({ account }) => account), ...(login ? [login] : [])]),
  ].sort();
}

/** One value an account needs, as whoever enters it is asked for it. */
export interface RequiredField {
  field: string;
  name: string;
  purpose: CredentialPurpose;
  title: string;
  /** Left out, the feeds that read it still work, by themselves or by a public default. */
  optional: boolean;
  description?: string;
  setup?: NonNullable<CredentialField["setup"]>;
}

export interface RequiredAccount {
  account: string;
  fields: RequiredField[];
  /** Whether its feeds read by a login rather than, or besides, entered values. */
  login: boolean;
  /** The feeds of the catalogue that go by it, disabled ones included. */
  feeds: string[];
}

/** What every feed of a catalogue, switched off or not, needs of its operator. */
export function requiredAccounts(
  catalog: Pick<Catalog, "feeds" | "disabled" | "credentials">,
): Map<string, RequiredAccount> {
  type Gathered = RequiredAccount & { byField: Map<string, RequiredField> };
  const accounts = new Map<string, Gathered>();
  const of = (account: string): Gathered => {
    const known = accounts.get(account);
    if (known) return known;
    const entry: Gathered = { account, fields: [], login: false, feeds: [], byField: new Map() };
    accounts.set(account, entry);
    return entry;
  };
  for (const feed of [...catalog.feeds, ...catalog.disabled]) {
    const owner = feed.parentSourceId ?? feed.id;
    for (const secret of feedSecrets(feed)) {
      const entry = of(secret.account);
      const { field } = credentialField(owner, secret.ref);
      const declared = secret.ref.startsWith("@")
        ? catalog.credentials.groups[secret.account]?.[field]
        : feed.credentials?.[field];
      const known = entry.byField.get(field);
      const optional = secret.optional || secret.default !== undefined;
      entry.byField.set(field, {
        field,
        name: secret.name,
        title: declared?.title ?? `${feed.name}: ${field}`,
        ...(declared?.description ? { description: declared.description } : {}),
        ...(declared?.setup ? { setup: declared.setup } : {}),
        optional: optional && known?.optional !== false,
        purpose: known && !serves(secret.purpose, known.purpose) ? known.purpose : secret.purpose,
      });
    }
    const login = feedLogin(feed);
    if (login !== undefined) of(login).login = true;
    for (const account of feedAccounts(feed)) {
      const entry = of(account);
      if (!entry.feeds.includes(feed.id)) entry.feeds.push(feed.id);
    }
  }
  return new Map(
    [...accounts]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([account, { byField, feeds, login }]) => [
        account,
        { account, fields: [...byField.values()], login, feeds: feeds.sort() },
      ]),
  );
}
