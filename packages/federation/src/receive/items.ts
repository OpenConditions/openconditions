import {
  foreignId,
  readingOf,
  recordOf,
  seriesKeyOf,
  templateHash,
  templateOf,
  validWhilePolled,
} from "@openconditions/core";
import { jcs, type RecordClass, sha256Hex } from "@openconditions/model";
import type postgres from "postgres";
import { admitFederatedRecord, tombstoneReason } from "../admit.js";
import type { PeerEvent } from "../contract/messages.js";
import { type PublishedRecord, projectRecord } from "../contract/project.js";
import type { Selection } from "../contract/selection.js";
import type { ReceiverContext } from "./grants.js";

/**
 * Received records as they are stored: a situation, feature or offer whole, a
 * reading split into what its series shares and what varies. Nothing here
 * knows this instance's own tables: a received record is in no series,
 * history, view or journal of this instance.
 */

type Tx = postgres.TransactionSql;
type Rec = Record<string, unknown>;

const get = (record: Rec, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (value, key) => (value !== null && typeof value === "object" ? (value as Rec)[key] : undefined),
    record,
  );

const orNull = (value: unknown) => value ?? null;

/** A record a page states, admitted and ready to be stored. */
export interface TakenItem {
  class: RecordClass;
  at: number;
  version: number;
  id: string;
  /**
   * Of the record as it was sent: what one version is of stays the same however
   * much of it this release admits, and whatever an erasure takes out of it.
   */
  digest: string;
  /** What names it among the rows of its table. */
  key: string;
  /** The record as it was sent, to compare but never to store. */
  sent: Rec;
  /** The record as it was admitted: what an erasure is held against. */
  record: Rec;
  row: Rec;
  series?: Rec;
}

export type Admitted =
  | { ok: true; item: TakenItem }
  | {
      ok: false;
      id: string;
      reason: string;
      /** Nothing is wrong with the record: the grant does not cover it. */
      uncovered?: true;
      /** No publisher may send it under the grant, whatever either side runs: what came with it counts for nothing. */
      fault?: true;
    };

export interface ItemSource {
  origin: string;
  sourceId: string;
  selection: Selection;
  projection: string;
  epoch: string;
  peerVersions: readonly string[];
  receivedAt: string;
}

const SEPARATOR = "\u0000";

/**
 * Admits one record as every record of a peer is admitted, holds it against
 * the grant it came under, and splits it for storage. One of a schema this
 * instance does not run, that does not validate here, that the grant does not
 * cover, whose geometry cannot be right or that would not read back exactly as
 * it was sent is left out. One that is not the peer's own, or is of another
 * source or class, is its publisher's fault. What is stored is what comes out
 * of here, never what was sent.
 */
export function admitItem(
  ctx: ReceiverContext,
  from: ItemSource,
  cls: RecordClass,
  item: { at: number; version: number; record: Rec },
): Admitted {
  const id = typeof item.record["id"] === "string" ? item.record["id"] : "?";
  const refuse = (reason: string): Admitted => ({ ok: false, id, reason });
  const fault = (reason: string): Admitted => ({ ok: false, id, reason, fault: true });
  if (item.record["class"] !== cls) return fault("the record is of another class");
  const foreign = foreignId(item.record["id"], cls, from.sourceId, from.origin);
  if (foreign !== undefined) return fault(foreign);
  if (((get(item.record, "provenance", "originChain") as unknown[] | undefined) ?? []).length > 0) {
    return fault("a peer sends its own records only; this one was given to it");
  }
  const admission = admitFederatedRecord(
    ctx.registry,
    {
      peerInstanceId: from.origin,
      peerVersions: from.peerVersions,
      receivedAt: from.receivedAt,
    },
    item.record,
  );
  if (!admission.admitted) {
    if ("skipped" in admission) return refuse(admission.skipped);
    const reason = admission.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return admission.issues.some(({ code }) => code === "relayed" || code === "never_federated")
      ? fault(reason)
      : refuse(reason);
  }
  // The receipt is stored beside the record, not in it: it is this instance's word, not the peer's.
  const { originChain: _receipt, ...provenance } = admission.record["provenance"] as Rec;
  const { evidence } = admission.record as Rec;
  const record: Rec = {
    ...admission.record,
    provenance,
    // Whether a report may steer traffic is decided where its evidence was weighed, for there only.
    ...(evidence === undefined
      ? {}
      : { evidence: { ...(evidence as Rec), routingEligible: false } }),
  };
  if (provenance["sourceId"] !== from.sourceId) return fault("the record is of another source");
  const shown = projectRecord(record as unknown as PublishedRecord, from.selection, {
    federateExtras: true,
  });
  if (shown === undefined) {
    return { ok: false, id, reason: "the grant does not cover the record", uncovered: true };
  }
  const geometry = orNull(get(record, "location", "geometry"));
  const implausible = geometry === null ? [] : (ctx.implausible?.(geometry) ?? []);
  if (implausible.length > 0) return refuse(`implausible geometry: ${implausible.join(", ")}`);
  const taken = {
    class: cls,
    at: item.at,
    version: item.version,
    id,
    digest: sha256Hex(jcs(item.record)),
    sent: item.record,
    record,
  };
  if (cls !== "observation")
    return { ok: true, item: { ...taken, ...recordRow(cls, record, from) } };
  const template = templateOf(record);
  const reading = readingOf(record);
  if (jcs(recordOf(template, reading)) !== jcs(record)) {
    return refuse("the reading would not read back as it was sent");
  }
  return { ok: true, item: { ...taken, ...readingRow(ctx, record, template, reading, from) } };
}

/** An event as it is kept, its record as it was admitted. */
export interface TakenEvent {
  version: number;
  ordinal: number;
  position: number;
  operation: PeerEvent["operation"];
  class: RecordClass;
  id: string;
  revision: number;
  at: string;
  reason: string | null;
  record: Rec | null;
}

export type AdmittedEvent =
  { ok: true; event: TakenEvent } | { ok: false; id: string; reason: string };

/**
 * Admits one event of a grant: of a class the grant has the events of, of a
 * record that is its source's by its id, whatever the operation, and with the
 * record it names admitted as any other where it carries one.
 */
export function admitEvent(
  ctx: ReceiverContext,
  from: ItemSource,
  event: PeerEvent,
): AdmittedEvent {
  const { at, position, operation, id, revision } = event;
  const refuse = (reason: string): AdmittedEvent => ({ ok: false, id, reason });
  if (from.selection.coverage[event.class] !== "events") {
    return refuse(`the grant has no events of ${event.class} records`);
  }
  const foreign = foreignId(id, event.class, from.sourceId, from.origin);
  if (foreign !== undefined) return refuse(foreign);
  const taken = {
    ...at,
    position,
    operation,
    class: event.class,
    id,
    revision,
    at: event.journalledAt,
    reason: operation === "delete" ? tombstoneReason(event.reason) : null,
  };
  if (operation === "exit" || operation === "delete") {
    return { ok: true, event: { ...taken, record: null } };
  }
  const admitted = admitItem(ctx, from, event.class, {
    at: position,
    version: at.version,
    record: event.record,
  });
  if (!admitted.ok) return refuse(admitted.reason);
  if (admitted.item.id !== id) return refuse("the event carries another record than it names");
  return { ok: true, event: { ...taken, record: admitted.item.row["record"] as Rec } };
}

function recordRow(cls: RecordClass, record: Rec, from: ItemSource): { key: string; row: Rec } {
  const geometry = orNull(get(record, "location", "geometry"));
  const effects = ((record["effects"] as Rec[] | undefined) ?? []).flatMap((effect) => {
    const place = get(effect, "location", "geometry");
    return place == null ? [] : [place];
  });
  return {
    key: record["id"] as string,
    row: {
      class: cls,
      origin: from.origin,
      source_id: from.sourceId,
      projection: from.projection,
      record_id: record["id"],
      received_at: from.receivedAt,
      expires_at: orNull(get(record, "freshness", "expiresAt")),
      kind: record["kind"],
      type: orNull(record["type"]),
      subtype: orNull(record["subtype"]),
      domain: record["domain"],
      record_origin: get(record, "provenance", "origin"),
      subject_id: cls === "offer" ? orNull(get(record, "subject", "id")) : null,
      geom: geometry,
      reach:
        effects.length === 0
          ? geometry
          : {
              type: "GeometryCollection",
              geometries: [...(geometry === null ? [] : [geometry]), ...effects],
            },
      record,
    },
  };
}

function readingRow(
  ctx: ReceiverContext,
  record: Rec,
  template: Rec,
  reading: Rec,
  from: ItemSource,
): { key: string; row: Rec; series: Rec } {
  const key = seriesKeyOf(record);
  const subject = record["subject"] as Rec;
  const value = get(record, "result", "value");
  return {
    key: [key.subjectKey, key.property, key.qualifierKey].join(SEPARATOR),
    series: {
      origin: from.origin,
      source_id: from.sourceId,
      projection: from.projection,
      subject_key: key.subjectKey,
      property: key.property,
      qualifier_key: key.qualifierKey,
      subject_kind: subject["kind"],
      feature_id: orNull(subject["featureId"]),
      component_key: orNull(subject["componentKey"]),
      polled_state: validWhilePolled(ctx.registry, record),
      template_hash: templateHash(template),
      geom: orNull(get(record, "location", "geometry")),
      template,
    },
    row: {
      effective_from:
        get(record, "phenomenonTime", "instant") ?? get(record, "phenomenonTime", "start"),
      fetched_at: get(record, "freshness", "fetchedAt"),
      received_at: from.receivedAt,
      valid_until: orNull(record["validUntil"]),
      expires_at: orNull(get(record, "freshness", "expiresAt")),
      value_num: typeof value === "number" ? value : null,
      reading,
    },
  };
}

const geometryOf = (column: string) =>
  `CASE WHEN jsonb_typeof(${column}) = 'object'
     THEN ST_SetSRID(ST_Force2D(ST_GeomFromGeoJSON(${column}::text)), 4326) END`;

interface StoredBody {
  key: string;
  ref: number;
  epoch: string;
  version: number;
  digest: string;
  expiry: string | null;
  template_hash?: string;
}

/** Rows written in one statement. */
const BATCH = 500;

function* batches<T>(rows: readonly T[]): Generator<T[]> {
  for (let i = 0; i < rows.length; i += BATCH) yield rows.slice(i, i + BATCH);
}

/** What is stored of the items already, read without locking a row. */
async function storedBodies(
  tx: Tx,
  cls: RecordClass,
  from: ItemSource,
  items: readonly TakenItem[],
): Promise<Map<string, StoredBody>> {
  const rows =
    cls === "observation"
      ? await tx.unsafe<StoredBody[]>(
          `SELECT concat_ws(E'\\x01', s.subject_key, s.property, s.qualifier_key) AS key,
                  s.ref::float8 AS ref, d.epoch::text AS epoch, d.version::float8 AS version, d.digest,
                  CASE WHEN d.expires_at IS NOT NULL THEN d.reading #>> '{freshness,expiresAt}' END AS expiry,
                  s.template_hash
             FROM jsonb_to_recordset($1::text::jsonb) AS q(subject_key text, property text, qualifier_key text)
             JOIN conditions.peer_series s
               ON s.origin = $2 AND s.source_id = $3 AND s.projection = $4
              AND s.subject_key = q.subject_key AND s.property = q.property
              AND s.qualifier_key = q.qualifier_key
             JOIN conditions.peer_reading d ON d.series = s.ref`,
          [
            JSON.stringify(items.map((item) => item.series)),
            from.origin,
            from.sourceId,
            from.projection,
          ],
        )
      : await tx.unsafe<StoredBody[]>(
          `SELECT record_id AS key, ref::float8 AS ref, epoch::text AS epoch,
                  version::float8 AS version, digest,
                  CASE WHEN expires_at IS NOT NULL THEN record #>> '{freshness,expiresAt}' END AS expiry
             FROM conditions.peer_record
            WHERE origin = $1 AND source_id = $2 AND projection = $3 AND class = $4
              AND record_id = ANY($5::text[])`,
          [from.origin, from.sourceId, from.projection, cls, items.map((item) => item.key)],
        );
  return new Map(rows.map((row) => [row.key.replaceAll("\u0001", SEPARATOR), row]));
}

/** No grant may authorize a different body by repeating another grant's version. */
export class ConflictingBody extends Error {}

export interface StoredItems {
  /** Versions before and after the write, under the same source lock. */
  members: {
    item: number;
    position: number;
    version: number;
    expires_at: unknown;
    ends_at: unknown;
    previous: number | null;
    previous_expiry: string | null;
    compatible: boolean;
  }[];
  /** Rows whose record or reading was written. */
  written: number;
}

/** A changed expiry is the only part a key renewal can replace. Compare
 * the entire record as it was sent, including the exact observation descriptor,
 * after putting the stored spelling of that one field back. */
function sameBody(item: TakenItem, row: StoredBody): boolean {
  if (row.digest === item.digest) return true;
  if (row.expiry === item.row["expires_at"]) return false;
  const freshness = { ...(item.sent["freshness"] as Rec) };
  if (row.expiry === null) delete freshness["expiresAt"];
  else freshness["expiresAt"] = row.expiry;
  return sha256Hex(jcs({ ...item.sent, freshness })) === row.digest;
}

/**
 * Stores what is newer than the rows held and touches no other. Rows are
 * compared before any is locked, and written only if still older then: a page
 * of another grant of the peer may have brought a later version meanwhile. A
 * record sent again as it is held costs a new version, never its body.
 */
export async function storeItems(
  tx: Tx,
  cls: RecordClass,
  from: ItemSource,
  items: readonly TakenItem[],
): Promise<StoredItems> {
  const result: StoredItems = { members: [], written: 0 };
  for (const batch of batches(items)) {
    const held = await storedBodies(tx, cls, from, batch);
    const fresh = batch.filter((item) => !held.has(item.key));
    const newer = batch.filter((item) => {
      const row = held.get(item.key);
      if (row?.epoch === from.epoch && row.version === item.version && row.digest !== item.digest) {
        throw new ConflictingBody("different records at the same publication version");
      }
      return row !== undefined && (row.epoch !== from.epoch || row.version < item.version);
    });
    const same = newer.filter((item) => held.get(item.key)?.digest === item.digest);
    const changed = newer.filter((item) => held.get(item.key)?.digest !== item.digest);
    const refs = new Map([...held].map(([key, row]) => [key, row.ref]));
    if (same.length > 0) {
      const [table, ref] =
        cls === "observation" ? ["peer_reading", "series"] : ["peer_record", "ref"];
      await tx.unsafe(
        `UPDATE conditions.${table} t SET version = n.version, epoch = $2::uuid
           FROM jsonb_to_recordset($1::text::jsonb) AS n(ref bigint, version bigint)
          WHERE t.${ref} = n.ref AND (t.epoch <> $2::uuid OR t.version < n.version)`,
        [
          JSON.stringify(same.map((i) => ({ ref: refs.get(i.key), version: i.version }))),
          from.epoch,
        ],
      );
    }
    const write = cls === "observation" ? writeReadings : writeRecords;
    result.written += await write(tx, from, [...fresh, ...changed], held, refs);
    for (const item of batch) {
      const ref = refs.get(item.key);
      if (ref === undefined) throw new Error(`${item.id} was not stored`);
      const row = held.get(item.key);
      result.members.push({
        item: ref,
        position: item.at,
        version: item.version,
        expires_at: item.row["expires_at"],
        ends_at:
          cls === "observation"
            ? item.row["valid_until"]
            : orNull(get(item.record, "validity", "end")),
        previous: row?.epoch === from.epoch ? row.version : null,
        previous_expiry: row?.expiry ?? null,
        compatible: row?.epoch === from.epoch && sameBody(item, row),
      });
    }
  }
  return result;
}

async function writeRecords(
  tx: Tx,
  from: ItemSource,
  items: readonly TakenItem[],
  _held: ReadonlyMap<string, StoredBody>,
  refs: Map<string, number>,
): Promise<number> {
  if (items.length === 0) return 0;
  const rows = await tx.unsafe<{ record_id: string; ref: number }[]>(
    `INSERT INTO conditions.peer_record AS held
       (class, origin, source_id, projection, record_id, epoch, version, digest, received_at,
        expires_at, kind, type, subtype, domain, record_origin, subject_id, geom, reach, record)
     SELECT n.class, n.origin, n.source_id, n.projection, n.record_id, $2::uuid, n.version, n.digest,
            n.received_at, n.expires_at, n.kind, n.type, n.subtype, n.domain, n.record_origin,
            n.subject_id, ${geometryOf("n.geom")}, ${geometryOf("n.reach")}, n.record
       FROM jsonb_to_recordset($1::text::jsonb) AS n(class text, origin text, source_id text,
         projection text, record_id text, version bigint, digest text, received_at timestamptz,
         expires_at timestamptz, kind text, type text, subtype text, domain text,
         record_origin text, subject_id text, geom jsonb, reach jsonb, record jsonb)
     ON CONFLICT (origin, source_id, projection, class, record_id) DO UPDATE
       SET epoch = excluded.epoch, version = excluded.version, digest = excluded.digest,
           received_at = excluded.received_at, expires_at = excluded.expires_at,
           kind = excluded.kind, type = excluded.type, subtype = excluded.subtype,
           domain = excluded.domain, record_origin = excluded.record_origin,
           subject_id = excluded.subject_id, geom = excluded.geom, reach = excluded.reach,
           record = excluded.record
       WHERE held.epoch <> excluded.epoch OR held.version < excluded.version
     RETURNING record_id, ref::float8 AS ref`,
    [
      JSON.stringify(items.map((i) => ({ ...i.row, version: i.version, digest: i.digest }))),
      from.epoch,
    ],
  );
  for (const row of rows) refs.set(row.record_id, row.ref);
  await findMissed(tx, from, items, refs);
  return rows.length;
}

/** Another transaction may have stored a later version between the comparison and the write: its row stands. */
async function findMissed(
  tx: Tx,
  from: ItemSource,
  items: readonly TakenItem[],
  refs: Map<string, number>,
): Promise<void> {
  const missed = items.filter((item) => !refs.has(item.key));
  if (missed.length === 0) return;
  const cls = missed[0]?.row["class"] as RecordClass;
  for (const [key, row] of await storedBodies(tx, cls, from, missed)) refs.set(key, row.ref);
}

async function writeReadings(
  tx: Tx,
  from: ItemSource,
  items: readonly TakenItem[],
  held: ReadonlyMap<string, StoredBody>,
  refs: Map<string, number>,
): Promise<number> {
  if (items.length === 0) return 0;
  const described = items.filter(
    (item) => held.get(item.key)?.template_hash !== item.series?.["template_hash"],
  );
  if (described.length > 0) {
    const rows = await tx.unsafe<
      { subject_key: string; property: string; qualifier_key: string; ref: number }[]
    >(
      `INSERT INTO conditions.peer_series
         (origin, source_id, projection, subject_key, property, qualifier_key, subject_kind,
          feature_id, component_key, polled_state, template_hash, geom, template)
       SELECT n.origin, n.source_id, n.projection, n.subject_key, n.property, n.qualifier_key,
              n.subject_kind, n.feature_id, n.component_key, n.polled_state, n.template_hash,
              ${geometryOf("n.geom")}, n.template
         FROM jsonb_to_recordset($1::text::jsonb) AS n(origin text, source_id text, projection text,
           subject_key text, property text, qualifier_key text, subject_kind text, feature_id text,
           component_key text, polled_state boolean, template_hash text, geom jsonb, template jsonb)
       ON CONFLICT (origin, source_id, projection, subject_key, property, qualifier_key) DO UPDATE
         SET subject_kind = excluded.subject_kind, feature_id = excluded.feature_id,
             component_key = excluded.component_key, polled_state = excluded.polled_state,
             template_hash = excluded.template_hash, geom = excluded.geom, template = excluded.template
       RETURNING subject_key, property, qualifier_key, ref::float8 AS ref`,
      [JSON.stringify(described.map((item) => item.series))],
    );
    for (const row of rows) {
      refs.set([row.subject_key, row.property, row.qualifier_key].join(SEPARATOR), row.ref);
    }
  }
  const written = await tx.unsafe(
    `INSERT INTO conditions.peer_reading AS held
       (series, epoch, version, digest, effective_from, fetched_at, received_at, valid_until,
        expires_at, value_num, reading)
     SELECT n.series, $2::uuid, n.version, n.digest, n.effective_from, n.fetched_at, n.received_at,
            n.valid_until, n.expires_at, n.value_num, n.reading
       FROM jsonb_to_recordset($1::text::jsonb) AS n(series bigint, version bigint, digest text,
         effective_from timestamptz, fetched_at timestamptz, received_at timestamptz,
         valid_until timestamptz, expires_at timestamptz, value_num double precision, reading jsonb)
     ON CONFLICT (series) DO UPDATE
       SET epoch = excluded.epoch, version = excluded.version, digest = excluded.digest,
           effective_from = excluded.effective_from, fetched_at = excluded.fetched_at,
           received_at = excluded.received_at, valid_until = excluded.valid_until,
           expires_at = excluded.expires_at, value_num = excluded.value_num, reading = excluded.reading
       WHERE held.epoch <> excluded.epoch OR held.version < excluded.version`,
    [
      JSON.stringify(
        items.map((i) => ({
          ...i.row,
          series: refs.get(i.key),
          version: i.version,
          digest: i.digest,
        })),
      ),
      from.epoch,
    ],
  );
  return written.count;
}
