import type { CatalogFeed } from "@openconditions/ingest-framework";

/** The hostname an address names, in lower case; undefined where a part of it is only filled in later. */
export function urlHost(raw: string): string | undefined {
  try {
    const { protocol, hostname } = new URL(raw);
    if ((protocol !== "http:" && protocol !== "https:") || !hostname) return undefined;
    if (hostname.includes("{") || hostname.includes("}") || hostname.includes("$")) {
      return undefined;
    }
    return hostname.toLowerCase();
  } catch {
    const match = /^https?:\/\/([^/?#:]+)(?::\d+)?(?:[/?#]|$)/i.exec(raw);
    const host = match?.[1];
    if (!host || host.includes("{") || host.includes("}") || host.includes("$")) {
      return undefined;
    }
    return host.toLowerCase();
  }
}

/** The hosts a feed's own data comes from, as far as its definition names them. */
export const dataHosts = ({ endpoints }: Pick<CatalogFeed, "endpoints">): string[] => [
  ...new Set(
    Object.values(endpoints)
      .filter(({ decoder }) => decoder === undefined)
      .flatMap(({ url, urls = [] }) => [...(url === undefined ? [] : [url]), ...urls])
      .flatMap((address) => urlHost(address) ?? []),
  ),
];
