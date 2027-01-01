import type { LookupFn } from "@openconditions/ingest-framework";
import { guardedFetch } from "@openconditions/ingest-framework";
import { type Bundle, decodeBundle, MAX_BUNDLE_BYTES } from "./bundle.js";

/** Names another address of the bundle, such as a mirror's: a fixed setting of the deployment. */
export const RELEASE_ORIGIN = "OPENCONDITIONS_IMPORTER_ORIGIN";

/**
 * The project's own: one file that always holds the newest bundle. An image asks
 * for it at this address for as long as it runs, so the address is the project's and names
 * nobody it may leave. Its website answers with the file or leads to where the
 * file lies now: elsewhere on the project's domain, or with its repository.
 */
const PROJECT = "openconditions.org";
const PUBLISHED = {
  url: `https://${PROJECT}/importers/openconditions-importers.bundle`,
  hosts: [PROJECT, `.${PROJECT}`, "raw.githubusercontent.com"],
};

const TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;

/** Where the bundle lies, and the only hosts its download may pass: one with a dot before it stands for those below it. */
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

const passes = (host: string, hosts: readonly string[]) =>
  hosts.some((known) => (known.startsWith(".") ? host.endsWith(known) : host === known));

/**
 * Downloads the bundle from its fixed origin. Every hop is held to the
 * origin's own hosts before it is sent, and the size to what a bundle may have:
 * nothing that was downloaded ever names an address.
 */
export async function downloadBundle(
  env: NodeJS.ProcessEnv = process.env,
  deps: { fetch?: typeof fetch; lookup?: LookupFn; signal?: AbortSignal } = {},
): Promise<Bundle> {
  const { url, hosts } = releaseOrigin(env);
  const download = guardedFetch(
    deps.fetch,
    {
      maxBytes: MAX_BUNDLE_BYTES,
      timeoutMs: TIMEOUT_MS,
      maxRedirects: MAX_REDIRECTS,
      dispatch: async ({ host }) => {
        if (!passes(host, hosts)) throw new Error(`the download leads to ${host}, not its origin`);
        return () => {};
      },
    },
    {},
    deps.lookup,
  );
  const response = await download(url, {
    ...(deps.signal ? { signal: deps.signal } : {}),
    headers: { "user-agent": "openconditions" },
  });
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${hosts[0]} answered HTTP ${response.status}`);
  }
  return decodeBundle(response.body as unknown as AsyncIterable<Uint8Array>);
}
