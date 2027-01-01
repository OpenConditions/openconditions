import { CROWD_SOURCE_ID } from "@openconditions/core";
import type { RecordClass } from "@openconditions/model";
import { lockPeerErasures, sharePeerErasures } from "@openconditions/storage";
import type postgres from "postgres";
import { cappedEvidence } from "../contract/evidence.js";
import {
  type CurrentPage,
  type CurrentRequest,
  type EventGap,
  type EventsPage,
  type EventsRequest,
  type Interval,
  LAST_ORDINAL,
  type Place,
} from "../contract/messages.js";
import { classesOf } from "../contract/selection.js";
import { settleAuthority } from "./authority.js";
import { erasedAmong, landWithErasures } from "./erasures.js";
import {
  type HeldGrant,
  newWalk,
  type ReceiverContext,
  stillHeld,
  takeEvidence,
  voidBaseline,
  type WalkState,
} from "./grants.js";
import {
  admitEvent,
  admitItem,
  ConflictingBody,
  type ItemSource,
  storeItems,
  type TakenEvent,
  type TakenItem,
} from "./items.js";

/**
 * Landing a page of what holds now. The records, the positions that ended and
 * the walk's progress commit together, under the grant's lock and only if the
 * page is the one waited for. A page asked for twice, lost and repeated, or
 * answered after the grant, the epoch or the choice of origin changed lands
 * nothing the second time.
 */

type Tx = postgres.TransactionSql;

/** Records of a grant that may be missing before the grant is read whole instead. */
const MAX_MISSING = 2000;

export interface PageContext extends ReceiverContext {
  peerVersions: readonly string[];
}

export type Landed =
  | {
      status: "landed";
      /** Rows whose record or reading was written. */
      written: number;
      ended: number;
      refused: { id: string; reason: string }[];
      /** Records kept out because this instance or the peer erased them. */
      erased: number;
      /** Records the publisher has and can send in no page. */
      withheld: number;
      /** The walk covers everything the grant had when it began. */
      done: boolean;
    }
  /** The page is not the one waited for any more: it is dropped, and nothing changed. */
  | { status: "stale" }
  /** The page does not answer what was asked, which is the peer's fault. */
  | { status: "malformed"; reason: string };

const requestedFor = (
  ctx: ReceiverContext,
  grant: HeldGrant,
  request: CurrentRequest | EventsRequest,
) =>
  request.grant === grant.grant_id &&
  request.generation === grant.generation &&
  request.epoch === grant.epoch &&
  request.origin === grant.origin &&
  request.audience === ctx.localInstanceId;

/** What is wrong with a page as the answer to its request; undefined when nothing is. */
function mismatch(request: CurrentRequest, walk: WalkState, page: CurrentPage, grant: HeldGrant) {
  for (const field of [
    "grant",
    "generation",
    "epoch",
    "origin",
    "audience",
    "walk",
    "page",
  ] as const) {
    if (page[field] !== request[field]) return `the page's ${field} is not the one asked for`;
  }
  if (page.source !== grant.source_id) return "the page is of another source";
  if (page.baseVersion !== walk.baseVersion) return "the page continues from another version";
  if (walk.startVersion !== null && page.startVersion !== walk.startVersion) {
    return "the walk began at another version";
  }
  if (page.version < page.startVersion) return "the page is older than its walk";
  if (walk.baseVersion !== null && page.startVersion < walk.baseVersion) {
    return "the walk began before what it continues from";
  }
  // Every class of the selection, each in stretches that leave nothing out, in one order.
  const classes = classesOf(grant.selection);
  let index = walk.class === null ? -1 : classes.indexOf(walk.class as RecordClass);
  let through = walk.through;
  for (const interval of page.intervals) {
    const at = classes.indexOf(interval.class);
    if (at < 0) return `the grant has no ${interval.class} records`;
    if (at < index) return "the page goes back over a class";
    if (at > index + 1) return "the page leaves a class out";
    if (at > index) {
      index = at;
      through = 0;
    }
    if (interval.after !== through) return "the page leaves a stretch out";
    through = interval.through;
    let last = interval.after;
    for (const item of interval.items) {
      if (item.at <= last || item.at > interval.through)
        return "a record lies outside its interval";
      if (item.version > page.version) return "a record is newer than its page";
      last = item.at;
    }
    if (interval.mode === "changes" && walk.baseVersion === null) {
      return "the page states changes since nothing";
    }
  }
  if (page.done !== undefined && index < classes.length - 1) {
    return "the walk ends before every class was read";
  }
  return undefined;
}

/** A page's word on the records named to it, by class. */
interface NamedAnswer {
  items: Interval["items"];
  /** Every position the page settles: sent, gone or withheld. */
  settled: number[];
}

/**
 * What a page says of the records it was asked for by position, and of those
 * it withholds. One it leaves out stays asked for; a page that leaves out
 * every one would be asked for ever, so it is undefined.
 */
function namedIn(
  request: CurrentRequest,
  page: CurrentPage,
): Map<RecordClass, NamedAnswer> | undefined {
  const keyOf = (place: Place) => `${place.class} ${place.at}`;
  const asked = new Set((request.bodies ?? []).map(keyOf));
  const answers = new Map<RecordClass, NamedAnswer>();
  const settle = (place: Place): NamedAnswer => {
    const answer = answers.get(place.class) ?? { items: [], settled: [] };
    answers.set(place.class, answer);
    answer.settled.push(place.at);
    asked.delete(keyOf(place));
    return answer;
  };
  const unanswered = asked.size;
  for (const body of page.bodies ?? []) if (asked.has(keyOf(body))) settle(body).items.push(body);
  for (const place of page.gone ?? []) if (asked.has(keyOf(place))) settle(place);
  for (const place of page.withheld ?? []) settle(place);
  return unanswered > 0 && asked.size === unanswered ? undefined : answers;
}

/**
 * Taken by everything that stores what was received, before it looks at what
 * it goes by. No erasure is then under way, and nobody else stores anything of
 * the same source of the same peer: two grants of it share their records, so
 * one must not delete a record the other is taking up. A grant's row is
 * locked before this, never after.
 */
export async function lockReceived(
  tx: Tx,
  origin: string,
  sourceId: string,
  erasing = false,
): Promise<void> {
  if (erasing) await lockPeerErasures(tx);
  else await sharePeerErasures(tx);
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`peer:${origin}:${sourceId}`}, 0))`;
}

/**
 * Taken by an erasure before it looks for what there is to delete: a landing
 * under way is finished then, and the next one finds the erasure committed.
 */
export const lockErasures = lockPeerErasures;

/** Places taken out of a grant by one landing; any more are voided then, and deleted by the reclaim. */
const MAX_DROPPED = 5000;

/**
 * Deletes the records among `items` no grant holds any more: a record never
 * outlives the last place it was held at, by which its erasure names it.
 */
export async function dropOrphans(
  tx: Tx,
  ended: ReadonlyMap<RecordClass, number[]>,
): Promise<number> {
  let dropped = 0;
  for (const [cls, items] of ended) {
    const table = cls === "observation" ? "peer_series" : "peer_record";
    const gone = await tx.unsafe(
      `DELETE FROM conditions.${table} t
        WHERE t.ref = ANY($1::bigint[]) AND NOT EXISTS (
          SELECT 1 FROM conditions.peer_member m WHERE m.class = $2 AND m.item = t.ref)`,
      [items, cls],
    );
    dropped += gone.count;
  }
  return dropped;
}

/**
 * Notes that places of a grant hold nothing of it since `version`, so that
 * nothing older that comes late is taken. A later note stands.
 */
export async function markEnded(
  tx: Tx,
  ref: number,
  cls: RecordClass,
  ends: readonly { at: number; version: number }[],
): Promise<void> {
  if (ends.length === 0) return;
  await tx`
    INSERT INTO conditions.peer_mark AS held (grant_ref, class, position, version)
    SELECT ${ref}, ${cls}, e.at, max(e.version)
      FROM jsonb_to_recordset(${JSON.stringify(ends)}::text::jsonb) AS e(at bigint, version bigint)
     GROUP BY e.at
    ON CONFLICT (grant_ref, class, position) DO UPDATE
      SET version = GREATEST(held.version, excluded.version)`;
}

/** The items that no later end of their place is known of. */
export async function notEnded<T extends { at: number; version: number }>(
  tx: Tx,
  ref: number,
  cls: RecordClass,
  items: readonly T[],
): Promise<T[]> {
  if (items.length === 0) return [];
  const rows = await tx<{ position: string; version: string }[]>`
    SELECT m.position::text AS position, m.version::text AS version FROM conditions.peer_mark m
     WHERE m.grant_ref = ${ref} AND m.class = ${cls}
       AND m.position = ANY(${items.map((item) => item.at)}::bigint[])`;
  const ended = new Map(rows.map((row) => [Number(row.position), Number(row.version)]));
  return items.filter((item) => item.version > (ended.get(item.at) ?? -1));
}

export const itemSource = (grant: HeldGrant, ctx: PageContext, receivedAt: string): ItemSource => ({
  origin: grant.origin,
  sourceId: grant.source_id,
  selection: grant.selection,
  projection: grant.terms.projection,
  epoch: grant.epoch,
  peerVersions: ctx.peerVersions,
  receivedAt,
});

/** Lands one page of `grant`'s walk, as it was asked for by `request`. */
export async function landCurrentPage(
  ctx: PageContext,
  grant: HeldGrant,
  request: CurrentRequest,
  page: CurrentPage,
): Promise<Landed> {
  const { walk } = grant;
  if (
    !requestedFor(ctx, grant, request) ||
    walk === null ||
    request.walk !== walk.id ||
    request.page !== walk.page
  )
    return { status: "stale" };
  const wrong = mismatch(request, walk, page, grant);
  if (wrong !== undefined) return { status: "malformed", reason: wrong };
  const receivedAt = ctx.now();
  const from = itemSource(grant, ctx, receivedAt);
  const refused: { id: string; reason: string }[] = [];
  /** Admission reads nothing and locks nothing: it is done before the transaction. */
  const take = (cls: RecordClass, items: Interval["items"]): TakenItem[] =>
    items.flatMap((item) => {
      const admitted = admitItem(ctx, from, cls, item);
      if (admitted.ok) return [admitted.item];
      refused.push({ id: admitted.id, reason: admitted.reason });
      return [];
    });
  const intervals = page.intervals.map((interval) => ({
    interval,
    items: take(interval.class, interval.items),
  }));
  const answers = namedIn(request, page);
  if (answers === undefined) {
    return {
      status: "malformed",
      reason: "the page says nothing of the records asked for by name",
    };
  }
  const named = [...answers].map(([cls, answer]) => ({
    cls,
    settled: new Set(answer.settled),
    items: take(cls, answer.items),
  }));

  const landing = landWithErasures(ctx.sql, async (tx, erasing): Promise<Landed> => {
    const held = await stillHeld(tx, grant, () => ctx.now(), { settles: page.done !== undefined });
    if (held?.walk == null || held.walk.id !== walk.id || held.walk.page !== walk.page) {
      return { status: "stale" };
    }
    const withheld = page.withheld?.length ?? 0;
    if (refused.length > 0 || withheld > 0) {
      // No part of this page proves the interval. Discard its continuation too:
      // a later successful page cannot repair a hole behind it.
      await voidBaseline(tx, held.ref, "incomplete", refused.length + withheld);
      return { status: "landed", written: 0, ended: 0, refused, erased: 0, withheld, done: false };
    }
    await lockReceived(tx, held.origin, held.source_id, erasing);
    const erased = await erasedAmong(
      tx,
      held,
      [...intervals, ...named].flatMap(({ items }) => items),
      receivedAt,
      erasing,
    );
    const missing: Record<string, number[]> = structuredClone(held.missing);
    const gone = [
      ...(held.walk.gone?.version === page.version ? held.walk.gone.places : []),
      ...(page.gone ?? []),
      ...named.flatMap(({ cls, items }) =>
        items.filter((item) => erased.has(item)).map(({ at }) => ({ class: cls, at })),
      ),
    ];
    const absentAtCut = new Set(gone.map((place) => `${place.class} ${place.at}`));
    const counts = { written: 0, ended: 0 };
    const ended = new Map<RecordClass, number[]>();
    const left = (cls: RecordClass, items: readonly number[]) => {
      counts.ended += items.length;
      if (items.length > 0) ended.set(cls, [...(ended.get(cls) ?? []), ...items]);
    };
    const found = (cls: RecordClass, settled: (at: number) => boolean) => {
      const rest = (missing[cls] ?? []).filter((at) => !settled(at));
      if (rest.length > 0) missing[cls] = rest;
      else delete missing[cls];
    };
    let received = held.received_version;
    const store = async (cls: RecordClass, items: readonly TakenItem[]) => {
      const kept = await notEnded(
        tx,
        held.ref,
        cls,
        items.filter((item) => !erased.has(item)),
      );
      if (kept.length === 0) return kept;
      const stored = await storeItems(tx, cls, from, kept);
      counts.written += stored.written;
      await joinMembers(tx, held, cls, kept, stored.refs);
      for (const item of kept) received = Math.max(received, item.version);
      return kept;
    };
    for (const { cls, settled, items } of named) {
      const kept = new Set((await store(cls, items)).map((item) => item.at));
      // Gone, too large to send or not taken here: none of it stands here as it was.
      left(
        cls,
        await leaveAt(
          tx,
          held,
          cls,
          page.version,
          [...settled].filter((at) => !kept.has(at)),
        ),
      );
      found(cls, (at) => settled.has(at));
    }
    // A grant proved empty hides what it held at once, however much, and is reclaimed in batches.
    const cleared =
      page.page === 1 &&
      page.done !== undefined &&
      request.bodies === undefined &&
      held.received_version <= page.version &&
      page.intervals.every((i) => i.mode === "whole" && i.items.length === 0);
    if (cleared) {
      await tx`
        UPDATE conditions.peer_grant SET baseline = baseline + 1
         WHERE ref = ${held.ref} AND EXISTS (
           SELECT 1 FROM conditions.peer_member m WHERE m.grant_ref = ${held.ref})`;
    }
    for (const { interval, items } of cleared ? [] : intervals) {
      const cls = interval.class;
      const kept = await store(cls, items);
      const stated = kept.map((item) => item.at);
      if (interval.mode === "whole") {
        left(cls, await leaveUnstated(tx, held, interval, stated, page.version));
        found(cls, (at) => at > interval.after && at <= interval.through);
        continue;
      }
      // What this instance cannot take, or erased, does not stand as it was either.
      const untaken = interval.items.map((item) => item.at).filter((at) => !stated.includes(at));
      left(cls, await leaveAt(tx, held, cls, page.version, [...(interval.ends ?? []), ...untaken]));
      const settled = new Set([...stated, ...untaken, ...(interval.ends ?? [])]);
      found(cls, (at) => settled.has(at));
      const absent = await renew(tx, held, cls, interval.renewals ?? [], page.version);
      // A named absence is exact. A coarse renewal at the same cut cannot
      // request that position again, even on a later page of the walk.
      const wanted = absent.filter((at) => !absentAtCut.has(`${cls} ${at}`));
      if (wanted.length > 0) missing[cls] = [...new Set([...(missing[cls] ?? []), ...wanted])];
      if (walk.baseVersion !== null && held.received_version > walk.baseVersion) {
        const renewed = (interval.renewals ?? []).flatMap((group) => group.at);
        left(
          cls,
          await leaveRestated(
            tx,
            held,
            interval,
            [...stated, ...renewed],
            walk.baseVersion,
            page.version,
          ),
        );
      }
    }
    await dropOrphans(tx, ended);
    const deadline = [
      held.walk.deadline,
      ...page.intervals.flatMap((i) => (i.renewals ?? []).map((group) => group.expiresAt)),
      ...intervals.flatMap(({ items }) =>
        items.map((item) => item.row["expires_at"] as string | null),
      ),
    ]
      .filter(
        (at): at is string => typeof at === "string" && Date.parse(at) > Date.parse(receivedAt),
      )
      .reduce<string | null>(
        (first, at) => (first === null || Date.parse(at) < Date.parse(first) ? at : first),
        null,
      );
    // Re-read under lock: a check may have shortened this walk while the page was in flight.
    const evidence = cappedEvidence(held.walk.evidence, page.evidence);
    const last = page.intervals.at(-1);
    const lost = Object.values(missing).reduce((sum, at) => sum + at.length, 0);
    if (lost > MAX_MISSING || gone.length > MAX_MISSING) {
      // Bound the retry list during the walk too. A full read needs no named answers.
      await tx`
        UPDATE conditions.peer_grant
           SET walk = ${tx.json(newWalk(null) as never)}, missing = '{}',
               received_version = ${received}, answered_at = ${receivedAt}
         WHERE ref = ${held.ref}`;
      await takeEvidence(tx, held.ref, evidence, false);
    } else if (page.done === undefined) {
      const classes = classesOf(held.selection);
      const current = last?.class ?? held.walk.class;
      const through = last?.through ?? held.walk.through;
      const ahead = gone.filter(
        (p) =>
          current === null ||
          (p.class === current
            ? p.at > through
            : classes.indexOf(p.class) > classes.indexOf(current as RecordClass)),
      );
      const next: WalkState = {
        ...held.walk,
        gone: { version: page.version, places: ahead },
        page: held.walk.page + 1,
        next: page.next ?? null,
        startVersion: page.startVersion,
        evidence,
        class: current,
        through,
        deadline,
      };
      await tx`
        UPDATE conditions.peer_grant
           SET walk = ${tx.json(next as never)}, missing = ${tx.json(missing)},
               received_version = ${received}, answered_at = ${receivedAt}
         WHERE ref = ${held.ref}`;
      await takeEvidence(tx, held.ref, evidence, false);
    } else {
      await finishWalk(tx, held, page, page.done, {
        evidence,
        missing,
        received,
        receivedAt,
        deadline,
      });
    }
    return {
      status: "landed",
      ...counts,
      refused,
      erased: erased.size,
      withheld,
      done: page.done !== undefined,
    };
  });
  return landing.catch((error: unknown) => {
    if (error instanceof ConflictingBody) return { status: "malformed", reason: error.message };
    throw error;
  }) as Promise<Landed>;
}

/**
 * Ends a walk: what it covers is from now on what the grant holds, and only
 * now do the publisher's polls speak for it. What was known to have ended by
 * then the walk says itself. If the source's origin was chosen anew, it may be
 * what is shown from here on.
 */
async function finishWalk(
  tx: Tx,
  held: HeldGrant,
  page: CurrentPage,
  done: NonNullable<CurrentPage["done"]>,
  state: {
    evidence: CurrentPage["evidence"];
    missing: Record<string, number[]>;
    received: number;
    receivedAt: string;
    deadline: string | null;
  },
): Promise<void> {
  if (Object.keys(state.missing).length > 0) {
    // Ask for the missing bodies from the last proven base. Until they arrive,
    // a shorter deadline applies but nothing renews the whole source.
    await tx`
      UPDATE conditions.peer_grant
         SET walk = NULL, missing = ${tx.json(state.missing)},
             received_version = ${state.received}, answered_at = ${state.receivedAt}
       WHERE ref = ${held.ref}`;
    await takeEvidence(tx, held.ref, state.evidence, false);
    return;
  }
  await tx`
    DELETE FROM conditions.peer_mark
     WHERE grant_ref = ${held.ref} AND version <= ${page.startVersion}`;
  // A change behind the scan still needs covering. Queue the overlap in the
  // same commit so the normal page loop (or a restart) sees it immediately.
  const overlap =
    page.version > page.startVersion
      ? newWalk({ base: done.base, base_version: page.startVersion })
      : null;
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'current', reason = NULL, walk = ${overlap === null ? null : tx.json(overlap as never)}, base = ${done.base},
           base_version = ${page.startVersion}, base_at = ${page.at}, boundary_at = ${done.boundary},
           deadline_at = COALESCE(${state.deadline}::timestamptz, deadline_at),
           received_version = ${state.received},
           missing = '{}', refused = 0, walked_at = ${state.receivedAt}, answered_at = ${state.receivedAt}
     WHERE ref = ${held.ref}`;
  await takeEvidence(tx, held.ref, state.evidence, true);
  if (held.source_id !== CROWD_SOURCE_ID) {
    await settleAuthority(tx, held.source_id, state.receivedAt);
  }
}

/** Has the grant hold the items, writing no row that says so already. */
export async function joinMembers(
  tx: Tx,
  held: HeldGrant,
  cls: RecordClass,
  items: readonly TakenItem[],
  refs: readonly number[],
): Promise<void> {
  const rows = items.map((item, i) => ({
    item: refs[i],
    position: item.at,
    version: item.version,
  }));
  const params = [JSON.stringify(rows), held.ref, cls, held.baseline] as never[];
  const wanted = `jsonb_to_recordset($1::text::jsonb) AS n(item bigint, position bigint, version bigint)`;
  // A position is one row's of the publisher's: whatever else stood there is gone.
  await tx.unsafe(
    `DELETE FROM conditions.peer_member m USING ${wanted}
      WHERE m.grant_ref = $2 AND m.class = $3 AND m.position = n.position AND m.item <> n.item
        AND (m.baseline <> $4 OR m.body_version <= n.version)`,
    params,
  );
  await tx.unsafe(
    `INSERT INTO conditions.peer_member AS held (grant_ref, class, item, position, baseline, body_version)
     SELECT $2, $3, n.item, n.position, $4, n.version FROM ${wanted}
      WHERE NOT EXISTS (
        SELECT 1 FROM conditions.peer_member m
         WHERE m.grant_ref = $2 AND m.class = $3 AND m.item = n.item AND m.baseline = $4
           AND m.position = n.position AND m.body_version = n.version)
     ON CONFLICT (grant_ref, class, item) DO UPDATE
       SET position = excluded.position, baseline = excluded.baseline,
           body_version = excluded.body_version, renewed_version = NULL, expires_at = NULL
       WHERE held.baseline <> excluded.baseline OR held.body_version <= excluded.body_version`,
    params,
  );
}

/** Takes the records at the positions out of the grant. */
async function leaveAt(
  tx: Tx,
  held: HeldGrant,
  cls: RecordClass,
  version: number,
  positions: readonly number[],
): Promise<number[]> {
  if (positions.length === 0) return [];
  const gone = await tx<{ item: string }[]>`
    DELETE FROM conditions.peer_member
     WHERE grant_ref = ${held.ref} AND class = ${cls} AND position = ANY(${positions as number[]}::bigint[])
       AND (baseline <> ${held.baseline} OR body_version <= ${version})
    RETURNING item::text AS item`;
  return gone.map((row) => Number(row.item));
}

const bodyVersion = (cls: RecordClass) =>
  cls === "observation"
    ? "(SELECT d.version FROM conditions.peer_reading d WHERE d.series = m.item)"
    : "(SELECT r.version FROM conditions.peer_record r WHERE r.ref = m.item)";

/**
 * Takes out of the grant what a stretch stated whole does not name: a record
 * received at a version later than the page is not contradicted by it, one of
 * an earlier baseline always is. So many at once that they are not deleted with
 * the page stay as of no baseline, which hides them, and keep their places.
 */
async function leaveUnstated(
  tx: Tx,
  held: HeldGrant,
  interval: Interval,
  stated: readonly number[],
  version: number,
): Promise<number[]> {
  const unstated = `m.grant_ref = $1 AND m.class = $2 AND m.position > $3 AND m.position <= $4
    AND m.position <> ALL($5::bigint[])
    AND (m.baseline <> $6 OR ${
      held.received_version > version
        ? `${bodyVersion(interval.class)} <= $7`
        : "$7::bigint IS NOT NULL"
    })`;
  const params = [
    held.ref,
    interval.class,
    interval.after,
    interval.through,
    stated as number[],
    held.baseline,
    version,
  ];
  const gone = await tx.unsafe<{ item: string }[]>(
    `DELETE FROM conditions.peer_member d
      WHERE d.ctid = ANY(ARRAY(SELECT m.ctid FROM conditions.peer_member m
                                WHERE ${unstated} LIMIT ${MAX_DROPPED}))
      RETURNING d.item::text AS item`,
    params,
  );
  if (gone.length === MAX_DROPPED) {
    await tx.unsafe(
      `UPDATE conditions.peer_member m SET baseline = 0 WHERE m.baseline <> 0 AND ${unstated}`,
      params,
    );
  }
  return gone.map((row) => Number(row.item));
}

/**
 * Takes out what was received at a version after the base and is not stated
 * again: a record that still stood would have been, as changed since the base.
 */
async function leaveRestated(
  tx: Tx,
  held: HeldGrant,
  interval: Interval,
  stated: readonly number[],
  base: number,
  version: number,
): Promise<number[]> {
  const gone = await tx.unsafe<{ item: string }[]>(
    `DELETE FROM conditions.peer_member m
      WHERE m.grant_ref = $1 AND m.class = $2 AND m.position > $3 AND m.position <= $4
        AND m.position <> ALL($5::bigint[])
        AND ${bodyVersion(interval.class)} > $6 AND ${bodyVersion(interval.class)} <= $7
      RETURNING m.item::text AS item`,
    [held.ref, interval.class, interval.after, interval.through, stated as number[], base, version],
  );
  return gone.map((row) => Number(row.item));
}

/** Moves the deadlines of records held; returns the positions of those that are not. */
async function renew(
  tx: Tx,
  held: HeldGrant,
  cls: RecordClass,
  renewals: NonNullable<Interval["renewals"]>,
  version: number,
): Promise<number[]> {
  const absent: number[] = [];
  for (const { expiresAt, at } of renewals) {
    const rows = await tx<{ position: string }[]>`
      UPDATE conditions.peer_member m
         SET expires_at = ${expiresAt}, renewed_version = ${version}
       WHERE grant_ref = ${held.ref} AND class = ${cls} AND baseline = ${held.baseline}
         AND position = ANY(${at}::bigint[])
         AND body_version = ${tx.unsafe(bodyVersion(cls))} AND body_version <= ${version}
      RETURNING position::text AS position`;
    const found = new Set(rows.map((row) => Number(row.position)));
    absent.push(...at.filter((position) => !found.has(position)));
  }
  return absent;
}

export type EventsLanded =
  | { status: "landed"; events: number; gaps: number; refused: { id: string; reason: string }[] }
  | { status: "stale" }
  | { status: "malformed"; reason: string };

export const later = (
  a: { version: number; ordinal: number },
  b: { version: number; ordinal: number },
) => a.version > b.version || (a.version === b.version && a.ordinal > b.ordinal);

/**
 * Lands one page of a grant's events, in its history and nowhere else: what a
 * closure was a week ago neither closes the road again nor keeps a record
 * alive. The page has to go on from the last event held.
 */
export async function landEventsPage(
  ctx: PageContext,
  grant: HeldGrant,
  request: EventsRequest,
  page: EventsPage,
): Promise<EventsLanded> {
  if (
    !requestedFor(ctx, grant, request) ||
    (request.after?.version ?? null) !== grant.event_version ||
    (request.after?.ordinal ?? null) !== grant.event_ordinal
  )
    return { status: "stale" };
  for (const field of ["grant", "generation", "epoch", "origin", "audience"] as const) {
    if (page[field] !== request[field]) {
      return { status: "malformed", reason: `the page's ${field} is not the one asked for` };
    }
  }
  if (page.source !== grant.source_id) {
    return { status: "malformed", reason: "the page is of another source" };
  }
  const after = request.after ?? { version: 0, ordinal: 0 };
  if (
    (page.after === null) !== (request.after === undefined) ||
    (page.after !== null && (later(page.after, after) || later(after, page.after))) ||
    later(after, page.through)
  ) {
    return { status: "malformed", reason: "the page does not go on from the event asked after" };
  }
  let last = after;
  for (const event of page.events) {
    if (!later(event.at, last) || later(event.at, page.through)) {
      return {
        status: "malformed",
        reason: "the events are not in order after the one asked after",
      };
    }
    last = event.at;
  }
  const receivedAt = ctx.now();
  const from = itemSource(grant, ctx, receivedAt);
  const refused: { id: string; reason: string }[] = [];
  const taken: TakenEvent[] = [];
  /** Where the events stand that are not taken: a hole in what is held, whoever made it. */
  const holes: (Omit<EventGap, "reason"> & { reason: "refused" })[] = [];
  for (const event of page.events) {
    const admitted = admitEvent(ctx, from, event);
    if (admitted.ok) {
      taken.push(admitted.event);
      continue;
    }
    refused.push({ id: admitted.id, reason: admitted.reason });
    holes.push({
      reason: "refused",
      after:
        event.at.ordinal > 0
          ? { version: event.at.version, ordinal: event.at.ordinal - 1 }
          : { version: event.at.version - 1, ordinal: LAST_ORDINAL },
      through: event.at,
      class: event.class,
    });
  }
  return landWithErasures(ctx.sql, async (tx, erasing): Promise<EventsLanded> => {
    const held = await stillHeld(tx, grant, () => ctx.now());
    if (
      held === undefined ||
      held.event_version !== grant.event_version ||
      held.event_ordinal !== grant.event_ordinal
    ) {
      return { status: "stale" };
    }
    await lockReceived(tx, held.origin, held.source_id, erasing);
    const erased = await erasedAmong(tx, held, taken, receivedAt, erasing);
    const kept = taken.filter((event) => !erased.has(event));
    await tx`
      INSERT INTO conditions.peer_event
        (grant_ref, epoch, version, ordinal, position, operation, class, record_id, revision,
         journalled_at, received_at, reason, record)
      SELECT ${held.ref}, ${held.epoch}, e.version, e.ordinal, e.position, e.operation, e.class, e.id,
             e.revision, e.at, ${receivedAt}, e.reason, e.record
        FROM jsonb_to_recordset(${JSON.stringify(kept)}::text::jsonb)
          AS e(version bigint, ordinal integer, position bigint, operation text, class text, id text,
               revision integer, at timestamptz, reason text, record jsonb)
      ON CONFLICT DO NOTHING`;
    const gaps = [...page.gaps, ...holes];
    for (const gap of gaps) {
      await tx`
        INSERT INTO conditions.peer_event_gap
          (grant_ref, epoch, after_version, after_ordinal, through_version, through_ordinal,
           reason, class, noted_at)
        VALUES (${held.ref}, ${held.epoch}, ${gap.after.version}, ${gap.after.ordinal},
                ${gap.through.version}, ${gap.through.ordinal}, ${gap.reason}, ${gap.class ?? ""},
                ${receivedAt})
        ON CONFLICT DO NOTHING`;
    }
    await tx`
      UPDATE conditions.peer_grant
         SET event_version = ${page.through.version}, event_ordinal = ${page.through.ordinal}
       WHERE ref = ${held.ref}`;
    return { status: "landed", events: kept.length, gaps: gaps.length, refused };
  }) as Promise<EventsLanded>;
}
