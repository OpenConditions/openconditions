import { access, readdir, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { coreLog, type RawTier } from "@openconditions/core/server";
import type postgres from "postgres";
import { readRoleHolders } from "../authority/lease.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** One archived payload as eviction sees it. */
export interface HeldPayload {
  sourceId: string;
  hash: string;
  tier: RawTier;
  /** When it was last fetched: the time windows are measured against. */
  lastSeenAt: number;
  bytesStored: number;
  /** Pinned, read by its source's latest publication, or the base of a delta patch still held. */
  protected: boolean;
  /**
   * False when its blob lies in another ingest process's archive: it still
   * counts among its source's payloads, but neither against this archive's
   * cap nor as one to evict here. Default true.
   */
  local?: boolean;
}

export interface EvictionPolicy {
  now: number;
  /** Every distinct payload of a source is kept this long. */
  hotHours: number;
  /** Beyond the hot window, one payload per hour is kept this long. */
  thinDays: { situation: number; observation: number };
  /** Total bytes the archive may hold; 0 = no cap. */
  maxBytes: number;
}

export interface EvictionPlan {
  evict: HeldPayload[];
  /**
   * The cap rung that was needed: 0 none, 1 shortened thinned windows,
   * 2 thinned further, 3 cut into the hot window.
   */
  rung: 0 | 1 | 2 | 3;
  /** Sources that lost payloads from their hot window (rung 3). */
  hotEvicted: string[];
}

/** Payloads every source keeps however old: its newest distinct few. */
const ALWAYS_NEWEST = 3;

interface Rules {
  thinDays: { situation: number; observation: number };
  /** One payload kept per bucket of this size in the thinned window. */
  bucketMs: number;
}

/**
 * What the tiers keep under `rules`, before the cap: per source, the newest
 * three and every protected payload always; a `hot` payload for the hot
 * window; a `reference` payload only among its source's newest three; a
 * situation or observation payload for the hot window, then the newest of
 * each bucket for its tier's thinned window.
 */
function keepByTiers(
  bySource: ReadonlyMap<string, readonly HeldPayload[]>,
  policy: EvictionPolicy,
  rules: Rules,
) {
  const keep = new Set<HeldPayload>();
  const hot = policy.hotHours * HOUR_MS;
  for (const list of bySource.values()) {
    const buckets = new Set<string>();
    list.forEach((r, i) => {
      const age = policy.now - r.lastSeenAt;
      if (i < ALWAYS_NEWEST || r.protected) {
        keep.add(r);
        return;
      }
      if (r.tier === "reference") return;
      if (age <= hot) {
        keep.add(r);
        return;
      }
      if (r.tier === "hot") return;
      if (age > rules.thinDays[r.tier] * DAY_MS) return;
      const bucket = `${r.tier}:${Math.floor(r.lastSeenAt / rules.bucketMs)}`;
      if (!buckets.has(bucket)) {
        buckets.add(bucket);
        keep.add(r);
      }
    });
  }
  return keep;
}

/** Each source's payloads, newest first. */
function newestFirstBySource(rows: readonly HeldPayload[]) {
  const bySource = new Map<string, HeldPayload[]>();
  for (const r of rows) {
    const list = bySource.get(r.sourceId);
    if (list) list.push(r);
    else bySource.set(r.sourceId, [r]);
  }
  for (const list of bySource.values()) list.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  return bySource;
}

const bytes = (rows: Iterable<HeldPayload>) => {
  let n = 0;
  for (const r of rows) n += r.bytesStored;
  return n;
};

/**
 * Which payloads to evict. First the tiers' own windows; then, while the
 * archive is still over the cap, the ladder — each rung only while needed,
 * never below a source's newest three or a protected payload:
 *  1. shorten the thinned windows a day at a time, observation feeds before
 *     situation feeds, down to one day past the hot window;
 *  2. thin the thinned windows further, to one payload per 6 hours, then
 *     per day, then drop what is left of them, oldest first;
 *  3. cut into the hot window, oldest first, observation feeds first — the
 *     only rung that loses replayable recent history, so the sources that
 *     lost a hot-window payload are reported.
 */
export function planEviction(rows: readonly HeldPayload[], policy: EvictionPolicy): EvictionPlan {
  const rules: Rules = { thinDays: { ...policy.thinDays }, bucketMs: HOUR_MS };
  const bySource = newestFirstBySource(rows);
  const local = (r: HeldPayload) => r.local !== false;
  let keep = keepByTiers(bySource, policy, rules);
  const over = () => policy.maxBytes > 0 && bytes([...keep].filter(local)) > policy.maxBytes;
  let rung: EvictionPlan["rung"] = 0;

  // The thinned windows count from now, like the hot window: the shortest keeps
  // one day of thinned payloads beyond the hot window.
  const shortest = Math.ceil(policy.hotHours / 24) + 1;
  for (const tier of ["observation", "situation"] as const) {
    while (over() && rules.thinDays[tier] > shortest) {
      rung = 1;
      rules.thinDays[tier] -= 1;
      keep = keepByTiers(bySource, policy, rules);
    }
  }
  for (const bucketMs of [6 * HOUR_MS, DAY_MS]) {
    if (!over()) break;
    rung = 2;
    rules.bucketMs = bucketMs;
    keep = keepByTiers(bySource, policy, rules);
  }
  const hotEvicted = new Set<string>();
  if (over()) {
    const untouchable = new Set<HeldPayload>();
    for (const list of bySource.values()) {
      for (const r of list.slice(0, ALWAYS_NEWEST)) untouchable.add(r);
    }
    const inHot = (r: HeldPayload) => policy.now - r.lastSeenAt <= policy.hotHours * HOUR_MS;
    const order = { observation: 0, hot: 1, situation: 2, reference: 3 };
    // What the thinned windows still keep goes first, then the hot windows.
    const candidates = [...keep]
      .filter((r) => local(r) && !r.protected && !untouchable.has(r))
      .sort(
        (a, b) =>
          Number(inHot(a)) - Number(inHot(b)) ||
          order[a.tier] - order[b.tier] ||
          a.lastSeenAt - b.lastSeenAt,
      );
    let total = bytes([...keep].filter(local));
    for (const r of candidates) {
      if (total <= policy.maxBytes) break;
      keep.delete(r);
      total -= r.bytesStored;
      if (inHot(r)) {
        rung = 3;
        hotEvicted.add(r.sourceId);
      }
    }
  }
  return {
    evict: rows.filter((r) => local(r) && !keep.has(r)),
    rung,
    hotEvicted: [...hotEvicted].sort(),
  };
}

/** The eviction policy from the environment (`OPENCONDITIONS_RAW_*`). */
export function evictionPolicyFromEnv(
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): EvictionPolicy {
  const read = (key: string, fallback: number) => {
    const raw = env[key];
    const n = raw == null || raw === "" ? Number.NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    now: now.getTime(),
    hotHours: read("OPENCONDITIONS_RAW_HOT_HOURS", 48),
    thinDays: {
      situation: read("OPENCONDITIONS_RAW_THIN_DAYS_SITUATION", 14),
      observation: read("OPENCONDITIONS_RAW_THIN_DAYS_OBSERVATION", 7),
    },
    maxBytes: read("OPENCONDITIONS_RAW_MAX_BYTES", 10 * 1024 ** 3),
  };
}

export interface EvictionResult extends EvictionPlan {
  /** Index rows of payloads evicted longer ago than the history window, removed. */
  purged: number;
}

async function heldForEviction(
  sql: postgres.Sql,
  dir: string,
  policy: EvictionPolicy,
): Promise<HeldPayload[]> {
  const here = await heldBlobs(dir);
  // Only local blobs can be evicted or count against the cap. History is shared.
  if (here.size === 0) return [];

  const rows = await sql<
    {
      source_id: string;
      hash: string;
      url_key: string;
      tier: RawTier;
      last_seen_at: Date;
      bytes_stored: string;
      storage_key: string;
      pinned: boolean;
      is_base: boolean;
    }[]
  >`
    SELECT p.source_id, p.hash, p.url_key, p.tier, p.last_seen_at, p.bytes_stored, p.storage_key,
           p.pinned_reason IS NOT NULL AS pinned,
           EXISTS (SELECT 1 FROM conditions.raw_payload d
                    WHERE d.source_id = p.source_id AND d.base_hash = p.hash
                      AND d.evicted_at IS NULL) AS is_base
      FROM conditions.raw_payload p
     WHERE p.evicted_at IS NULL`;
  // The payloads what is live now was read from: those of each source's
  // latest published poll. A history row names its poll's payload too, but
  // history is what the tiers' windows thin; only the live state is kept
  // whatever its age.
  const sources = [...new Set(rows.map((r) => r.source_id))];
  const published = await sql<{ source: string; hash: string }[]>`
    SELECT s.source, unnest(a.payload_hashes) AS hash
      FROM unnest(${sources}::text[]) AS s(source)
     CROSS JOIN LATERAL (
       SELECT payload_hashes FROM conditions.source_poll_attempt
        WHERE source = s.source AND published AND payload_hashes IS NOT NULL
        ORDER BY attempted_at DESC LIMIT 1) a`;
  const live = new Set(published.map((r) => `${r.source}\n${r.hash}`));
  // A poll also reads what it holds from earlier ones: a site table, a role
  // not due, a URL that failed. That is the newest payload of each URL a
  // source fetched: a site table's however long ago, since it may answer
  // unchanged for weeks; a feed's while within its tier's thinned window, so
  // a URL no longer asked (a date in its path) lets its payload go. A `hot`
  // payload is not kept past its window for this.
  const newestOfUrl = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const key = `${r.source_id}\n${r.url_key}`;
    const newest = newestOfUrl.get(key);
    if (!newest || r.last_seen_at > newest.last_seen_at) newestOfUrl.set(key, r);
  }
  for (const r of newestOfUrl.values()) {
    const age = policy.now - r.last_seen_at.getTime();
    if (
      r.tier === "reference" ||
      ((r.tier === "situation" || r.tier === "observation") &&
        age <= policy.thinDays[r.tier] * DAY_MS)
    ) {
      live.add(`${r.source_id}\n${r.hash}`);
    }
  }
  return rows.map((r) => ({
    sourceId: r.source_id,
    hash: r.hash,
    tier: r.tier,
    lastSeenAt: r.last_seen_at.getTime(),
    bytesStored: Number(r.bytes_stored),
    protected: r.pinned || r.is_base || live.has(`${r.source_id}\n${r.hash}`),
    local: here.has(r.storage_key),
  }));
}

/**
 * Applies the eviction plan to the archive: deletes each evicted blob and
 * marks its index row `evicted_at` (the row stays, so a record's raw
 * reference still names what it was read from), warns on the sources that
 * lost hot-window payloads, and removes the index rows of payloads evicted
 * more than `historyDays` ago. A payload fetched again since the plan was
 * made is kept; `evict` lists what was evicted. `dryRun` only plans.
 *
 * Only the blobs in `dir` are evicted, and only their bytes count against
 * the cap, whichever source they are of: where a second ingest process
 * archives its feeds' payloads in its own directory, each evicts what lies
 * in its own, so a feed moved from one to the other has the payloads it left
 * behind evicted by the process that holds them. Every source's payloads are
 * planned together wherever they lie, so its newest stay its newest and the
 * windows fall where they would in one archive. A row is evicted only while
 * its blob, under the row's lock, is in `dir`: two processes never evict one
 * payload, nor one whose blob is another's.
 */
export async function evictRawPayloads(
  sql: postgres.Sql,
  opts: { dir: string; policy: EvictionPolicy; historyDays: number; dryRun?: boolean },
): Promise<EvictionResult> {
  const held = await heldForEviction(sql, opts.dir, opts.policy);
  const plan = planEviction(held, opts.policy);
  if (opts.dryRun) return { ...plan, purged: 0 };

  const at = new Date(opts.policy.now);
  const evicted: HeldPayload[] = [];
  for (const r of plan.evict) {
    // The row stays locked until its blob is gone, so a poll fetching the
    // payload meanwhile waits and then archives it afresh. One fetched since
    // the plan was made is kept.
    const done = await sql.begin(async (tx) => {
      const [row] = await tx<{ storage_key: string }[]>`
        SELECT storage_key FROM conditions.raw_payload
         WHERE source_id = ${r.sourceId} AND hash = ${r.hash} AND evicted_at IS NULL
           AND pinned_reason IS NULL
           AND date_trunc('milliseconds', last_seen_at) <= ${new Date(r.lastSeenAt)}
           FOR UPDATE`;
      // Archived afresh by another process since the listing, its blob is that one's.
      if (!row || !(await exists(join(opts.dir, row.storage_key)))) return false;
      await tx`
        UPDATE conditions.raw_payload SET evicted_at = ${at}
         WHERE source_id = ${r.sourceId} AND hash = ${r.hash}`;
      await rm(join(opts.dir, row.storage_key), { force: true });
      return true;
    });
    if (done) evicted.push(r);
  }
  const hotEvicted = [
    ...new Set(
      evicted
        .filter(
          (r) =>
            r.tier !== "reference" &&
            opts.policy.now - r.lastSeenAt <= opts.policy.hotHours * HOUR_MS,
        )
        .map((r) => r.sourceId),
    ),
  ].sort();
  if (hotEvicted.length > 0) {
    coreLog.warn(`[raw] over the cap: hot-window payloads evicted for ${hotEvicted.join(", ")}`);
    await sql.begin(
      (tx) => tx`
      UPDATE conditions.source_status SET raw_hot_evicted_at = ${at}
       WHERE source = ANY(${hotEvicted})`,
    );
  }
  const purged = await sql.begin(
    (tx) => tx`
    DELETE FROM conditions.raw_payload
     WHERE evicted_at < ${new Date(opts.policy.now - opts.historyDays * DAY_MS)}`,
  );
  return { ...plan, evict: evicted, hotEvicted, purged: purged.count };
}

export interface ForgetResult {
  /** The payloads marked evicted (or, on a dry run, to be), by source. */
  forgotten: Map<string, number>;
  /** The sources left, as a live heavy process polls them. */
  left: string[];
}

/**
 * Marks evicted the held payloads whose blob is not in `dir`, of `sources`
 * (all with none): the hand-over of an archive no process holds any more,
 * a retired heavy process's removed volume. Run in the primary, with its own
 * directory. A source assigned to a heavy process whose lease runs is left, as
 * its blobs lie in that process's archive, and no heavy process takes the role
 * up until the transaction ends. Each row is
 * locked and its blob looked for once more before it is marked, so one a
 * poll archived here since the listing stays. `apply` false only counts.
 */
export async function forgetMissingPayloads(
  sql: postgres.Sql,
  opts: { dir: string; sources?: readonly string[]; apply: boolean; now: Date },
): Promise<ForgetResult> {
  const here = await heldBlobs(opts.dir);
  const only = opts.sources && opts.sources.length > 0 ? [...opts.sources] : undefined;
  const rows = await sql<{ source_id: string; hash: string; storage_key: string }[]>`
    SELECT source_id, hash, storage_key FROM conditions.raw_payload
     WHERE evicted_at IS NULL
       ${only ? sql`AND source_id = ANY(${only}::text[])` : sql``}`;
  const missing = rows.filter((r) => !here.has(r.storage_key));
  return sql.begin(async (tx) => {
    await tx`SELECT 1 FROM conditions.ingest_role_lease WHERE role = 'heavy' FOR UPDATE`;
    const heavy = (await readRoleHolders(tx)).get("heavy");
    const assigned = await tx<{ source_id: string }[]>`
      SELECT source_id FROM conditions.source_approval
       WHERE delegated AND source_id = ANY(${missing.map((r) => r.source_id)}::text[])`;
    const left = new Set(heavy?.live ? assigned.map((r) => r.source_id) : []);
    const forgotten = new Map<string, number>();
    for (const r of missing) {
      if (left.has(r.source_id)) continue;
      const [row] = await tx<{ storage_key: string }[]>`
        SELECT storage_key FROM conditions.raw_payload
         WHERE source_id = ${r.source_id} AND hash = ${r.hash} AND evicted_at IS NULL
           FOR UPDATE`;
      if (!row || (await exists(join(opts.dir, row.storage_key)))) continue;
      if (opts.apply) {
        await tx`
          UPDATE conditions.raw_payload SET evicted_at = ${opts.now}
           WHERE source_id = ${r.source_id} AND hash = ${r.hash}`;
      }
      forgotten.set(r.source_id, (forgotten.get(r.source_id) ?? 0) + 1);
    }
    return { forgotten, left: [...left].sort() };
  });
}

/** The storage keys of the blobs under `dir`; none when it does not exist yet. */
async function heldBlobs(dir: string): Promise<Set<string>> {
  try {
    const files = await readdir(dir, { recursive: true });
    return new Set(files.filter((f) => f.endsWith(".zst")).map((f) => f.split(sep).join("/")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw err;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}
