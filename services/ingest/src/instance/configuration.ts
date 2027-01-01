import { INGEST_ROLES, type IngestRole } from "@openconditions/core/server";
import { outputIssue, sha256Schema } from "@openconditions/importer-contract";
import {
  type CatalogFeed,
  InvalidCatalog,
  type LocalFeed,
  localFeedId,
} from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { z } from "zod";
import {
  type Capacity,
  capacityChangeSchema,
  capacitySchema,
  changedCapacity,
} from "../capacity/limits.js";
import { literalSecrets } from "../credentials/literal.js";
import { factsOf, INGEST_DOMAINS } from "../domains.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * The instance's one configuration: which release it runs, which feeds its
 * operator selected, who polls each and how, and the feeds it defines itself.
 * It lies in the database, and nothing else selects, assigns or defines a feed.
 */

const FEED_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const retainedIdsSchema = z.array(z.string().regex(FEED_ID)).length(1);

/** A day's feed can be made to come once a month; longer than that is switching it off. */
const MAX_CADENCE_SEC = 31 * 86_400;

/** What a feed can be collected for, besides the peers that were granted it. */
export const FEED_USES = ["display", "routing"] as const;

export const feedOptionsSchema = z.strictObject({
  /** Fewer requests a minute than the catalogue allows. */
  perMinute: z.int().positive().optional(),
  /** Keep no raw file of the feed, although the catalogue would. */
  keepRaw: z.literal(false).optional(),
  /** The outputs kept of its slot's answers; unset, every one. */
  outputs: z
    .array(z.string().max(40))
    .max(20)
    .transform((names) => [...new Set(names)].sort())
    .optional(),
  /** What it is collected for; unset, whatever it can serve. One that serves none of it is not asked. */
  uses: z
    .array(z.enum(FEED_USES))
    .min(1)
    .transform((uses) => FEED_USES.filter((use) => uses.includes(use)))
    .optional(),
});

type FeedOptions = z.infer<typeof feedOptionsSchema>;

/** What is set for one selected feed. */
export interface FeedSettings {
  role: IngestRole;
  paused: boolean;
  /** Longer intervals of single endpoint roles, in seconds. */
  cadence: Readonly<Record<string, number>>;
  options: FeedOptions;
}

export const DEFAULT_SETTINGS: FeedSettings = {
  role: "primary",
  paused: false,
  cadence: {},
  options: {},
};

export interface Configuration {
  /** The installed release by its manifest's digest; null before the first installation. */
  release: string | null;
  /** The one installed before it. */
  previousRelease: string | null;
  /** Whether a newer image leaves the release alone. */
  pinned: boolean;
  feeds: ReadonlyMap<string, FeedSettings>;
  local: ReadonlyMap<string, LocalFeed>;
  /** What the instance may take up, as its operator declared it. */
  capacity: Capacity;
}

const cadence = z.int().positive().max(MAX_CADENCE_SEC);
const roleName = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);

/** What a change sets for one feed; what it leaves out stays. */
const feedChangeSchema = z.strictObject({
  role: z.enum(INGEST_ROLES).optional(),
  paused: z.boolean().optional(),
  /** Null goes back to the catalogue's interval. */
  cadence: z.record(roleName, cadence.nullable()).optional(),
  options: feedOptionsSchema.optional(),
  /**
   * The review this approval is meant for. Where the feed asks for another
   * one by now, it is selected and not approved.
   */
  review: z.string().max(100).optional(),
  /** The reviewed evidence covers the material kept as well: restores a use that is held back. */
  retained: z.literal(true).optional(),
  /** Leaves an approval that ended as it is, instead of giving it again. */
  approve: z.literal(false).optional(),
});

export type FeedChange = z.infer<typeof feedChangeSchema>;

const retainedEntries = (feeds: Record<string, FeedChange | null>) =>
  Object.entries(feeds).filter(([, feed]) => feed?.retained);

/** The one acknowledgement in a validated change, if any. */
export const retainedFeed = (change: Change) => retainedEntries(change.feeds ?? {})[0]?.[0];

const localFeedSchema = z.strictObject({
  domain: z.string().max(40),
  region: z.string().max(10),
  definition: z.record(z.string(), z.unknown()),
});

const releaseChangeSchema = z.strictObject({
  /** The manifest's digest; left out, only the pin changes. */
  digest: sha256Schema.optional(),
  pinned: z.boolean().optional(),
  /** Says that an older release than the installed one is meant. */
  downgrade: z.literal(true).optional(),
});

/** A change to the configuration: only what it names is touched. */
export const changeSchema = z.strictObject({
  release: releaseChangeSchema.optional(),
  /** Selects, sets and approves feeds; null deselects one. */
  feeds: z
    .record(z.string().regex(FEED_ID), feedChangeSchema.nullable())
    .refine((feeds) => {
      const entries = retainedEntries(feeds);
      return entries.length <= 1 && entries[0]?.[1]?.approve !== false;
    }, "only one feed may be approved for retained use")
    .optional(),
  /** Defines feeds of the instance's own; null removes one. */
  local: z.record(z.string().regex(FEED_ID), localFeedSchema.nullable()).optional(),
  /** Declares what the instance may take up; null takes a limit back. */
  capacity: capacityChangeSchema.optional(),
});

export type Change = z.infer<typeof changeSchema>;

/** The whole configuration as a file: what an export writes and an import brings about. */
export const configurationFileSchema = z.strictObject({
  format: z.literal("openconditions-configuration/1"),
  /** The instance it was exported from; its reviews count nowhere else. */
  instance: z.string().optional(),
  release: z
    .strictObject({
      digest: sha256Schema.optional(),
      sequence: z.int().positive().optional(),
      pinned: z.boolean().optional(),
    })
    .optional(),
  feeds: z.record(
    z.string().regex(FEED_ID),
    feedChangeSchema.omit({ retained: true, approve: true }),
  ),
  local: z.array(localFeedSchema).optional(),
  capacity: capacitySchema.optional(),
});

export type ConfigurationFile = z.infer<typeof configurationFileSchema>;

/** The id a feed definition of one's own goes by; throws {@link InvalidChange} when it is malformed. */
export function ownFeedId(feed: LocalFeed): string {
  try {
    return localFeedId(feed, INGEST_DOMAINS);
  } catch (err) {
    throw err instanceof InvalidCatalog
      ? new InvalidChange(err.message.replace(/\s*\n\s*/g, " "))
      : err;
  }
}

/** The change that makes `current` what the file says; feeds it does not name are deselected. */
export function changeTo(current: Configuration, file: ConfigurationFile): Change {
  const local = new Map((file.local ?? []).map((feed) => [ownFeedId(feed), feed] as const));
  const { digest, pinned } = file.release ?? {};
  const feeds = Object.entries(file.feeds).map(([id, feed]): [string, FeedChange] => {
    const known = Object.keys(current.feeds.get(id)?.cadence ?? {});
    const intervals = Object.fromEntries([
      ...known.map((role) => [role, null]),
      ...Object.entries(feed.cadence ?? {}),
    ]);
    const { role, paused, options } = DEFAULT_SETTINGS;
    return [id, { role, paused, options, ...feed, cadence: intervals }];
  });
  return {
    ...(digest !== undefined || pinned !== undefined
      ? { release: { ...(digest ? { digest } : {}), ...(pinned === undefined ? {} : { pinned }) } }
      : {}),
    feeds: Object.fromEntries([
      ...[...current.feeds.keys()].filter((id) => !file.feeds[id]).map((id) => [id, null]),
      ...feeds,
    ]),
    local: Object.fromEntries([
      ...[...current.local.keys()].filter((id) => !local.has(id)).map((id) => [id, null]),
      ...local,
    ]),
    capacity: {
      ...Object.fromEntries(Object.keys(current.capacity).map((limit) => [limit, null])),
      ...file.capacity,
    },
  };
}

/**
 * Bind the separate acknowledgement to one approval. Reject a second marker
 * before merging the two request forms, even if they name the same feed.
 */
export function retaining(change: Change, ids: readonly string[]): Change {
  if (ids.length === 0) return change;
  const [id] = ids;
  if (
    !id ||
    !retainedIdsSchema.safeParse(ids).success ||
    retainedEntries(change.feeds ?? {}).length
  ) {
    throw new InvalidChange("name one feed for retained use, once");
  }
  const feed = change.feeds?.[id];
  if (feed == null || feed.approve === false) {
    throw new InvalidChange(
      `${id}: the change does not approve it, so nothing that is held back of it can be restored`,
    );
  }
  return { ...change, feeds: { ...change.feeds, [id]: { ...feed, retained: true } } };
}

/** A change that cannot be made, whatever anyone approves. */
export class InvalidChange extends Error {}

/** What a union says of itself where nobody gave it words of its own. */
const NO_FORM_FITS = "Invalid input";

/** What is wrong with something malformed, and where; neither a value nor a name that was made up for it. */
export function malformedAt({ issues }: Pick<z.ZodError, "issues">): string {
  const [issue] = issues;
  if (issue === undefined) return "it is malformed";
  if (issue.code === "invalid_union" && issue.message === NO_FORM_FITS) {
    // Of several forms the one that is meant says more than that none of them fits.
    const strangers = (form: readonly z.core.$ZodIssue[]) =>
      form.reduce(
        (n, i) => n + (i.code === "unrecognized_keys" && i.path.length === 0 ? i.keys.length : 0),
        0,
      );
    const meant = issue.errors.toSorted((a, b) => strangers(a) - strangers(b))[0] ?? [];
    return malformedAt({
      issues: meant.map((i) => ({ ...i, path: [...issue.path, ...i.path] })) as z.core.$ZodIssue[],
    });
  }
  const strange = issue.code === "invalid_key" || issue.code === "unrecognized_keys";
  const path = issue.code === "invalid_key" ? issue.path.slice(0, -1) : issue.path;
  const at = path.length > 0 ? `${path.join(".")}: ` : "";
  return `${at}${strange ? "it names something there is not" : issue.message}`;
}

/** A change without the parts that are there and say nothing, so equal changes are one text. */
export function plainChange(change: Change): Change {
  const said = Object.entries(change).filter(
    ([, part]) => part !== undefined && Object.keys(part).length > 0,
  );
  return Object.fromEntries(said);
}

/** The configuration a change leaves. Throws {@link InvalidChange} where it contradicts itself. */
export function changed(current: Configuration, change: Change): Configuration {
  const feeds = new Map(current.feeds);
  for (const [id, feed] of Object.entries(change.feeds ?? {})) {
    if (feed === null) {
      feeds.delete(id);
      continue;
    }
    const prior = feeds.get(id) ?? DEFAULT_SETTINGS;
    const intervals = { ...prior.cadence };
    for (const [role, sec] of Object.entries(feed.cadence ?? {})) {
      if (sec === null) delete intervals[role];
      else intervals[role] = sec;
    }
    feeds.set(id, {
      role: feed.role ?? prior.role,
      paused: feed.paused ?? prior.paused,
      cadence: intervals,
      options: feed.options ?? prior.options,
    });
  }
  const local = new Map(current.local);
  for (const [id, feed] of Object.entries(change.local ?? {})) {
    if (feed === null) {
      local.delete(id);
      continue;
    }
    const secrets = literalSecrets(feed.definition);
    if (secrets.length > 0) {
      throw new InvalidChange(
        `the definition given for ${id} holds a secret at ${secrets.join(", ")}: name a credential field there, and enter its value with the feed's credentials`,
      );
    }
    const derived = ownFeedId(feed);
    if (derived !== id) {
      throw new InvalidChange(`the definition given for ${id} is that of ${derived}`);
    }
    local.set(id, feed);
  }
  const { digest, pinned } = change.release ?? {};
  const release = digest ?? current.release;
  return {
    release,
    previousRelease: release === current.release ? current.previousRelease : current.release,
    pinned: pinned ?? current.pinned,
    feeds,
    local,
    capacity: changedCapacity(current.capacity, change.capacity),
  };
}

/** Why settings cannot be had of a feed; undefined when they can. */
export function settingIssue(feed: CatalogFeed, { cadence, options }: FeedSettings) {
  for (const [role, sec] of Object.entries(cadence)) {
    const endpoint = feed.endpoints[role];
    if (endpoint === undefined) return `it has no endpoint ${role}`;
    if (sec < endpoint.cadenceSec) {
      return `its ${role} may be asked every ${endpoint.cadenceSec} s at most, not every ${sec} s`;
    }
    // A cron tick knows seconds below a minute and whole minutes above.
    if (sec >= 60 && sec % 60 !== 0) return `its ${role} interval is no whole number of minutes`;
  }
  const limit = feed.requestLimits?.perMinute;
  if (options.perMinute !== undefined && limit !== undefined && options.perMinute > limit) {
    return `its publisher allows ${limit} requests a minute, not ${options.perMinute}`;
  }
  return options.outputs && outputIssue(factsOf(feed).outputs, options.outputs);
}

/**
 * The outputs kept of a feed, in its slot's order; undefined for all of them. One
 * its slot offers no more is left out of the selection, which never widens by it.
 */
export function outputsKept(
  feed: Pick<CatalogFeed, "id" | "domain" | "format">,
  selected: readonly string[] | undefined,
): readonly string[] | undefined {
  if (selected === undefined) return undefined;
  const offered = Object.keys(factsOf(feed).outputs);
  const kept = offered.filter((name) => selected.includes(name));
  return kept.length === offered.length ? undefined : kept;
}

/**
 * A feed of which nothing may be kept between two polls, with all its data
 * endpoints at the longest of their intervals. Each poll then has to ask for all of
 * them, and none is asked sooner than its publisher allows.
 */
export function atOneInterval(feed: CatalogFeed): CatalogFeed {
  if (feed.rawRetention !== "none") return feed;
  const asked = Object.entries(feed.endpoints).filter(([, { decoder }]) => decoder === undefined);
  const cadenceSec = Math.max(feed.cadenceSec, ...asked.map(([, endpoint]) => endpoint.cadenceSec));
  const all = asked.map(([role, endpoint]) => [role, { ...endpoint, cadenceSec }]);
  return { ...feed, cadenceSec, endpoints: { ...feed.endpoints, ...Object.fromEntries(all) } };
}

/** A feed as it is read here: the catalogue's definition with what the operator set for it. */
export function withSettings(feed: CatalogFeed, settings: FeedSettings): CatalogFeed {
  const { cadence, options } = settings;
  const endpoints = Object.fromEntries(
    Object.entries(feed.endpoints).map(([role, endpoint]) => [
      role,
      cadence[role] === undefined ? endpoint : { ...endpoint, cadenceSec: cadence[role] },
    ]),
  );
  const data = Object.values(endpoints).filter(({ decoder }) => decoder === undefined);
  const outputs = outputsKept(feed, options.outputs);
  return {
    ...feed,
    endpoints,
    cadenceSec: Math.min(...data.map(({ cadenceSec }) => cadenceSec)),
    ...(options.perMinute === undefined
      ? {}
      : { requestLimits: { ...feed.requestLimits, perMinute: options.perMinute } }),
    ...(options.keepRaw === false ? { keepsRawFiles: false as const } : {}),
    ...(outputs === undefined ? {} : { outputs }),
  };
}

export async function readConfiguration(sql: Sql): Promise<Configuration> {
  const [state] = await sql<
    {
      release: string | null;
      previous_release: string | null;
      release_pinned: boolean;
      capacity: Capacity;
    }[]
  >`SELECT release, previous_release, release_pinned, capacity FROM conditions.instance_state`;
  const feeds = await sql<
    {
      source_id: string;
      role: IngestRole;
      paused: boolean;
      cadence: Record<string, number>;
      options: FeedOptions;
    }[]
  >`SELECT source_id, role, paused, cadence, options FROM conditions.feed_setting
     ORDER BY source_id`;
  const local = await sql<
    { source_id: string; domain: string; region: string; definition: unknown }[]
  >`SELECT source_id, domain, region, definition FROM conditions.local_feed ORDER BY source_id`;
  return {
    release: state?.release ?? null,
    previousRelease: state?.previous_release ?? null,
    pinned: state?.release_pinned ?? false,
    feeds: new Map(feeds.map(({ source_id, ...settings }) => [source_id, settings])),
    local: new Map(local.map(({ source_id, ...feed }) => [source_id, feed])),
    capacity: state?.capacity ?? {},
  };
}

/** Writes what `next` has otherwise than `prior`, under the instance's lock. */
export async function writeConfiguration(
  tx: postgres.TransactionSql,
  prior: Configuration,
  next: Configuration,
): Promise<void> {
  const gone = [...prior.feeds.keys()].filter((id) => !next.feeds.has(id));
  if (gone.length > 0) {
    await tx`DELETE FROM conditions.feed_setting WHERE source_id = ANY(${gone}::text[])`;
  }
  for (const [id, settings] of next.feeds) {
    if (JSON.stringify(prior.feeds.get(id)) === JSON.stringify(settings)) continue;
    const { role, paused, cadence: intervals, options } = settings;
    await tx`
      INSERT INTO conditions.feed_setting (source_id, role, paused, cadence, options)
      VALUES (${id}, ${role}, ${paused}, ${tx.json(intervals)}, ${tx.json(options as never)})
      ON CONFLICT (source_id) DO UPDATE SET role = excluded.role, paused = excluded.paused,
        cadence = excluded.cadence, options = excluded.options`;
  }
  const removed = [...prior.local.keys()].filter((id) => !next.local.has(id));
  if (removed.length > 0) {
    await tx`DELETE FROM conditions.local_feed WHERE source_id = ANY(${removed}::text[])`;
  }
  for (const [id, feed] of next.local) {
    if (JSON.stringify(prior.local.get(id)) === JSON.stringify(feed)) continue;
    await tx`
      INSERT INTO conditions.local_feed (source_id, domain, region, definition)
      VALUES (${id}, ${feed.domain}, ${feed.region}, ${tx.json(feed.definition as never)})
      ON CONFLICT (source_id) DO UPDATE SET domain = excluded.domain, region = excluded.region,
        definition = excluded.definition`;
  }
  await tx`
    UPDATE conditions.instance_state SET release = ${next.release},
      previous_release = ${next.previousRelease}, release_pinned = ${next.pinned},
      capacity = ${tx.json(next.capacity as never)}`;
}
