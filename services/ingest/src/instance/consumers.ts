import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { factsOf, slotOf } from "../domains.js";
import { travelTimeRoutingFromEnv } from "../pipeline/travel-time-match.js";
import { type Configuration, type FeedSettings, outputsKept } from "./configuration.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** What is known here of a feed that its definition does not say. */
export interface FeedStanding {
  /** Where its stored sites lie; absent while none is stored. */
  places?: "points" | "stretches";
  /** What peers were granted of it. */
  grants: readonly PeerGrant[];
}

/** What one peer was granted of a feed. */
interface PeerGrant {
  audience: string;
  classes: readonly string[];
  /** The properties of the readings it covers. */
  properties: readonly string[];
}

/** The feeds whose standing a decision weighs: those of `named`, and those collected for less than everything. */
export function weighedFeeds(
  { feeds }: Pick<Configuration, "feeds">,
  named: readonly string[] = [],
): string[] {
  const limited = [...feeds].flatMap(([id, { options }]) => (options.uses ? [id] : []));
  return [...new Set([...limited, ...named])].sort();
}

/** What the stored data and the grants say of feeds. */
export async function readStandings(
  sql: Sql,
  ids: readonly string[],
): Promise<Map<string, FeedStanding>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<
    { id: string; places: FeedStanding["places"] | null; grants: PeerGrant[] }[]
  >`
    SELECT q.id,
           (SELECT CASE WHEN bool_or(GeometryType(f.geom) <> 'POINT') THEN 'stretches'
                        WHEN count(*) > 0 THEN 'points' END
              FROM conditions.feature f
             WHERE f.source_id = q.id AND f.kind = 'measurement_site' AND f.geom IS NOT NULL)
             AS places,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('audience', g.audience,
                      'classes', ARRAY(SELECT jsonb_object_keys(g.selection -> 'coverage')),
                      'properties', COALESCE(g.selection -> 'properties', '[]'::jsonb))
                      ORDER BY g.audience, g.selection_hash)
               FROM conditions.federation_grant g
              WHERE g.source_id = q.id AND g.closed_at IS NULL AND g.expires_at > now()),
             '[]'::jsonb) AS grants
      FROM unnest(${[...ids]}::text[]) AS q(id)`;
  return new Map(
    rows.map(({ id, places, grants }) => [id, { ...(places ? { places } : {}), grants }]),
  );
}

/** Why routing takes nothing of a feed; undefined where it does, or may. */
function unroutable(
  feed: CatalogFeed,
  settings: FeedSettings,
  standing: FeedStanding | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const slot = slotOf(feed);
  // Closures, works and road conditions route by what they do to traffic, wherever they lie.
  if (slot.kind === "situations") return undefined;
  if (slot.kind === "features") return "routing reads no records of its kind";
  if (slot.products.includes("traveltimes")) {
    return travelTimeRoutingFromEnv(env)
      ? undefined
      : "routing reads journey times only with TRAVEL_TIME_ROUTING turned on";
  }
  const kept = outputsKept(feed, settings.options.outputs);
  if (kept !== undefined && !kept.includes("speeds")) {
    return "routing reads speeds and levels of service, and they are not selected";
  }
  // What a point measures never becomes a speed of the road: not live, not
  // estimated for its neighbours and not in the weekly profiles. Its history and
  // free-flow speed only classify its own site.
  if (slot.places === "points" || standing?.places === "points") {
    return "it measures at points, and routing takes speeds only from stretches of road";
  }
  return undefined;
}

/**
 * Why a feed serves nothing it is collected for, which is why it is not asked
 * either; undefined where it serves something, or nobody can tell before its first
 * poll. A peer's grant is no reason to collect it: a peer gets a part of what this
 * instance decided to collect for itself, and the answer says so where one gets nothing.
 */
export function servesNothing(
  feed: CatalogFeed,
  settings: FeedSettings,
  standing: FeedStanding | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const { uses } = settings.options;
  if (uses === undefined || uses.includes("display")) return undefined;
  const why = unroutable(feed, settings, standing, env);
  const peers = (standing?.grants ?? []).map(({ audience }) => audience);
  return why === undefined || peers.length === 0 ? why : `${why}. ${grantsNothing(peers)}`;
}

/** What a grant comes to while its feed is not asked, and what would change that. */
export const grantsNothing = (peers: readonly string[]): string =>
  `what ${[...new Set(peers)].join(", ")} was granted of it brings nothing new: a grant starts no collection. Collect it for display to have something to hand on`;

/** The outputs among `names` a peer reads something of: history is never handed on. */
export function outputsGranted(
  feed: Pick<CatalogFeed, "id" | "domain" | "format">,
  names: readonly string[],
  { classes, properties }: PeerGrant,
): string[] {
  const { outputs } = factsOf(feed);
  return names.filter((name) => {
    const output = outputs[name];
    if (output === undefined) return false;
    return (
      (output.properties ?? []).some((code) => properties.includes(code)) ||
      (output.components === true &&
        (classes.includes("observation") || classes.includes("feature"))) ||
      (output.situations === true && classes.includes("situation"))
    );
  });
}
