import { type CatalogFeed, readRawPayload } from "@openconditions/ingest-framework";
import { contentHash } from "@openconditions/model";
import type { MapMatchClient } from "@openconditions/openlr";
import { RAW_SOURCES, RAW_UNARCHIVED } from "@openconditions/storage";
import type postgres from "postgres";
import { slotOf } from "../domains.js";
import { decode, sha256 } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import { stampAttribution } from "../pipeline/publish.js";
import { replayInput, unsupportedReplay } from "../pipeline/replay-input.js";
import { resolveOpenLr } from "../pipeline/resolve.js";
import { RETIRED_RAW } from "../raw/keeping.js";
import { rawTierFor } from "../raw/tiers.js";

/** What one archived poll reads as now, against what it stored then. */
interface ReplayedPoll {
  attemptId: number;
  attemptedAt: string;
  /** Hashes of the poll's payloads the archive no longer holds; the poll is then not diffed. */
  unavailable: string[];
  /** A non-comparable poll gives a reason and no conclusions. */
  reason?: string;
  /** Situations the current parser drafts exactly as stored. */
  same: number;
  /** Situations it drafts with different content. */
  changed: string[];
  /** Situations it drafts that the poll did not store. */
  created: string[];
  /** Situations the poll stored that it no longer drafts. */
  gone: string[];
  /** Situations it drafted that OpenLR resolution could not place. */
  unplaced: string[];
}

export interface ReplayReport {
  polls: ReplayedPoll[];
}

/**
 * Re-parses the archived payloads of each published poll of `feed` since
 * `from` with the current parser, and compares the drafts with the
 * situations that poll left stored: what the source's live set was when the
 * poll finished, by content hash. Lists a poll without a comparison when
 * its original inputs cannot be reproduced. Writes nothing.
 */
export async function replayRaw(
  sql: postgres.Sql,
  opts: {
    feed: CatalogFeed;
    from: Date;
    to?: Date;
    dir: string;
    openlrClient?: MapMatchClient | null;
  },
): Promise<ReplayReport> {
  const { feed } = opts;
  if (slotOf(feed).kind !== "situations") {
    throw new Error(`${feed.id} is a measurements feed; replay covers situation feeds`);
  }
  const [forbidden] = await sql`
    SELECT 1 FROM ${sql.unsafe(RAW_SOURCES)} s WHERE s.id = ${feed.id} AND ${sql.unsafe(RAW_UNARCHIVED)}`;
  if (forbidden || !rawTierFor(feed, "feed"))
    throw new Error(`${feed.id}: no raw file of it is kept, so none is replayed`);
  // A revision is stamped with the writer's clock, as an attempt's start is;
  // `finished_at` is the database's. So the state a poll left is bounded by the
  // next attempt's start, never by its own finish. A tick skipped while the poll
  // still ran starts nothing.
  const attempts = await sql<
    {
      id: string;
      attempted_at: Date;
      until: Date | null;
      payload_hashes: string[] | null;
      replay: unknown;
      active_event_count: number | null;
    }[]
  >`
    SELECT id, attempted_at, until, payload_hashes, replay, active_event_count FROM (
      SELECT id, attempted_at, purpose, published, payload_hashes, replay, active_event_count,
             lead(attempted_at) OVER (ORDER BY attempted_at, id) AS until
        FROM conditions.source_poll_attempt
       WHERE source = ${feed.id} AND outcome <> 'skipped_overlap') a
     WHERE published AND purpose = 'poll'
       AND attempted_at >= ${opts.from} AND attempted_at <= ${opts.to ?? new Date()}
     ORDER BY attempted_at, id`;
  const polls: ReplayedPoll[] = [];
  const unsupported = unsupportedReplay(feed);
  for (const attempt of attempts) {
    const poll: ReplayedPoll = {
      attemptId: Number(attempt.id),
      attemptedAt: attempt.attempted_at.toISOString(),
      unavailable: [],
      same: 0,
      changed: [],
      created: [],
      gone: [],
      unplaced: [],
    };
    polls.push(poll);
    if (unsupported) {
      poll.reason = unsupported;
      continue;
    }
    const hashes = attempt.payload_hashes ?? [];
    let input: ReturnType<typeof replayInput>;
    try {
      input = replayInput(feed, attempt.attempted_at, hashes, attempt.replay);
    } catch {
      // The installed slot may now require facts the archive never held.
    }
    if (!input) {
      poll.reason = "incomplete or changed reader inputs";
      continue;
    }
    const blobs = await sql<{ hash: string; storage_key: string }[]>`
      SELECT hash, storage_key FROM conditions.raw_payload h
       WHERE source_id = ${feed.id} AND hash = ANY(${hashes}::text[]) AND evicted_at IS NULL
         AND NOT ${sql.unsafe(RETIRED_RAW)}
         AND NOT EXISTS (SELECT 1 FROM conditions.raw_purge p WHERE p.source_id = h.source_id
                          AND p.role = 'primary' AND p.through_attempt >= ${attempt.id}::bigint)`;
    const byHash = new Map(blobs.map((b) => [b.hash, b.storage_key]));
    poll.unavailable = hashes.filter((hash) => !byHash.has(hash));
    if (poll.unavailable.length) {
      poll.reason = "missing or evicted payloads";
      continue;
    }
    const buffers: Buffer[] = [];
    for (const hash of hashes) {
      const key = byHash.get(hash);
      const body = key && (await readRawPayload(opts.dir, key).catch(() => undefined));
      if (!body || sha256(body) !== hash) {
        poll.unavailable.push(hash);
        poll.reason = "unreadable or mismatched payload";
        break;
      }
      buffers.push(body);
    }
    if (poll.reason) continue;
    const parsed = await decode(importers(), { feed, mode: "full", ...input(buffers) }).catch(
      () => undefined,
    );
    if (
      !parsed ||
      parsed.output.truncated ||
      parsed.inspection?.repeated !== undefined ||
      parsed.output.qualification === "unqualified"
    ) {
      poll.reason = "reader refused or returned an incomplete snapshot";
      continue;
    }
    const { resolved, unlocatable, failed } = await resolveOpenLr(
      parsed.output.situations,
      opts.openlrClient ?? null,
    );
    if (failed > 0) {
      poll.reason = "OpenLR resolution failed";
      continue;
    }
    poll.unplaced = unlocatable;
    const drafts = new Map(
      resolved.map((d) => [
        String(d["id"]),
        contentHash(stampAttribution(d, feed, new Date(poll.attemptedAt))),
      ]),
    );

    // The source's live situations as the poll left them: each one's latest
    // revision recorded before the next attempt began, unless that is a tombstone.
    const stored = await sql<{ id: string; hash: string; tombstoned: boolean }[]>`
      SELECT DISTINCT ON (r.situation_id) r.snapshot ->> 'id' AS id,
             r.snapshot ->> 'contentHash' AS hash, r.snapshot ? 'tombstone' AS tombstoned
        FROM conditions.situation_revision r
        JOIN conditions.situation s ON s.id = r.situation_id
       WHERE s.source_id = ${feed.id}
         AND (${attempt.until}::timestamptz IS NULL OR r.recorded_at < ${attempt.until})
       ORDER BY r.situation_id, r.revision DESC`;
    const live = new Map(stored.filter((s) => !s.tombstoned).map((s) => [s.id, s.hash]));
    if (live.size !== attempt.active_event_count) {
      poll.reason = "incomplete revision history";
      continue;
    }
    for (const [id, hash] of drafts) {
      const was = live.get(id);
      if (was === undefined) poll.created.push(id);
      else if (was === hash) poll.same++;
      else poll.changed.push(id);
    }
    const unplaced = new Set(unlocatable);
    poll.gone = [...live.keys()].filter((id) => !drafts.has(id) && !unplaced.has(id));
    for (const list of [poll.changed, poll.created, poll.gone]) list.sort();
  }
  return { polls };
}
