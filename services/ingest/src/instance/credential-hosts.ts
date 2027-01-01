import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import { contactedHosts } from "../acquisition/review.js";
import { deploymentSet } from "../credentials/deployment.js";
import { feedAccounts } from "../credentials/requirements.js";
import type { Basis, InstanceContext } from "./basis.js";
import type { Blocker, FeedPreview, Preview } from "./preview.js";

/**
 * Where the credentials of each account go. Nobody can read one that was entered,
 * and a definition of the instance's own could have it sent to any host. So an
 * account goes where the feeds of the release take it, and where an approval in
 * force does; any other host is named, with the account, by whoever approves it.
 */

/** The account a feed goes by, and the hosts its requests go to. */
export interface SentCredentials {
  account: string;
  hosts: string[];
  /** Those of them nothing takes the account to yet. */
  elsewhere?: string[];
}

/** Accepted hosts by account. */
export type CredentialHosts = Readonly<Record<string, readonly string[]>>;

/** Whether a feed's definition is the instance's own, or that of the registry it comes from. */
const isOwn = (
  local: Pick<ReadonlyMap<string, unknown>, "has">,
  { id, parentSourceId }: Pick<CatalogFeed, "id" | "parentSourceId">,
): boolean => local.has(id) || (parentSourceId !== undefined && local.has(parentSourceId));

/** The definitions of the release itself, those the instance's own stand over included. */
export const releaseFeeds = (
  catalog: Catalog,
  local: Pick<ReadonlyMap<string, unknown>, "has">,
): CatalogFeed[] => [
  ...[...catalog.feeds, ...catalog.sources, ...catalog.discovered, ...catalog.disabled].filter(
    (feed) => !isOwn(local, feed),
  ),
  ...catalog.overridden,
];

/** Tells what each feed of a change sends, by what the target and the approvals in force say. */
export function credentialHosts(
  { env }: Pick<InstanceContext, "env">,
  { stored, credentials }: Pick<Basis, "stored" | "credentials">,
  catalog: Catalog,
  local: Pick<ReadonlyMap<string, unknown>, "has">,
  before: AcquisitionPlan | undefined,
): (feed: CatalogFeed) => Pick<FeedPreview, "sends"> {
  let known: { release: Map<string, Set<string>>; approved: Map<string, Set<string>> } | undefined;
  const gathered = (feeds: readonly CatalogFeed[]) => {
    const hosts = new Map<string, Set<string>>();
    for (const feed of feeds) {
      for (const account of feedAccounts(feed)) {
        hosts.set(account, new Set([...(hosts.get(account) ?? []), ...contactedHosts(feed)]));
      }
    }
    return hosts;
  };
  const isHeld = (account: string) =>
    credentials.sets.has(account) ||
    credentials.grants.has(account) ||
    Object.keys(deploymentSet(env, account).values).length > 0;
  return (feed) => {
    const accounts = feedAccounts(feed);
    if (accounts.length === 0) return {};
    const hosts = contactedHosts(feed);
    if (!isOwn(local, feed)) return { sends: accounts.map((account) => ({ account, hosts })) };
    known ??= {
      release: gathered(releaseFeeds(catalog, local)),
      approved: gathered(
        (before?.catalog.feeds ?? []).filter(({ id }) => stored.approvals.get(id)?.review != null),
      ),
    };
    const { release, approved } = known;
    return {
      sends: accounts.map((account) => {
        // Whoever enters the first credentials of a feed's own account enters them for that feed.
        if (!release.has(account) && !isHeld(account)) return { account, hosts };
        const elsewhere = hosts.filter(
          (host) => !release.get(account)?.has(host) && !approved.get(account)?.has(host),
        );
        return { account, hosts, ...(elsewhere.length > 0 ? { elsewhere } : {}) };
      }),
    };
  };
}

/** The hosts a change would newly send an account to and nobody accepted. */
export const unacceptedHosts = (
  { feeds }: Pick<Preview, "feeds">,
  accepted: CredentialHosts = {},
): Blocker[] =>
  feeds
    .filter(({ actions }) => actions.includes("approve"))
    .flatMap(({ id, sends = [] }) =>
      sends.flatMap(({ account, elsewhere = [] }): Blocker[] => {
        const named = Object.hasOwn(accepted, account) ? (accepted[account] ?? []) : [];
        const open = elsewhere.filter((host) => !named.includes(host));
        return open.length === 0
          ? []
          : [
              {
                code: "credential_host",
                feed: id,
                message: `${id} sends the credentials of ${account} to ${open.join(", ")}, where no feed of the release takes them`,
                remedy: `accept ${open.map((host) => `${account}=${host}`).join(", ")} if you trust each host with them, or correct the definition`,
              },
            ];
      }),
    );
