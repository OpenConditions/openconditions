import { REVISIONED_CLASSES, type RevisionedClass } from "@openconditions/core/server";
import type postgres from "postgres";
import { isLockTimeout } from "./db-timeouts.js";
import { maintenanceBatchSize } from "./maintenance-batch.js";
import { publishSources, type SourcePublication } from "./publication.js";

export interface FederationReconcileOptions {
  /** Records scanned per transaction; default 500. */
  batchSize?: number;
  /** Stops the reconcile before its next batch. */
  signal?: AbortSignal;
  /** Called once the sources to reconcile are listed. */
  onStart?: (plan: { sources: string[] }) => void;
  /** Called after each committed batch, with the events journalled so far. */
  onBatch?: (progress: { source: string; journalled: number }) => void;
}

export interface FederationReconcileCounts {
  /** The sources whose rights differed from the ones the journal reflects, in id order. */
  sources: string[];
  /** Events journalled. */
  journalled: number;
  /** Of the sources, the ones the journal now reflects, in id order. */
  settled: string[];
}

interface JournalPage {
  /** The position of the last record scanned; none when the class is done. */
  next: number | undefined;
  journalled: number;
}

/**
 * Journals one page of a source's records of a class, in the order they were
 * inserted. `publish` creates each live record whose latest event is not a
 * change, as its capture would have; `retract` deletes each record a peer may
 * hold (`federation_was_shared`) and has not been told the end of, for the
 * reason it ended here or else `withdrawn`, at the revision it stays at.
 */
async function journalPage(
  publication: SourcePublication,
  source: string,
  cls: RevisionedClass,
  mode: "publish" | "retract",
  after: number,
  size: number,
): Promise<JournalPage> {
  const record = cls === "situation" ? "conditions.federation_situation_snapshot(r)" : "r.record";
  const rows = await publication.tx.unsafe<
    { position: string; record: Record<string, unknown>; last: string | null }[]
  >(
    `SELECT r.position::text AS position, ${record} AS record,
            (SELECT o.operation FROM conditions.federation_outbox o
              WHERE o.record_class = '${cls}' AND o.record_id = r.id
              ORDER BY o.seq DESC LIMIT 1) AS last
       FROM conditions.${cls} r
      WHERE r.source_id = $1 AND r.position > $2
        ${mode === "publish" ? "AND r.tombstoned_at IS NULL" : ""}
      ORDER BY r.position LIMIT $3`,
    [source, after, size],
  );
  const journalled =
    mode === "publish"
      ? await publication.journal(
          source,
          cls,
          rows
            .filter((r) => r.last === null || r.last === "delete")
            .map((r) => ({ before: undefined, after: r.record })),
        )
      : await publication.retract(
          source,
          cls,
          rows
            .filter((r) => r.last !== "delete")
            .map((r) => ({ before: r.record, after: r.record })),
        );
  const last = rows.at(-1);
  return {
    next: rows.length < size || last === undefined ? undefined : Number(last.position),
    journalled,
  };
}

/**
 * Brings what is published of each source up to its current `restricted`
 * flag. A source is reconciled when its flag differs from the one its
 * publication reflects (`source_publication.restricted`), because a catalogue
 * sync flipped it or an earlier reconcile did not finish, or when an earlier
 * reconcile journalled part of its records (`pending`): even if a flip back
 * since made the two agree again, those records are brought to the flag.
 * Toward the flag:
 *  - turned restricted, a delete is journalled for each record a peer may
 *    hold, so subscribers end their copies;
 *  - turned public, a create is journalled for each live record of the
 *    classes that have events.
 * Either way the source takes a version no earlier one can be compared with
 * ({@link SourcePublication.reset}): who may see its rows and readings changed
 * though none of them was written. An on-demand answer or a peer's record is
 * never journalled. A source never published has nothing to correct.
 *
 * Each source's records are journalled one page per transaction, so no poll
 * interleaves with a page. The first page marks the source pending; the
 * transaction of its last page records its flag and clears the mark. A
 * reconcile stopped or failed part-way resumes at the next call: a record
 * whose latest event already says what the flag asks is skipped, and a
 * settled source is not listed again. The flag is the one read at the
 * listing: a sync in between leaves the source to reconcile again.
 */
export async function reconcileFederation(
  sql: postgres.Sql,
  opts: FederationReconcileOptions = {},
): Promise<FederationReconcileCounts> {
  const size = maintenanceBatchSize(opts.batchSize);
  const flips = await sql<{ id: string; restricted: boolean }[]>`
    SELECT s.id, s.restricted
      FROM conditions.source s
      JOIN conditions.source_publication p ON p.source_id = s.id
     WHERE p.restricted <> s.restricted OR p.pending
     ORDER BY s.id`;
  const counts: FederationReconcileCounts = {
    sources: flips.map((f) => f.id),
    journalled: 0,
    settled: [],
  };
  opts.onStart?.({ sources: counts.sources });
  for (const { id, restricted } of flips) {
    let first = true;
    for (const cls of REVISIONED_CLASSES) {
      let after: number | undefined = 0;
      while (after !== undefined) {
        if (opts.signal?.aborted === true) return counts;
        const from: number = after;
        const page = await publishSources(sql, [id], async (publication) => {
          if (first) {
            await publication.reset(id);
            await publication.tx`
              UPDATE conditions.source_publication SET pending = true WHERE source_id = ${id}`;
          }
          const mode = restricted ? "retract" : "publish";
          const done = await journalPage(publication, id, cls, mode, from, size);
          if (done.next === undefined && cls === REVISIONED_CLASSES.at(-1)) {
            await publication.tx`
              UPDATE conditions.source_publication
                 SET restricted = ${restricted}, pending = false WHERE source_id = ${id}`;
            counts.settled.push(id);
          }
          return done;
        });
        first = false;
        counts.journalled += page.journalled;
        opts.onBatch?.({ source: id, journalled: counts.journalled });
        after = page.next;
      }
    }
  }
  return counts;
}

export interface FederationSeedOptions {
  /** Records scanned per transaction; default 500. */
  batchSize?: number;
  /** Stops the seed before its next batch. */
  signal?: AbortSignal;
}

/**
 * Journals what a reader of the events would otherwise never be told: a
 * record stored before its class had events, or whose events were pruned, is
 * in the journal only once it next changes, a long-lived one perhaps never.
 * Each live record whose latest event is not a change is journalled as a
 * create, exactly as its capture would be (the same rule as a source turned
 * public). Idempotent: a second run journals nothing new. Pages of one
 * source's records, one transaction each, as the reconcile; a source whose
 * lock stays held past `lock_timeout` (a long poll) is passed over and named
 * in `busy`, for a later run.
 */
export async function seedFederation(
  sql: postgres.Sql,
  opts: FederationSeedOptions = {},
): Promise<{ journalled: number; busy: string[] }> {
  const size = maintenanceBatchSize(opts.batchSize);
  const classes = await sql<{ record_class: RevisionedClass }[]>`
    SELECT record_class FROM conditions.event_publication ORDER BY record_class`;
  const result = { journalled: 0, busy: [] as string[] };
  const busy = new Set<string>();
  for (const { record_class: cls } of classes) {
    const sources = await sql.unsafe<{ source_id: string }[]>(
      `SELECT DISTINCT source_id FROM conditions.${cls} ORDER BY source_id`,
    );
    for (const { source_id: source } of sources) {
      let after: number | undefined = 0;
      try {
        while (after !== undefined) {
          if (opts.signal?.aborted === true) return result;
          const from: number = after;
          const page = await publishSources(sql, [source], (publication) =>
            journalPage(publication, source, cls, "publish", from, size),
          );
          result.journalled += page.journalled;
          after = page.next;
        }
      } catch (err) {
        if (!isLockTimeout(err)) throw err;
        if (!busy.has(source)) result.busy.push(source);
        busy.add(source);
      }
    }
  }
  return result;
}
