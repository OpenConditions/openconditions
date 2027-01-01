import { CROWD_SOURCE_ID, type SourceExit } from "@openconditions/core";
import {
  type Erasures,
  EVERY_SOURCE,
  REVISIONED_CLASSES,
  type RevisionedClass,
  standingErasures,
} from "@openconditions/core/server";
import type postgres from "postgres";
import { insertInto } from "./bulk.js";
import {
  ERASURE_REASON,
  EVENT_COLUMNS,
  endOf,
  eventOf,
  type RecordChange,
  type RecordEvent,
} from "./record-events.js";

type Tx = postgres.TransactionSql;

export { CROWD_SOURCE_ID };

/** What a transaction read of a source under its lock, before it first changed it. */
interface SourceState {
  /** The version its changes carry: the source's next. */
  version: number;
  /** The journal fence once the source has taken its version in this transaction. */
  fence?: string;
  /** Events and erasures written so far, each numbered by itself. */
  events: number;
  erasures: number;
  /** The exits closed to the source, a copy among them while a peer speaks for it. */
  withheld: readonly SourceExit[];
  federateExtras: boolean;
  captured: readonly RevisionedClass[];
  eventsSince: Record<string, number>;
}

const idOf = (change: RecordChange) => change.after["id"] as string;

const isErasure = (change: RecordChange) =>
  (change.after["tombstone"] as { reason?: string } | undefined)?.reason === ERASURE_REASON;

/** The places among `rows`, each once and in order. */
const placesOf = (rows: readonly { position: string }[]): number[] =>
  [...new Set(rows.map((row) => Number(row.position)))].sort((a, b) => a - b);

/**
 * One transaction's publication of the sources it writes. It holds their
 * advisory locks from before the transaction decides anything on what they
 * stored, gives every visible change of a source the same version, and places
 * the source's events in it. Every function that changes a row a reader can
 * see takes one, and only {@link openSourcePublication} makes one, so a write
 * without the lock or the version does not compile.
 *
 * A source's version is taken by its first write that changes a row
 * ({@link write}); a transaction that changes nothing visible leaves it. A
 * rollback gives it back, and the next transaction takes it anew.
 */
export class SourcePublication {
  readonly #sources = new Map<string, SourceState | undefined>();
  #erasures: Promise<Erasures> | undefined;
  /**
   * Whether another record refers, or an event says it did, to what this
   * transaction erases. Who erases without having looked leaves it at yes.
   */
  referred = true;

  private constructor(
    /** The publishing transaction. */
    readonly tx: Tx,
  ) {}

  /** See {@link openSourcePublication}. */
  static async open(tx: Tx, sourceIds: readonly string[]): Promise<SourcePublication> {
    if (sourceIds.length === 0) throw new TypeError("a publication names its sources");
    if (opened.has(tx)) throw new Error("the transaction already has a publication");
    const publication = new SourcePublication(tx);
    opened.add(tx);
    await publication.#lock(sourceIds);
    return publication;
  }

  async #lock(sourceIds: readonly string[]): Promise<void> {
    // By the locks' own keys, so two sources sharing one are locked in one
    // order whoever names them, and the crowd's last.
    await this.tx`
      SELECT pg_advisory_xact_lock(s.key) FROM (
        SELECT hashtext(u.id) AS key FROM unnest(${sourceIds as string[]}::text[]) AS u(id)
         GROUP BY 1 ORDER BY hashtext(u.id) = hashtext(${CROWD_SOURCE_ID}), 1) s`;
    for (const id of sourceIds) this.#sources.set(id, undefined);
  }

  /**
   * Adds the crowd to a transaction that finds it has to move crowd reports.
   * Its lock is the last any transaction takes, so taking it late never
   * waits in a cycle; every other source is named at the start.
   */
  async includeCrowd(): Promise<void> {
    if (!this.#sources.has(CROWD_SOURCE_ID)) await this.#lock([CROWD_SOURCE_ID]);
  }

  /**
   * What the operator erased, which decides what this transaction may store. An
   * erasure takes the locks this publication holds, so none that concerns its
   * sources comes in between.
   */
  erasures(): Promise<Erasures> {
    this.#erasures ??= standingErasures(this.tx);
    return this.#erasures;
  }

  async #state(sourceId: string): Promise<SourceState> {
    const held = this.#sources.get(sourceId);
    if (held !== undefined) return held;
    if (!this.#sources.has(sourceId)) {
      throw new Error(`source ${sourceId} is not part of this publication`);
    }
    // Activation takes the exclusive side before changing the capture set.
    // Wait in a separate statement so the following snapshot sees that commit.
    await this.tx`SELECT pg_advisory_xact_lock_shared(hashtext('event_publication'), 0)`;
    const [row] = await this.tx<
      {
        version: string;
        events_since: Record<string, number>;
        withheld: SourceExit[];
        own: boolean;
        extras_federate: boolean;
        captured: RevisionedClass[];
      }[]
    >`
      SELECT COALESCE(p.version, 0) + 1 AS version,
             COALESCE(p.events_since, '{}'::jsonb) AS events_since,
             COALESCE(s.withheld, '{}') AS withheld, conditions.source_is_own(q.id) AS own,
             COALESCE(s.extras_federate, false) AS extras_federate,
             ARRAY(SELECT DISTINCT e.record_class FROM conditions.event_publication e
                    WHERE e.source_id IN (${EVERY_SOURCE}, q.id)) AS captured
        FROM (SELECT ${sourceId}::text AS id) q
        LEFT JOIN conditions.source_publication p ON p.source_id = q.id
        LEFT JOIN conditions.source s ON s.id = q.id`;
    if (row === undefined) throw new Error(`source ${sourceId} has no publication state`);
    const state: SourceState = {
      version: Number(row.version),
      events: 0,
      erasures: 0,
      withheld: row.own ? row.withheld : [...row.withheld, "copy"],
      federateExtras: row.extras_federate,
      captured: row.captured,
      eventsSince: row.events_since,
    };
    this.#sources.set(sourceId, state);
    return state;
  }

  async #take(sourceId: string, state: SourceState): Promise<string> {
    if (state.fence !== undefined) return state.fence;
    const since = Object.fromEntries(
      state.captured.map((cls) => [cls, state.eventsSince[cls] ?? state.version]),
    );
    // Take the journal fence under the source lock, once for this version.
    // The writer's xid keeps the scan behind any uncommitted entry. It may
    // have been allocated before the previous writer's, so also include the
    // last completed xid of this snapshot (xmax - 1). That bound cannot go
    // backwards, even if the previous entries have been pruned or erased.
    // Equal fences are ordered by seq, assigned in ordinal order under the lock.
    const [taken] = await this.tx<{ fence: string }[]>`
      INSERT INTO conditions.source_publication AS p (source_id, version, withheld, events_since)
      VALUES (${sourceId}, ${state.version}, ${state.withheld.includes("copy")}, ${this.tx.json(since)})
      ON CONFLICT (source_id) DO UPDATE
        SET version = excluded.version, events_since = excluded.events_since
        WHERE p.version = excluded.version - 1
      RETURNING GREATEST(pg_current_xact_id(),
        (pg_snapshot_xmax(pg_current_snapshot())::text::numeric - 1)::text::xid8)::text AS fence`;
    if (taken === undefined) {
      throw new Error(`source ${sourceId} was published outside its lock`);
    }
    state.fence = taken.fence;
    return taken.fence;
  }

  /**
   * Runs a statement that stamps the rows it changes with the version it is
   * given, and takes that version for the source when it changed any.
   */
  async write<T extends { count: number }>(
    sourceId: string,
    statement: (version: number) => Promise<T>,
  ): Promise<T> {
    const state = await this.#state(sourceId);
    const result = await statement(state.version);
    if (result.count > 0) await this.#take(sourceId, state);
    return result;
  }

  /**
   * Notes that rows of the source last changed up to version `through` are
   * gone: how they ended can no longer be told to a reader that had not read
   * that far. They were over already, so nothing visible changes.
   */
  async forget(sourceId: string, through: number): Promise<void> {
    await this.#state(sourceId);
    await this.tx`
      UPDATE conditions.source_publication
         SET repair_floor = ${through}
       WHERE source_id = ${sourceId} AND repair_floor < ${through}`;
  }

  /**
   * Takes a version whose changes the stored rows do not show one by one: rows
   * that still stood were deleted, or the source's rights changed. A reader
   * that had not read that far compares everything the source has.
   */
  async reset(sourceId: string): Promise<void> {
    const state = await this.#state(sourceId);
    await this.#take(sourceId, state);
    await this.forget(sourceId, state.version);
  }

  /**
   * Journals changes of the source's records, each as the event it is to a
   * reader: a record nobody could see before is created, one nobody can see
   * after is deleted, any other is updated, and one nobody could see either
   * way has none. Of a class the operator does not publish, only the end of a
   * record told of earlier is journalled.
   */
  async journal(
    sourceId: string,
    cls: RevisionedClass,
    changes: readonly RecordChange[],
  ): Promise<number> {
    if (changes.length === 0) return 0;
    const state = await this.#state(sourceId);
    const events = changes.flatMap((change) => eventOf(cls, change, state) ?? []);
    const told = state.captured.includes(cls) ? events : await this.#journalled(cls, events);
    await this.#append(sourceId, state, cls, told);
    return told.length;
  }

  /**
   * Journals the end of records of the source whose rights are gone, to those
   * who may still hold a copy: a delete is told though the record had ended,
   * or its source is withheld now. A record nobody ever held has none. An
   * erased record is told by its place alone ({@link eraseRecords}).
   */
  async retract(
    sourceId: string,
    cls: RevisionedClass,
    changes: readonly RecordChange[],
  ): Promise<number> {
    if (changes.length === 0) return 0;
    const state = await this.#state(sourceId);
    const [erased, ended] = [changes.filter(isErasure), changes.filter((c) => !isErasure(c))];
    const gone = await this.eraseRecords(sourceId, cls, erased.map(idOf));
    if (ended.length === 0) return gone;
    const rows = await this.tx.unsafe<{ id: string }[]>(
      `SELECT r.id FROM conditions.${cls} r
        WHERE r.id = ANY($1::text[])
          AND conditions.federation_is_own(r.record, r.access_mode)
          AND conditions.federation_was_shared('${cls}', r.id, r.created_at, r.source_id)`,
      [ended.map(idOf)],
    );
    const shared = new Set(rows.map((r) => r.id));
    const events = ended
      .filter((change) => shared.has(idOf(change)))
      .map((change) => endOf(cls, change, state));
    await this.#append(sourceId, state, cls, events);
    return gone + events.length;
  }

  /**
   * Publishes that records of the source are erased, each by every place it was
   * told at and never by its id, and removes all the journal says of them,
   * their ends included. Who was given a record knows it by its place; to
   * anyone else a place says nothing, so nobody has to be proved a holder and
   * nobody who may be one is left out. The public journal says so only of what
   * it may have told of itself, its entries gone since or not.
   */
  async eraseRecords(
    sourceId: string,
    cls: RevisionedClass,
    ids: readonly string[],
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const state = await this.#state(sourceId);
    const standing = await this.tx.unsafe<{ position: string; told: boolean }[]>(
      `SELECT r.position::text AS position,
              conditions.federation_was_shared('${cls}', r.id, r.created_at, r.source_id) AS told
         FROM conditions.${cls} r
        WHERE r.source_id = $2 AND r.id = ANY($1::text[]) AND conditions.federation_is_own(r.record, r.access_mode)`,
      [ids as string[], sourceId],
    );
    // Match retention's lock order before removing old entries.
    await this
      .tx`SELECT 1 FROM conditions.source_publication WHERE source_id=${sourceId} FOR NO KEY UPDATE`;
    const entries = await this.tx<{ position: string }[]>`
      DELETE FROM conditions.federation_outbox
       WHERE source_id = ${sourceId} AND record_class = ${cls} AND record_id = ANY(${ids as string[]}::text[])
      RETURNING position::text AS position`;
    const told = placesOf([...standing.filter((row) => row.told), ...entries]);
    const places = placesOf([...standing, ...entries]);
    if (places.length === 0) return 0;
    await this.erasePositions(sourceId, cls, places);
    const fence = await this.#take(sourceId, state);
    await this.tx`
      INSERT INTO conditions.federation_outbox
        (source_id, version, ordinal, operation, record_class, position, txid)
      SELECT ${sourceId}, ${state.version}, ${state.events} + e.ordinal, 'erase', ${cls}, e.position, ${fence}::xid8
        FROM unnest(${told}::bigint[]) WITH ORDINALITY AS e(position, ordinal)
       ORDER BY e.ordinal`;
    state.events += told.length;
    return places.length;
  }

  /** Position controls are independent of event publication. Readings never enter the journal. */
  async erasePositions(
    sourceId: string,
    cls: RevisionedClass | "observation",
    places: number[],
  ): Promise<void> {
    if (places.length === 0) return;
    const state = await this.#state(sourceId);
    await this.#take(sourceId, state);
    await this.tx`
      INSERT INTO conditions.federation_erasure (source_id, version, ordinal, record_class, position, referred)
      SELECT ${sourceId}, ${state.version}, ${state.erasures} + e.ordinal, ${cls}, e.position, ${this.referred}
        FROM unnest(${places}::bigint[]) WITH ORDINALITY AS e(position, ordinal)`;
    state.erasures += places.length;
  }

  /** The ends among `events` of records the journal still tells of. */
  async #journalled(cls: RevisionedClass, events: readonly RecordEvent[]): Promise<RecordEvent[]> {
    const ends = events.filter((e) => e.operation === "delete");
    if (ends.length === 0) return [];
    const rows = await this.tx<{ record_id: string }[]>`
      SELECT DISTINCT record_id FROM conditions.federation_outbox
       WHERE record_class = ${cls} AND record_id = ANY(${ends.map((e) => e.record_id)}::text[])`;
    const held = new Set(rows.map((r) => r.record_id));
    return ends.filter((e) => held.has(e.record_id));
  }

  async #append(
    sourceId: string,
    state: SourceState,
    cls: RevisionedClass,
    events: readonly RecordEvent[],
  ): Promise<void> {
    if (events.length === 0) return;
    const fence = await this.#take(sourceId, state);
    const rows = await this.tx.unsafe<{ id: string; position: string }[]>(
      `SELECT r.id, r.position::text AS position FROM conditions.${cls} r WHERE r.id = ANY($1::text[])`,
      [events.map((e) => e.record_id)],
    );
    const positions = new Map(rows.map((row) => [row.id, Number(row.position)]));
    await insertInto(
      this.tx,
      "federation_outbox",
      EVENT_COLUMNS,
      events.map((event) => ({
        ...event,
        txid: fence,
        source_id: sourceId,
        version: state.version,
        ordinal: ++state.events,
        position: positions.get(event.record_id),
        record_class: cls,
      })),
      { orderBy: "ordinal" },
    );
  }
}

/** The transactions that have a publication: a second one would take a second version. */
const opened = new WeakSet<Tx>();

/**
 * Opens the publication of `sourceIds` in the transaction `tx`: takes their
 * advisory locks, in one order for every caller and the crowd's last, so two
 * publications of overlapping sources wait for each other and never in a
 * cycle. Called before the transaction reads anything it decides on: what a
 * waiting transaction read before the lock may be history by the time it has it.
 */
export function openSourcePublication(
  tx: Tx,
  sourceIds: readonly string[],
): Promise<SourcePublication> {
  return SourcePublication.open(tx, sourceIds);
}

/** Runs `work` in a transaction of its own that publishes `sourceIds`. */
export function publishSources<T>(
  sql: postgres.Sql,
  sourceIds: readonly string[],
  work: (publication: SourcePublication) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => work(await openSourcePublication(tx, sourceIds))) as Promise<T>;
}

const EVENT_CLASSES = "OPENCONDITIONS_EVENT_CLASSES";

/** A record class that has events: of one source, or of every one (`*`). */
export interface EventPublication {
  recordClass: RevisionedClass;
  sourceId: string;
}

/**
 * The record classes that have events: `OPENCONDITIONS_EVENT_CLASSES`, a
 * comma-separated list of `situation`, `feature` and `offer`, or `none`;
 * situations when it is unset. A class followed by a source (`feature:de-parking`)
 * has events of that source alone. A source publishes one product, so this
 * decides it for the product too. An unknown class throws: the ingest service
 * reads it at boot.
 */
export function eventClassesFromEnv(env: NodeJS.ProcessEnv = process.env): EventPublication[] {
  const raw = env[EVENT_CLASSES]?.trim() ?? "";
  if (raw === "") return [{ recordClass: "situation", sourceId: EVERY_SOURCE }];
  if (raw === "none") return [];
  const named = [...new Set(raw.split(",").map((entry) => entry.trim()))].map((entry) => {
    const [, name, sourceId = EVERY_SOURCE] = /^([^:]*)(?::(.+))?$/.exec(entry) ?? [];
    const recordClass = REVISIONED_CLASSES.find((cls) => cls === name);
    if (recordClass === undefined) {
      throw new Error(
        `${EVENT_CLASSES}: "${raw}" is not "none" or a list of ${REVISIONED_CLASSES.join(", ")}, each alone or as <class>:<source>`,
      );
    }
    return { recordClass, sourceId };
  });
  return named;
}

/** Makes what has events that of `published`, as the operator configured it. */
export async function syncEventPublication(
  sql: postgres.Sql,
  published: readonly (EventPublication | RevisionedClass)[],
): Promise<void> {
  const rows = published.map((p) =>
    typeof p === "string" ? { recordClass: p, sourceId: EVERY_SOURCE } : p,
  );
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('event_publication'), 0)`;
    const wanted = tx`
      SELECT w.record_class, w.source_id
        FROM unnest(${rows.map((r) => r.recordClass)}::text[], ${rows.map((r) => r.sourceId)}::text[])
          AS w(record_class, source_id)`;
    await tx`
      DELETE FROM conditions.event_publication
       WHERE (record_class, source_id) NOT IN (${wanted})`;
    await tx`
      INSERT INTO conditions.event_publication (record_class, source_id) ${wanted}
      ON CONFLICT DO NOTHING`;
    // A reactivated class starts with the next publication, even when the
    // intervening silence lasted through both configuration changes.
    await tx`
      WITH coverage AS (
        SELECT p.source_id, COALESCE((
          SELECT jsonb_object_agg(e.record_class,
                   COALESCE((p.events_since ->> e.record_class)::bigint, p.version + 1))
            FROM conditions.event_publication e WHERE e.source_id IN ('*', p.source_id)
        ), '{}'::jsonb) AS since
        FROM conditions.source_publication p
      )
      UPDATE conditions.source_publication p
         SET events_since = c.since, event_generation = p.event_generation + 1
        FROM coverage c WHERE p.source_id = c.source_id AND p.events_since <> c.since`;
  });
}
