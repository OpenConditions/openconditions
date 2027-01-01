import type { LookupFn } from "@openconditions/ingest-framework";
import { guardedFetch } from "@openconditions/ingest-framework";
import { type Bundle, decodeBundle, MAX_BUNDLE_BYTES } from "./bundle.js";

/** Names another address of the bundle, such as a mirror's: a fixed setting of the deployment. */
export const RELEASE_ORIGIN = "OPENCONDITIONS_IMPORTER_ORIGIN";

/** The project's own: one file that always holds the newest bundle. */
const PUBLISHED = {
  url: "https://github.com/OpenConditions/openconditions/releases/download/importers/openconditions-importers.bundle",
  /** GitHub answers a download with a redirect to its storage. */
  hosts: ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"],
};

const TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;

/** Where the bundle lies, and the only hosts its download may pass. */
export function releaseOrigin(env: NodeJS.ProcessEnv = process.env): {
  url: string;
  hosts: readonly string[];
} {
  const own = env[RELEASE_ORIGIN]?.trim();
  if (!own) return PUBLISHED;
  const url = URL.parse(own);
  if (url?.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error(`${RELEASE_ORIGIN} must be an https:// address without a login`);
  }
  return { url: url.href, hosts: [url.host] };
}

/**
 * Downloads the bundle from its fixed origin. Every hop is held to the
 * origin's own hosts before it is sent, and the size to what a bundle may have:
 * nothing that was downloaded ever names an address.
 */
export async function downloadBundle(
  env: NodeJS.ProcessEnv = process.env,
  deps: { fetch?: typeof fetch; lookup?: LookupFn } = {},
): Promise<Bundle> {
  const { url, hosts } = releaseOrigin(env);
  const download = guardedFetch(
    deps.fetch,
    {
      maxBytes: MAX_BUNDLE_BYTES,
      timeoutMs: TIMEOUT_MS,
      maxRedirects: MAX_REDIRECTS,
      dispatch: async ({ host }) => {
        if (!hosts.includes(host)) throw new Error(`the download leads to ${host}, not its origin`);
        return () => {};
      },
    },
    {},
    deps.lookup,
  );
  const response = await download(url, { headers: { "user-agent": "openconditions" } });
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${hosts[0]} answered HTTP ${response.status}`);
  }
  return decodeBundle(response.body as unknown as AsyncIterable<Uint8Array>);
}
