import type { CredentialField, FeedDefinition } from "./catalog/types.js";

/**
 * How a publisher forbids its servers to be asked, where that is known. A
 * rule names the servers and the method, never a feed: an operator's mount or
 * a remote bundle can give the same resource another id, another host alias or
 * a redirect. The catalogue lint applies it to what a feed writes, and every
 * request path to the URL it is about to open.
 */

export const MSC_DATAMART_POLICY = "https://eccc-msc.github.io/open-data/en/usage-policy/";

/**
 * The Meteorological Service of Canada's Datamart servers, in both languages,
 * with their numbered and staging names, and the high-performance mirror.
 */
const MSC_DATAMART_HOST =
  /^(?:dd\d*(?:\.[a-z0-9-]+)*\.(?:weather|meteo)\.gc\.ca|hpfx\.collab\.science\.gc\.ca)$/;

/** A request its publisher's own policy forbids; refused before any lookup or connection. */
export class ProviderMethodError extends Error {}

/** Marks a request whose answer is read for links to further files. */
const LISTING = Symbol("openconditions.listing");

/** The options of a request whose answer is read for links, whatever its path looks like. */
export function listingInit(init: RequestInit | undefined): RequestInit {
  return { ...init, [LISTING]: true } as RequestInit;
}

/**
 * Why a publisher forbids asking for `url`, or undefined when nothing known
 * does. `listing` says the answer is read for links to other files; a
 * directory URL is one whatever the caller does with it.
 */
export function forbiddenMethod(url: string, listing = false): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!MSC_DATAMART_HOST.test(host)) return undefined;
  if (!listing && !parsed.pathname.endsWith("/")) return undefined;
  return `${host} may not be searched for new files through its directory listings; the MSC requires AMQPS notifications (${MSC_DATAMART_POLICY})`;
}

/** Throws a {@link ProviderMethodError} when `url` may not be asked for this way. */
export function assertProviderMethod(url: string, init?: RequestInit | boolean): void {
  const listing =
    typeof init === "boolean"
      ? init
      : Boolean((init as { [LISTING]?: true } | undefined)?.[LISTING]);
  const why = forbiddenMethod(url, listing);
  if (why) throw new ProviderMethodError(why);
}

/** The roles of a feed whose answers are read for links: walked listings and followed pages. */
export function listingRoles(feed: Pick<FeedDefinition, "endpoints">): Set<string> {
  return new Set(
    Object.entries(feed.endpoints).flatMap(([role, endpoint]) => [
      ...(endpoint.follow ? [role] : []),
      ...(endpoint.each?.links ? [endpoint.each.role] : []),
    ]),
  );
}

/**
 * The request URLs a feed writes, with every placeholder filled by a value of
 * its kind: enough to read the server and the shape of the path. A credential
 * is its declared default, where the host itself can hide.
 */
function writtenUrls(
  feed: Pick<FeedDefinition, "endpoints" | "credentials">,
  shared: Readonly<Record<string, Readonly<Record<string, CredentialField>>>>,
): { role: string; url: string }[] {
  const filledBy = (ref: string) => {
    const [, group, name] = /^@([^.]+)\.([^.]+)$/.exec(ref) ?? [];
    const field = group && name ? shared[group]?.[name] : feed.credentials?.[ref];
    return field?.default ?? "x";
  };
  return Object.entries(feed.endpoints).flatMap(([role, endpoint]) => {
    const templates = endpoint.urls ?? (endpoint.url ? [endpoint.url] : []);
    // An expanded setting is a list: each of its values is a destination.
    const expanded = endpoint.expand
      ? filledBy(endpoint.expand)
          .split(",")
          .map((value) => value.trim())
      : [undefined];
    return templates.flatMap((template) =>
      expanded.map((item) => ({
        role,
        url: template
          .replace(/\$\{([^}]*)\}/g, (_match, ref: string) =>
            item !== undefined && ref === endpoint.expand ? item : filledBy(ref),
          )
          .replace(/\{[^}]*\}/g, "0"),
      })),
    );
  });
}

/** The lint errors of a feed whose written requests their publisher forbids. */
export function providerMethodIssues(
  feed: Pick<FeedDefinition, "endpoints" | "credentials">,
  shared: Readonly<Record<string, Readonly<Record<string, CredentialField>>>> = {},
): string[] {
  const listings = listingRoles(feed);
  const found = new Set<string>();
  for (const { role, url } of writtenUrls(feed, shared)) {
    const why = forbiddenMethod(url, listings.has(role));
    if (why) found.add(`endpoint ${role}: ${why}`);
  }
  return [...found];
}
