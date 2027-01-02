/**
 * Where an address of a definition leads is for the parser to say that its
 * request goes by, and for nothing else. What an operator reads and what that
 * parser reads are one, because a definition has no address in which they could
 * differ: a host written out, no login, and no character a parser drops or
 * takes for another.
 */

/** A shared setting an address may begin with: a base URL, whose host nothing that follows can change. */
export const SETTING_BASE = /^\$\{(@[^{}]+)\}(?=[/?]|$)/;

/** What is wrong with an address that is written out; never repeats it, since it may hold a secret. */
export function addressIssue(address: string): string | undefined {
  if (/[\\\s\p{C}]/u.test(address)) {
    return "an address has no backslash, whitespace or control character";
  }
  const host = /^https?:\/\/([^/?#]+)/.exec(address)?.[1];
  if (host === undefined) return "an address begins with http:// or https:// and a host";
  if (host.includes("@")) return "an address has no login";
  if (/[${}]/.test(host)) return "the host of an address is written out, not filled in";
  return URL.canParse(address) ? undefined : "this is no address";
}

/** As {@link addressIssue}, for one that may begin with a shared setting. */
export const endpointAddressIssue = (address: string): string | undefined =>
  addressIssue(address.replace(SETTING_BASE, "https://setting"));
