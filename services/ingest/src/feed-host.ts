import type { CatalogFeed } from "@openconditions/ingest-framework";

/** The host an address names, as its request is counted by; undefined for one that begins with a setting. */
export function urlHost(address: string): string | undefined {
  const url = URL.parse(address);
  return url?.protocol === "http:" || url?.protocol === "https:" ? url.host : undefined;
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
