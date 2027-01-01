/** Credentials as a test hands them out, in place of the instance's own. Test-only. */
import {
  type CatalogFeed,
  type CredentialValues,
  missingCredentials,
} from "@openconditions/ingest-framework";
import {
  type CredentialGap,
  type CredentialSource,
  CredentialsUnavailable,
} from "../../credentials/source.js";

const gapIn = (feed: CatalogFeed, values: CredentialValues): CredentialGap | undefined => {
  const names = missingCredentials(feed, values);
  return names.length === 0
    ? undefined
    : { reason: "missing", names, message: `missing credentials: ${names.join(", ")}` };
};

/** A source that holds these values for every feed. */
export const fixedCredentials = (values: CredentialValues): CredentialSource => ({
  async of(feed) {
    const gap = gapIn(feed, values);
    if (gap) throw new CredentialsUnavailable(gap);
    return values;
  },
});

/** The same as reads of on-demand sources take it, with the feeds it holds too little for. */
export const heldFor = (feeds: readonly CatalogFeed[], values: CredentialValues) => ({
  credentialSource: fixedCredentials(values),
  unprovided: new Map(
    feeds.flatMap((feed) => {
      const gap = gapIn(feed, values);
      return gap ? [[feed.id, gap] as const] : [];
    }),
  ),
});
