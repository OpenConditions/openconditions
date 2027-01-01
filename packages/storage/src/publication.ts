import { type SourceExit, withheldFrom } from "@openconditions/core";
import {
  type ConfirmedScope,
  REVISIONED_CLASSES,
  type RevisionedClass,
} from "@openconditions/core/server";
import type postgres from "postgres";
import { insertRows, type Sql } from "./bulk.js";
import {
  ERASURE_REASON,
  EVENT_COLUMNS,
  endOf,
  erasureOf,
  eventOf,
  type RecordChange,
  type RecordEvent,
  type SelectionFacts,
} from "./record-events.js";

type Tx = postgres.TransactionSql;

/** The source of this instance's crowd records. */
export const CROWD_SOURCE_ID = "crowd";

/** What a transaction read of a source under its lock, before it first changed it. */
interface SourceState {
  /** The version its changes carry: the source's next. */
  version: number;
  /** Whether that version is the source's now, because something visible changed. */
  taken: boolean;
  /** Events written so far. */
  events: number;
  withheld: readonly SourceExit[];
  federateExtras: boolean;
  captured: readonly RevisionedClass[];
  eventsSince: Record<string, number>;
}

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

  async #state(sourceId: string): Promise<SourceState> {
    const held = this.#sources.get(sourceId);
    if (held !== undefined) return held;
    if (!this.#sources.has(sourceId)) {
      throw new Error(`source ${sourceId} is not part of this publication`);
    }
    const [row] = await this.tx<
      {
        version: string;
        events_since: Record<string, number>;
        withheld: SourceExit[];
        extras_federate: boolean;
        captured: RevisionedClass[];
      }[]
    >`
      SELECT COALESCE(p.version, 0) + 1 AS version,
             COALESCE(p.events_since, '{}'::jsonb) AS events_since,
             COALESCE(s.withheld, '{}') AS withheld,
             COALESCE(s.extras_federate, false) AS extras_federate,
             ARRAY(SELECT e.record_class FROM conditions.event_publication e) AS captured
        FROM (SELECT ${sourceId}::text AS id) q
        LEFT JOIN conditions.source_publication p ON p.source_id = q.id
        LEFT JOIN conditions.source s ON s.id = q.id`;
    if (row === undefined) throw new Error(`source ${sourceId} has no publication state`);
    const state: SourceState = {
      version: Number(row.version),
      taken: false,
      events: 0,
      withheld: row.withheld,
      federateExtras: row.extras_federate,
      captured: row.captured,
      eventsSince: row.events_since,
    };
    this.#sources.set(sourceId, state);
    return state;
  }

  async #take(sourceId: string, state: SourceState): Promise<void> {
    if (state.taken) return;
    const since = Object.fromEntries(
      state.captured.map((cls) => [cls, state.eventsSince[cls] ?? state.version]),
    );
    const taken = await this.tx`
      INSERT INTO conditions.source_publication AS p (source_id, version, withheld, events_since)
      VALUES (${sourceId}, ${state.version}, ${state.withheld.includes("copy")}, ${this.tx.json(since)})
      ON CONFLICT (source_id) DO UPDATE
        SET version = excluded.version, events_since = excluded.events_since
        WHERE p.version = excluded.version - 1`;
    if (taken.count !== 1) {
      throw new Error(`source ${sourceId} was published outside its lock`);
    }
    state.taken = true;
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
   * erased record also loses its earlier events.
   */
  async retract(
    sourceId: string,
    cls: RevisionedClass,
    changes: readonly RecordChange[],
  ): Promise<number> {
    if (changes.length === 0) return 0;
    const state = await this.#state(sourceId);
    const erasure = (change: RecordChange) =>
      (change.after["tombstone"] as { reason?: string } | undefined)?.reason === ERASURE_REASON;
    // A peer reads what a source has without its events: whoever was granted
    // the source since the record was stored may hold it though no event told of it.
    const granted = changes.some(erasure)
      ? `OR EXISTS (
           SELECT 1 FROM conditions.federation_grant g
             LEFT JOIN conditions.source s ON s.id = g.source_id
            WHERE g.source_id = r.source_id
              AND COALESCE(g.closed_at, 'infinity') >= r.created_at
              AND ((${withheldFrom("s", "copy")}) IS NOT TRUE
                OR r.created_at <= s.copy_withheld_since))`
      : "";
    const rows = await this.tx.unsafe<{ id: string }[]>(
      `SELECT r.id FROM conditions.${cls} r
        WHERE r.id = ANY($1::text[])
          AND conditions.federation_is_own(r.record, r.access_mode)
          AND (conditions.federation_was_shared('${cls}', r.id, r.created_at, r.source_id) ${granted})`,
      [changes.map((change) => change.after["id"] as string)],
    );
    const shared = new Set(rows.map((r) => r.id));
    const told = changes.filter((change) => shared.has(change.after["id"] as string));
    const events = told.map((change) =>
      erasure(change) ? erasureOf(cls, change, state) : endOf(cls, change, state),
    );
    const erased = events.filter((e) => e.tombstone_reason === ERASURE_REASON);
    if (erased.length > 0) {
      const ids = erased.map((e) => e.record_id);
      const places = await this.tx<{ record_id: string; past: SelectionFacts["past"] }[]>`
        SELECT o.record_id, jsonb_agg(DISTINCT f.facts - 'priority') AS past
          FROM conditions.federation_outbox o
         CROSS JOIN LATERAL (VALUES (o.before), (o.after)) AS f(facts)
         WHERE o.record_class = ${cls} AND o.record_id = ANY(${ids}::text[])
           AND f.facts IS NOT NULL
         GROUP BY o.record_id`;
      const pastOf = new Map(places.map((row) => [row.record_id, row.past ?? []]));
      for (const event of erased) {
        const past = pastOf.get(event.record_id) ?? [];
        if (past.length > 0) {
          event.before = { bbox: null, priority: false, ...event.before, past };
        }
      }
    }
    await this.#append(sourceId, state, cls, events);
    if (erased.length > 0) {
      await this.tx`
        DELETE FROM conditions.federation_outbox
         WHERE record_class = ${cls} AND operation <> 'delete'
           AND record_id = ANY(${erased.map((e) => e.record_id)}::text[])`;
    }
    return events.length;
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
    await this.#take(sourceId, state);
    await insertRows(
      this.tx,
      "federation_outbox",
      EVENT_COLUMNS,
      events.map((event) => ({
        ...event,
        source_id: sourceId,
        version: state.version,
        ordinal: ++state.events,
        record_class: cls,
      })),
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

/**
 * Notes that the poll of `polledAt` stated everything the source has in each
 * scope: what the source had at its present version still stands, without a
 * row written. A poll older than the one noted changes nothing.
 */
export async function confirmSource(
  db: Sql,
  sourceId: string,
  scopes: readonly ConfirmedScope[],
  polledAt: string,
): Promise<void> {
  if (scopes.length === 0) return;
  await db`
    INSERT INTO conditions.source_confirmation (source_id, scope, version, polled_at)
    SELECT ${sourceId}, s.scope,
           COALESCE((SELECT version FROM conditions.source_publication WHERE source_id = ${sourceId}), 0),
           ${polledAt}::timestamptz
      FROM unnest(${scopes as string[]}::text[]) AS s(scope)
    ON CONFLICT (source_id, scope) DO UPDATE
      SET version = excluded.version, polled_at = excluded.polled_at
      WHERE source_confirmation.polled_at <= excluded.polled_at`;
}

/**
 * Notes that the source answered at `polledAt` with what it had already said
 * of `scopes`: those its last accepted poll confirmed are confirmed again. A
 * scope that poll covered in part, or only an earlier poll confirmed, is not.
 */
export async function confirmUnchanged(
  db: Sql,
  sourceId: string,
  scopes: readonly ConfirmedScope[],
  polledAt: string,
): Promise<void> {
  if (scopes.length === 0) return;
  await db`
    UPDATE conditions.source_confirmation c
       SET polled_at = ${polledAt}::timestamptz,
           version = COALESCE(
             (SELECT version FROM conditions.source_publication WHERE source_id = ${sourceId}), 0)
      FROM conditions.source_status s
     WHERE c.source_id = ${sourceId} AND s.source = c.source_id
       AND c.scope = ANY(${scopes as string[]}::text[])
       AND c.polled_at >= s.last_publication_at AND c.polled_at < ${polledAt}::timestamptz`;
}

const EVENT_CLASSES = "OPENCONDITIONS_EVENT_CLASSES";

/**
 * The record classes that have events: `OPENCONDITIONS_EVENT_CLASSES`, a
 * comma-separated list of `situation`, `feature` and `offer`, or `none`;
 * situations when it is unset. An unknown class throws: the ingest service
 * reads it at boot.
 */
export function eventClassesFromEnv(env: NodeJS.ProcessEnv = process.env): RevisionedClass[] {
  const raw = env[EVENT_CLASSES]?.trim() ?? "";
  if (raw === "") return ["situation"];
  if (raw === "none") return [];
  const named = new Set(raw.split(",").map((name) => name.trim()));
  const classes = REVISIONED_CLASSES.filter((cls) => named.delete(cls));
  if (named.size > 0) {
    throw new Error(
      `${EVENT_CLASSES}: "${raw}" is not "none" or a list of ${REVISIONED_CLASSES.join(", ")}`,
    );
  }
  return classes;
}

/** Makes the record classes that have events those of `classes`, as the operator configured them. */
export async function syncEventPublication(
  sql: postgres.Sql,
  classes: readonly RevisionedClass[],
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`
      DELETE FROM conditions.event_publication
       WHERE record_class <> ALL(${classes as string[]}::text[])`;
    await tx`
      INSERT INTO conditions.event_publication (record_class)
      SELECT unnest(${classes as string[]}::text[]) ON CONFLICT DO NOTHING`;
  });
}
