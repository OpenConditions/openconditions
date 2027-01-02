import { contentHash, contentOf, jcs, parseRecordId, sha256Hex } from "@openconditions/model";
import type postgres from "postgres";

type Db = postgres.Sql | postgres.TransactionSql;
type Rec = Record<string, unknown>;

/**
 * How long a peer's erasure keeps its record out: longer than any backup a
 * publisher is expected to come back from, which would publish it again. A
 * fact that still keeps a record out is extended, so it outlives whoever goes
 * on sending the record. The operator's own erasures have no end.
 */
const ERASURE_KEPT_DAYS = 400;

/** How long a grant to a peer lasts unless asked for again. */
export const GRANT_TTL_SEC = 7 * 86_400;

/**
 * How long a peer is still told of erasures under a grant that ended: past the
 * longest window it can read events in, so past what it keeps of them.
 */
export const ENDED_GRANT_TOLD_SEC = 60 * 86_400;

/**
 * How long the journal keeps an erasure: until no grant that stood when the
 * record was erased is answered any more, whenever its holder last asked.
 */
export const ERASURE_TOLD_SEC = GRANT_TTL_SEC + ENDED_GRANT_TOLD_SEC;

/** When a peer's fact recorded or used at `now` runs out. */
export const erasureKeptUntil = (now: string): string =>
  new Date(Date.parse(now) + ERASURE_KEPT_DAYS * 86_400_000).toISOString();

/** The SQL condition under which the `federation_tombstone` row aliased `t` is an erasure of this instance's operator. */
export const OPERATOR_ERASURE = (t: string) => `${t}.peer_instance_id = ''`;

/** An id's namespace: the source a record is of, or the instance its crowd reported it to. */
const namespaceOf = (id: string): string => parseRecordId(id)?.namespace ?? "";

/**
 * Records that a record was erased: by this instance's operator (`peer`
 * empty), which keeps it out whoever brings it until the erasure is lifted, or
 * by the peer it came from, which keeps out only that peer's and for a time. Of
 * the record only digests are kept: of its id, and for an operator's of what it
 * said (`statement`, see {@link statementDigest}).
 */
export async function recordErasure(
  db: Db,
  recordId: string,
  now: string,
  peer = "",
  statement: string | null = null,
): Promise<void> {
  const until = peer === "" ? "infinity" : erasureKeptUntil(now);
  await db`
    INSERT INTO conditions.federation_tombstone AS t
      (record_id_hash, peer_instance_id, namespace, statement_hash, reason, tombstoned_at, expires_at)
    VALUES (${sha256Hex(recordId)}, ${peer}, ${namespaceOf(recordId)}, ${statement},
            'rights_revoked', ${now}, ${until})
    ON CONFLICT (record_id_hash, peer_instance_id) DO UPDATE SET
      statement_hash = COALESCE(t.statement_hash, excluded.statement_hash),
      tombstoned_at = GREATEST(t.tombstoned_at, excluded.tombstoned_at),
      expires_at = GREATEST(t.expires_at, excluded.expires_at)`;
}

/** Ends the operator's erasure of a record; says whether there was one. */
export async function liftErasure(db: Db, recordId: string): Promise<boolean> {
  const lifted = await db`
    WITH lifted AS (
      DELETE FROM conditions.federation_tombstone
       WHERE record_id_hash = ${sha256Hex(recordId)} AND peer_instance_id = ''
       RETURNING namespace, record_id_hash)
    INSERT INTO conditions.archive_withdrawal (namespace, target)
    SELECT namespace, record_id_hash FROM lifted`;
  return lifted.count > 0;
}

/**
 * The digest of what a situation says, without the names it goes by and the
 * clocks of its publication: the same report of the same source has it under
 * another id too. Undefined for a situation without a place, which too little
 * tells from others, and for the other classes: two measuring sites at one point
 * say the same of themselves, and so do the tariffs of two stations.
 */
export function statementDigest(record: Rec): string | undefined {
  if (record["class"] !== "situation") return undefined;
  const location = record["location"] as { geometry?: unknown } | undefined;
  if (location?.geometry == null) return undefined;
  const {
    id: _id,
    externalIds: _external,
    relations: _relations,
    groupId: _group,
    provenance,
    effects,
    ...said
  } = contentOf(record);
  const { sourceId } = (provenance ?? {}) as Rec;
  // An effect is named after its record.
  const named = Array.isArray(effects)
    ? { effects: effects.map(({ id: _effect, ...effect }: Rec) => effect) }
    : {};
  return sha256Hex(jcs({ ...said, ...named, sourceId }));
}

/** The records a record is of: itself, its subject and what it was derived from. */
export function namesOf(record: Rec): unknown[] {
  const subject = record["subject"] as Rec | undefined;
  const derived = (record["provenance"] as Rec | undefined)?.["derivedFrom"] as
    | { records?: { id?: unknown }[] }
    | undefined;
  return [
    record["id"],
    subject?.["featureId"],
    subject?.["situationId"],
    subject?.["id"],
    ...(derived?.records ?? []).map((ref) => ref.id),
  ];
}

/**
 * The record without its relations to the records `erased` names, a sealed one
 * under the hash of what is left; the same object where it has none. What only
 * refers to an erased record is another one and stays.
 */
export function withoutRelations<T extends Rec>(record: T, erased: (id: unknown) => boolean): T {
  const relations = record["relations"] as { ref?: { id?: unknown } }[] | undefined;
  if (!Array.isArray(relations)) return record;
  const kept = relations.filter(({ ref }) => !erased(ref?.id));
  if (kept.length === relations.length) return record;
  const { relations: _relations, ...own } = record;
  const rest: Rec = kept.length === 0 ? own : { ...own, relations: kept };
  return (rest["contentHash"] === undefined
    ? rest
    : { ...rest, contentHash: contentHash(rest) }) as unknown as T;
}

/**
 * The records the operator erased here, as one transaction finds them. It is
 * the one decision on whether a record may be stored, kept or published: an
 * erasure stands until it is lifted, whatever brings the record back and
 * whatever became of its content since. A record is told by its id and by being
 * about an erased record or derived from one ({@link concern}), and a situation
 * under an id not seen before by saying exactly what the erased one said
 * ({@link cover}). One its publisher gives another id and other words cannot be
 * told from a new one, nor can a site or an offer under another id.
 */
export class Erasures {
  readonly #digests: ReadonlySet<string>;
  readonly #statements: ReadonlySet<string>;
  readonly #namespaces: ReadonlySet<string>;
  /** Ids looked at already: a poll names a site with every reading of it. */
  readonly #known = new Map<string, boolean>();

  constructor(rows: readonly { digest: string; statement: string | null; namespace: string }[]) {
    this.#digests = new Set(rows.map((r) => r.digest));
    this.#statements = new Set(rows.flatMap((r) => r.statement ?? []));
    this.#namespaces = new Set(rows.map((r) => r.namespace));
  }

  get none(): boolean {
    return this.#digests.size === 0;
  }

  /** Whether `id` names an erased record. */
  names(id: unknown): boolean {
    if (this.none || typeof id !== "string") return false;
    const known = this.#known.get(id);
    if (known !== undefined) return known;
    const erased = this.#namespaces.has(namespaceOf(id)) && this.#digests.has(sha256Hex(id));
    this.#known.set(id, erased);
    return erased;
  }

  /** Whether a record, drafted or stored, is an erased one, about one or derived from one. */
  concern(record: Rec): boolean {
    return !this.none && namesOf(record).some((id) => this.names(id));
  }

  /**
   * {@link concern}, or whether it says again what an erased record of its source
   * said: asked of a record that is new here. One that stood beside the erased one
   * is another to its publisher, whatever it says.
   */
  cover(record: Rec): boolean {
    if (this.concern(record)) return true;
    const { sourceId } = (record["provenance"] ?? {}) as { sourceId?: string };
    if (this.#statements.size === 0 || !this.#namespaces.has(sourceId ?? "")) return false;
    const statement = statementDigest(record);
    return statement !== undefined && this.#statements.has(statement);
  }

  /**
   * Whether the JSON text of a record can concern an erased one at all: ids are
   * in it in full, so one without an erased record's namespace names none, and
   * need not be parsed to be told so.
   */
  mayConcern(json: string): boolean {
    for (const namespace of this.#namespaces) if (json.includes(`:${namespace}:`)) return true;
    return false;
  }

  /** The digests the erasures are kept under. */
  get keys(): readonly string[] {
    return [...this.#digests];
  }

  /** The record without its relations to erased ones ({@link withoutRelations}). */
  withoutRelations<T extends Rec>(record: T): T {
    return this.none ? record : withoutRelations(record, (id) => this.names(id));
  }
}

/** The operator's erasures that stand now. Read under the locks of what is then decided by them. */
export async function standingErasures(db: Db): Promise<Erasures> {
  return new Erasures(
    await db<{ digest: string; statement: string | null; namespace: string }[]>`
      SELECT record_id_hash AS digest, statement_hash AS statement, namespace
        FROM conditions.federation_tombstone WHERE peer_instance_id = ''`,
  );
}
