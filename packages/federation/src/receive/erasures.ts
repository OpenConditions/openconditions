import {
  erasureKeptUntil,
  namesOf,
  recordErasure,
  standingErasures,
  withoutRelations,
} from "@openconditions/core/server";
import { type RecordClass, sha256Hex } from "@openconditions/model";
import { lockInstanceRevision, suppressReceived } from "@openconditions/storage";
import type postgres from "postgres";
import { DisposalPending, disposeBatch } from "./disposal.js";
import type { HeldGrant } from "./grants.js";
import type { TakenEvent, TakenItem } from "./items.js";

type Tx = postgres.TransactionSql;
type Source = Pick<HeldGrant, "origin" | "source_id" | "epoch">;
type Place = { class: RecordClass; position: number };

// Positions and model ids occupy disjoint domains in the same suppression
// ledger. A position names something only in this source's publication epoch.
const positionKey = (source: Source, place: Place) =>
  sha256Hex(
    JSON.stringify(["position", source.source_id, source.epoch, place.class, place.position]),
  );

/** Returns the positions not previously known, so a replay cannot repeatedly
 * interrupt a replacement baseline. The peer's controls survive grant removal. */
export async function rememberPlaces<T extends Place>(
  tx: Tx,
  source: Source,
  places: readonly T[],
  now: string,
): Promise<T[]> {
  const keys = new Map(places.map((place) => [positionKey(source, place), place]));
  const rows = await tx<{ digest: string }[]>`
    INSERT INTO conditions.federation_tombstone AS t
      (record_id_hash,peer_instance_id,namespace,reason,tombstoned_at,expires_at)
    SELECT digest, ${source.origin}, ${source.source_id}, 'rights_revoked', ${now}, ${erasureKeptUntil(now)}
      FROM unnest(${[...keys.keys()]}::text[]) digest
    ON CONFLICT (record_id_hash,peer_instance_id) DO UPDATE SET
      tombstoned_at=excluded.tombstoned_at, expires_at=excluded.expires_at
      WHERE t.expires_at <= excluded.tombstoned_at
    RETURNING record_id_hash AS digest`;
  return rows.flatMap((row) => keys.get(row.digest) ?? []);
}

class NewlyIdentifiedErasure extends Error {}

/** A page can identify a position erased before its first delivery. Restart
 * that landing with the instance revision first and an exclusive erasure
 * lock after the grant. Never upgrade a shared lock while another landing
 * may be trying to do the same. Recheck the grant and cursor on retry. */
export async function landWithErasures<T>(
  sql: postgres.Sql,
  land: (tx: Tx, erasing: boolean) => Promise<T>,
): Promise<T> {
  // If a landing learns a new id, commit only the suppression. Its page
  // must be checked afresh against the resulting state, like any other
  // delayed page. A large disposal continues on the background timer.
  const attempt = async (erasing: boolean) =>
    sql.begin(async (tx) => {
      if (erasing) await lockInstanceRevision(tx);
      return land(tx, erasing).catch((error: unknown) => {
        if (error instanceof DisposalPending) return error;
        throw error;
      });
    }) as Promise<T | DisposalPending>;
  const apply = () =>
    attempt(false).catch((error: unknown) => {
      if (!(error instanceof NewlyIdentifiedErasure)) throw error;
      return attempt(true);
    });
  const result = await apply();
  if (!(result instanceof DisposalPending)) return result;
  // A concurrent control may already be finishing the disposal. Join
  // that turn outside the grant and erasure locks, then recheck once.
  await disposeBatch(sql, result.origin, { join: true });
  const retry = await apply();
  if (retry instanceof DisposalPending) throw retry;
  return retry;
}

/** The erased records that take an item with them: its own, and what it is
 * about or derived from. Nobody restates a reading without a relation, so
 * what one refers to takes it along as well. */
const names = (item: TakenItem | TakenEvent) =>
  [
    ...(item.record === null ? [item.id] : namesOf(item.record)),
    ...(item.class === "observation" ? references(item) : []),
  ].filter((name): name is string => typeof name === "string");

/** The records it only refers to. */
const references = (item: TakenItem | TakenEvent) =>
  ((item.record?.["relations"] ?? []) as { ref?: { id?: string } }[]).flatMap(
    (r) => r.ref?.id ?? [],
  );

/** The item as it is stored without the relations `erased` names. What it was sent as still tells its version. */
function unrelated<T extends TakenItem | TakenEvent>(item: T, erased: (id: unknown) => boolean): T {
  const record = withoutRelations(item.record as Record<string, unknown>, erased);
  return "row" in item ? { ...item, row: { ...item.row, record } } : { ...item, record };
}

/** Of the items sent, those an erasure changes: undefined where it keeps one out, else as it is stored. */
export type Redacted<T> = ReadonlyMap<T, T | undefined>;

/** What is left of `items` after the erasures. */
export const redacted = <T>(items: readonly T[], by: Redacted<T>): T[] =>
  items.flatMap((item) => (by.has(item) ? (by.get(item) ?? []) : [item]));

/** Under the peer erasure lock, after admission but before storing any body.
 * Only an independently held id is exempt from the operator's same-statement rule. */
export async function erasedAmong<T extends TakenItem | TakenEvent>(
  tx: Tx,
  source: Source,
  sent: readonly T[],
  now: string,
  erasing: boolean,
): Promise<Redacted<T>> {
  const erased = new Map<T, T | undefined>();
  if (!sent.length) return erased;
  const [any] = await tx`SELECT 1 FROM conditions.federation_tombstone
    WHERE peer_instance_id IN ('',${source.origin}) AND expires_at > ${now} LIMIT 1`;
  if (!any) return erased;
  const byKey = new Map<string, T[]>();
  const referring = new Map<string, T[]>();
  const positions = new Map<string, string>();
  const add = (digest: string, item: T, to = byKey) => {
    const entries = to.get(digest);
    if (entries) entries.push(item);
    else to.set(digest, [item]);
  };
  const standing = await standingErasures(tx);
  const candidates: T[] = [];
  for (const item of sent) {
    const position = "position" in item ? item.position : item.at;
    const key = positionKey(source, { class: item.class, position });
    positions.set(key, item.id);
    add(key, item);
    for (const id of names(item)) add(sha256Hex(id), item);
    for (const id of references(item)) add(sha256Hex(id), item, referring);
    const record = item.record;
    if (record && !standing.none && standing.cover(record) && !standing.concern(record))
      candidates.push(item);
  }
  if (candidates.length) {
    const ids = candidates.map((item) => item.id);
    const rows = await tx<{ id: string }[]>`
      SELECT record_id AS id FROM conditions.peer_record
       WHERE origin=${source.origin} AND source_id=${source.source_id} AND record_id=ANY(${ids}::text[])
      UNION SELECT e.record_id FROM conditions.peer_event e JOIN conditions.peer_grant g ON g.ref=e.grant_ref
       WHERE g.origin=${source.origin} AND g.source_id=${source.source_id} AND e.record IS NOT NULL
         AND e.epoch = g.epoch AND e.history_revision = g.history_revision
         AND e.dependency_revision IN (0, g.dependency_revision)
         AND e.record_id=ANY(${ids}::text[])`;
    const existing = new Set(rows.map((row) => row.id));
    for (const item of candidates) if (!existing.has(item.id)) erased.set(item, undefined);
  }
  const matches = await tx<{ digest: string }[]>`SELECT record_id_hash AS digest
    FROM conditions.federation_tombstone WHERE record_id_hash=ANY(${[...byKey.keys(), ...referring.keys()]}::text[])
      AND peer_instance_id IN ('',${source.origin}) AND expires_at > ${now}`;
  if (matches.length) {
    // A delayed body or cancellation may be the first time we learn which id
    // the publisher erased. Apply it to the whole page, including earlier
    // references, and retain the id digest for later deliveries and epochs.
    const digests = new Set(matches.map((row) => row.digest));
    const learned: string[] = [];
    for (const { digest } of matches) {
      const id = positions.get(digest);
      if (!id || digests.has(sha256Hex(id))) continue;
      if (!erasing) throw new NewlyIdentifiedErasure();
      digests.add(sha256Hex(id));
      learned.push(id);
      await recordErasure(tx, id, now, source.origin);
    }
    if (learned.length) {
      await suppressReceived(tx, [source.origin], learned);
      throw new DisposalPending(source.origin);
    }
    const named = (id: unknown) => typeof id === "string" && digests.has(sha256Hex(id));
    for (const digest of digests)
      for (const item of referring.get(digest) ?? [])
        if (!erased.has(item)) erased.set(item, unrelated(item, named));
    for (const digest of digests)
      for (const item of byKey.get(digest) ?? []) erased.set(item, undefined);
    // Renew an active peer suppression only once half its retention has passed.
    await tx`UPDATE conditions.federation_tombstone SET expires_at=${erasureKeptUntil(now)}
      WHERE record_id_hash=ANY(${matches.map((row) => row.digest)}::text[]) AND peer_instance_id=${source.origin}
        AND expires_at > ${now}
        AND expires_at < ${now}::timestamptz + (${erasureKeptUntil(now)}::timestamptz-${now}::timestamptz)/2`;
  }
  return erased;
}
