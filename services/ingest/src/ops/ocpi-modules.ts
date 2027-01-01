import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { OCPI_MODULES, OCPI_VERSIONS, type OcpiModule } from "@openconditions/charging/descriptor";
import { type CatalogFeed, makeAuthorizedFetch } from "@openconditions/ingest-framework";
import { deploymentValues } from "../credentials/deployment.js";
import { loadCheckoutCatalog, slotOf } from "../domains.js";
import { runAuxiliary } from "../importers/auxiliary.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { withCommandWork } from "./command-work.js";

const USAGE =
  "usage: ocpi-modules <feed> --versions-url <https URL> --version <x.y.z> --module <identifier> [--module ...] [--approve <value>]";

/** An envelope of a few links: a party that sends more is not answering this question. */
const MAX_BYTES = 1024 * 1024;

/** What a discovery may ask a party for, and the only answer it takes. */
export interface DiscoveryRequest {
  versionsUrl: string;
  version: string;
  modules: readonly string[];
}

/**
 * The value that approves exactly this discovery of a feed's party. The feed's
 * own approval covers the endpoints its definition states and none a party names.
 */
export function discoveryApproval(
  feed: Pick<CatalogFeed, "id">,
  request: DiscoveryRequest,
): string {
  const { versionsUrl, version, modules } = request;
  return createHash("sha256")
    .update(JSON.stringify([feed.id, versionsUrl, version, [...modules].sort()]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Asks an OCPI party where the approved modules of the approved version are.
 * Two requests at most, both to the origin of the approved URL and neither
 * redirected: the second goes where the party says its details are, so that is
 * checked before it is sent. The answer is what an operator reviews and writes
 * into the catalogue; nothing here asks for a module.
 */
export async function discoverOcpiModules(
  feed: CatalogFeed,
  request: DiscoveryRequest,
  deps: { fetch: typeof fetch; runner: ImporterRunner; env?: NodeJS.ProcessEnv },
): Promise<OcpiModule[]> {
  const { origin } = new URL(request.versionsUrl);
  const send = makeAuthorizedFetch(
    feed,
    deps.fetch,
    deploymentValues(deps.env ?? process.env, feed),
  );
  const ask = async (url: string): Promise<Buffer> => {
    if (new URL(url).origin !== origin) {
      throw new Error(`${feed.id}: the party points to another origin, which was not approved`);
    }
    const response = await send(url, { redirect: "error" });
    if (!response.ok) throw new Error(`${feed.id}: HTTP ${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_BYTES) throw new Error(`${feed.id}: the answer is too large`);
    return body;
  };
  const versions = await runAuxiliary(deps.runner, OCPI_VERSIONS, {
    body: await ask(request.versionsUrl),
  });
  const [listed, ...again] = versions.filter(({ version }) => version === request.version);
  if (listed === undefined || again.length > 0) {
    throw new Error(`${feed.id}: the party does not list version ${request.version} exactly once`);
  }
  const offered = await runAuxiliary(deps.runner, OCPI_MODULES, {
    body: await ask(listed.url),
    arguments: { version: request.version },
  });
  return request.modules.map((identifier) => {
    const [module, ...more] = offered.filter(
      (one) => one.identifier === identifier && one.role !== "RECEIVER",
    );
    if (module === undefined || more.length > 0) {
      throw new Error(`${feed.id}: the party does not serve ${identifier} exactly once`);
    }
    if (new URL(module.url).origin !== origin) {
      throw new Error(`${feed.id}: ${identifier} lies on another origin, which was not approved`);
    }
    return module;
  });
}

/** Without the value that approves it, says what the discovery would ask, and asks nobody. */
export async function runOcpiModulesCommand(
  args: readonly string[],
  out: (line: string) => void,
  discover: (feed: CatalogFeed, request: DiscoveryRequest) => Promise<OcpiModule[]>,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      "versions-url": { type: "string" },
      version: { type: "string" },
      module: { type: "string", multiple: true },
      approve: { type: "string" },
    },
  });
  const { "versions-url": versionsUrl, version, module: modules = [], approve } = values;
  const [id] = positionals;
  if (positionals.length !== 1 || !versionsUrl || !version || modules.length === 0) {
    out(USAGE);
    return 2;
  }
  if (URL.parse(versionsUrl)?.protocol !== "https:")
    throw new Error("--versions-url is no https URL");
  const catalog = loadCheckoutCatalog();
  const feed = [...catalog.feeds, ...catalog.disabled].find((candidate) => candidate.id === id);
  if (feed === undefined || slotOf(feed).family !== OCPI_VERSIONS.family) {
    throw new Error(`${id} is no OCPI feed`);
  }
  const request = { versionsUrl, version, modules };
  const value = discoveryApproval(feed, request);
  if (approve !== value) {
    out(`${feed.id} would ask ${versionsUrl} for its versions, then its origin for the modules of`);
    out(`version ${version}: ${modules.join(", ")}. To allow exactly this, add --approve ${value}`);
    return 1;
  }
  for (const { identifier, role, url } of await discover(feed, request)) {
    out(`${identifier}${role === undefined ? "" : ` (${role})`}: ${url}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runOcpiModulesCommand(
    process.argv.slice(2),
    (line) => process.stdout.write(`${line}\n`),
    (feed, request) =>
      withCommandWork("ocpi-modules", (work) =>
        work(feed, ({ fetch }) =>
          discoverOcpiModules(feed, request, { fetch, runner: importers() }),
        ),
      ),
  );
}
