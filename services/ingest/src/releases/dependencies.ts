import { isDeepStrictEqual } from "node:util";
import { slotKey } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  catalogResolverFor,
} from "@openconditions/ingest-framework";
import {
  OSM_EXTRACT_WAYS,
  OSM_OVERPASS_MAXSPEED,
  OSM_OVERPASS_WAYS,
} from "@openconditions/roads/descriptor";
import type postgres from "postgres";
import { domainOf, slotOf } from "../domains.js";
import type { ReleaseView } from "../instance/basis.js";

type Tx = postgres.TransactionSql;

const JOBS = {
  "@road-graph": [OSM_EXTRACT_WAYS, OSM_OVERPASS_WAYS],
  "@osm-maxspeed": [OSM_OVERPASS_MAXSPEED],
} as const;

/** A change of catalogue, or of another reader in the same release, leaves this work alone. */
function interpretation(view: ReleaseView | undefined, job: keyof typeof JOBS) {
  const manifest = view?.release.manifest;
  return JOBS[job].map(({ id }) => {
    const key = slotKey("roads", id);
    const reader = manifest?.artifacts.find((a) => a.auxiliary?.includes(key));
    return [reader?.digest, manifest?.auxiliary[key]];
  });
}

/** Under the revision lock. Closing the exact attempts also fences a rollback to identical bytes. */
export async function retireChangedJobs(
  tx: Tx,
  before: ReleaseView | undefined,
  after: ReleaseView,
) {
  const jobs = (Object.keys(JOBS) as (keyof typeof JOBS)[]).filter(
    (job) => !before || !isDeepStrictEqual(interpretation(before, job), interpretation(after, job)),
  );
  if (!jobs.length) return;
  await tx`
    UPDATE conditions.source_poll_attempt SET outcome='superseded', finished_at=clock_timestamp(),
           error='its auxiliary reader changed'
     WHERE purpose='auxiliary' AND outcome='running' AND source=ANY(${jobs}::text[])`;
}

/** The feed whose registry lists a child, as the catalogue has it; the feed itself for any other. */
const listedBy = ({ sources, disabled }: Catalog, feed: CatalogFeed): CatalogFeed =>
  feed.parentSourceId
    ? (sources.find(({ id }) => id === feed.parentSourceId) ??
      disabled.find(({ id }) => id === feed.parentSourceId) ??
      feed)
    : feed;

/** Everything of a release one feed is made of: the readers' families and the files, by path. */
export function partsOf(
  catalog: Catalog,
  feed: CatalogFeed,
): { families: string[]; files: string[] } {
  const listing = listedBy(catalog, feed);
  const registry =
    listing.catalog && catalogResolverFor(listing, domainOf(listing).resolvers ?? []);
  return {
    families: [
      `${feed.domain}/${slotOf(feed).family}`,
      ...(registry ? [`${listing.domain}/${registry.family}`] : []),
    ],
    files: [
      `feeds/${listing.domain}/${listing.region}.jsonc`,
      ...(registry ? [`snapshots/${registry.id}.json`] : []),
    ],
  };
}

/** Persist on installation, independently of the files, the host pair and the attestation key. */
export type Dependencies = {
  shared: string[];
  consumers: Record<string, string[]>;
};

export function dependenciesOf({
  release: { digest, manifest },
  catalog,
}: ReleaseView): Dependencies {
  const consumers = new Map<string, Set<string>>();
  const files = new Map(manifest.files.map((file) => [file.path, file.digest]));
  const known = new Set<string>();
  const families = new Map<string, string[]>();
  for (const artifact of manifest.artifacts) {
    const parts = families.get(artifact.family) ?? [];
    parts.push(artifact.digest);
    families.set(artifact.family, parts);
  }
  for (const feed of [...catalog.sources, ...catalog.feeds, ...catalog.disabled]) {
    const used = consumers.get(feed.id) ?? new Set<string>();
    const parts = partsOf(catalog, feed);
    for (const path of parts.files) {
      known.add(path);
      const file = files.get(path);
      if (file) used.add(file);
    }
    for (const family of parts.families)
      for (const reader of families.get(family) ?? []) used.add(reader);
    consumers.set(feed.id, used);
  }
  for (const job of Object.keys(JOBS)) consumers.set(job, new Set(families.get("roads/osm")));
  // Unrecognised files, including shared settings and credentials, may serve any feed.
  const shared = [
    digest,
    ...manifest.files.filter((file) => !known.has(file.path)).map((file) => file.digest),
  ];
  return {
    shared,
    consumers: Object.fromEntries([...consumers].map(([id, parts]) => [id, [...parts]])),
  };
}

const PARTS: unique symbol = Symbol("release dependencies");

/** Keep the actual release with the adopted feed, independently of its execution digest. */
export function bindParts<T extends CatalogFeed>(feed: T, index: Dependencies): T {
  const parts = index.consumers[feed.id];
  if (!parts) throw new Error(`no release dependencies for ${feed.id}`);
  return { ...feed, [PARTS]: [...new Set([...index.shared, ...parts])] };
}

export function boundParts(feed: CatalogFeed): string[] | undefined {
  return (feed as CatalogFeed & { readonly [PARTS]?: string[] })[PARTS];
}

/** No withdrawal can commit between this check and registration of the attempt. */
export async function partsAllowed(tx: Tx, digests: readonly string[]) {
  const [taken] =
    await tx`SELECT 1 FROM conditions.importer_withdrawal WHERE digest=ANY(${[...digests]}::text[]) LIMIT 1`;
  return !taken;
}

/** A missing map or an unresolved consumer depends conservatively on every part of this release. */
async function installedDependencies(tx: Tx) {
  const [row] = await tx<{ release: string | null; dependencies: Dependencies | null }[]>`
   SELECT s.release, r.dependencies FROM conditions.instance_state s
   LEFT JOIN conditions.importer_release r ON r.digest=s.release`;
  if (!row?.release) return undefined;
  const { release } = row;
  const dependencies =
    row.dependencies?.shared?.includes(release) && row.dependencies.consumers
      ? row.dependencies
      : null;
  const all = async () => [
    release,
    ...(
      await tx<
        { digest: string }[]
      >`SELECT digest FROM conditions.importer_release_content WHERE release=${release}`
    ).map((part) => part.digest),
  ];
  return { release, dependencies, all };
}

/** Called under the instance lock, before a manual or auxiliary attempt can be admitted. */
export async function jobDependencies(
  tx: Tx,
  source: string,
  extra: readonly string[],
  expected?: string,
): Promise<string[] | undefined> {
  const installed = await installedDependencies(tx);
  if (expected && installed?.release !== expected) return undefined;
  const index = installed?.dependencies;
  const parts =
    index && Object.hasOwn(index.consumers, source) ? index.consumers[source] : undefined;
  const used = parts && index ? [...index.shared, ...parts] : ((await installed?.all()) ?? []);
  const digests = [...new Set([...used, ...extra])];
  if (!digests.length) return [];
  return (await partsAllowed(tx, digests)) ? digests : undefined;
}

/**
 * Caller holds the revision. Close work under the same locks that dispatch and
 * publication check. A job may still be using an older release after adoption.
 */
export async function stopWithdrawn(tx: Tx, taken: ReadonlyMap<string, string>) {
  if (!taken.size) return { blocked: [], ended: 0 };
  const installed = await installedDependencies(tx);
  const index = installed?.dependencies;
  const matches = (digest: string) => taken.has(digest);
  const touches =
    installed && (taken.has(installed.release) || (await installed.all()).some(matches));
  const whole = touches && (!index || taken.has(installed.release) || index.shared.some(matches));
  const affected = new Set<string>();
  if (touches) {
    const ids = await tx<{ source_id: string }[]>`
      SELECT source_id FROM conditions.source_approval WHERE review IS NOT NULL ORDER BY source_id FOR UPDATE`;
    for (const { source_id: id } of ids) {
      if (
        whole ||
        !index ||
        !Object.hasOwn(index.consumers, id) ||
        index.consumers[id]?.some(matches)
      )
        affected.add(id);
    }
  }
  const sources = [...affected];
  const blocked = sources.length
    ? (
        await tx<{ source_id: string }[]>`
      UPDATE conditions.source_approval SET blocked = 'withdrawn', generation = generation + 1, updated_at = now()
      WHERE source_id=ANY(${sources}::text[]) AND blocked IS DISTINCT FROM 'withdrawn'
      RETURNING source_id`
      )
        .map((row) => row.source_id)
        .sort()
    : [];
  const ended = await tx`
      UPDATE conditions.source_poll_attempt SET outcome='superseded',finished_at=clock_timestamp(),
        error='its importer release or a part of it was withdrawn'
      WHERE outcome='running' AND (source=ANY(${sources}::text[]) OR release_dependencies && ${[...taken.keys()]}::text[])`;
  return { blocked, ended: ended.count };
}
