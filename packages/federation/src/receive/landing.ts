import { CROWD_SOURCE_ID } from "@openconditions/core";
import type { RecordClass } from "@openconditions/model";
import { lockPeerErasures, sharePeerErasures } from "@openconditions/storage";
import type postgres from "postgres";
import { cappedEvidence } from "../contract/evidence.js";
import {
  answersNames,
  type CurrentPage,
  type CurrentRequest,
  type EventGap,
  type EventPosition,
  type EventsPage,
  type EventsRequest,
  type Interval,
  LAST_ORDINAL,
  type Place,
  validIntervalPositions,
} from "../contract/messages.js";
import { classesOf, eventClassesOf } from "../contract/selection.js";
import { closeGrants, settleAuthority } from "./authority.js";
import { DisposalPending } from "./disposal.js";
import { erasedAmong, landWithErasures } from "./erasures.js";
import {
  type HeldGrant,
  lockGrant,
  needsCurrentWalk,
  newWalk,
  projectionKey,
  type ReceiverContext,
  stillHeld,
  takeEvidence,
  transferringGrants,
  voidBaseline,
  type WalkState,
} from "./grants.js";
import {
  admitEvent,
  admitItem,
  ConflictingBody,
  type ItemSource,
  type StoredItems,
  storeItems,
  type TakenEvent,
  type TakenItem,
} from "./items.js";
import {
  canLand,
  canRepair,
  canServe,
  grantClock,
  nextCheck,
  withinOverlapBudget,
} from "./schedule.js";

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
  /** A continuous subscription must fit the scheduler before its first display. */
  scheduled?: boolean;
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
      released?: boolean;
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
    if (!validIntervalPositions(interval)) return "inconsistent interval positions";
    if (interval.items.some((item) => item.version > page.version))
      return "a record is newer than its page";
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
  if (!answersNames(request, page)) return undefined;
  const answers = new Map<RecordClass, NamedAnswer>();
  const settle = (place: Place): NamedAnswer => {
    const answer = answers.get(place.class) ?? { items: [], settled: [] };
    answers.set(place.class, answer);
    answer.settled.push(place.at);
    return answer;
  };
  for (const body of page.bodies ?? []) settle(body).items.push(body);
  for (const place of page.gone ?? []) settle(place);
  for (const place of page.withheld ?? []) settle(place);
  return answers;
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
  reclaiming = false,
): Promise<void> {
  if (erasing) await lockPeerErasures(tx);
  else await sharePeerErasures(tx);
  const [row] = await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`peer:${origin}:${sourceId}`}, 0)),
           EXISTS (SELECT FROM conditions.peer_erasure WHERE origin=${origin}) AS disposing`;
  if (row?.disposing && !reclaiming) throw new DisposalPending(origin);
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
    INSERT INTO conditions.peer_mark AS held (grant_ref, mark_revision, class, position, version)
    SELECT ${ref}, (SELECT mark_revision FROM conditions.peer_grant WHERE ref = ${ref}),
           ${cls}, e.at, max(e.version)
      FROM jsonb_to_recordset(${JSON.stringify(ends)}::text::jsonb) AS e(at bigint, version bigint)
     GROUP BY e.at
    ON CONFLICT (grant_ref, mark_revision, class, position) DO UPDATE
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
       AND m.mark_revision = (SELECT mark_revision FROM conditions.peer_grant WHERE ref = ${ref})
       AND m.position = ANY(${items.map((item) => item.at)}::bigint[])`;
  const ended = new Map(rows.map((row) => [Number(row.position), Number(row.version)]));
  return items.filter((item) => item.version > (ended.get(item.at) ?? -1));
}

export const itemSource = (
  grant: HeldGrant,
  ctx: Pick<PageContext, "peerVersions">,
  receivedAt: string,
): ItemSource => ({
  origin: grant.origin,
  sourceId: grant.source_id,
  selection: grant.selection,
  projection: projectionKey(grant.terms),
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
    const gone = held.walk.gone?.version === page.version ? [...held.walk.gone.places] : [];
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
      await joinMembers(tx, held, cls, stored);
      for (const item of kept) received = Math.max(received, item.version);
      return kept;
    };
    for (const { cls, settled, items } of named) {
      const kept = new Set((await store(cls, items)).map((item) => item.at));
      // A newer cancellation or erasure can settle a named position even
      // when the response, already on its way, still supplied the old body.
      const absent = [...settled].filter((at) => !kept.has(at));
      gone.push(...absent.map((at) => ({ class: cls, at })));
      left(cls, await leaveAt(tx, held, cls, page.version, absent));
      found(cls, (at) => settled.has(at));
    }
    const absentAtCut = new Set(gone.map((place) => `${place.class} ${place.at}`));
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
      const whole = interval.mode === "whole";
      const since = whole ? null : walk.baseVersion;
      if (since === null || held.received_version > since) {
        const renewed = (interval.renewals ?? []).flatMap((group) => group.at);
        const gone = await leaveUnstated(
          tx,
          held,
          interval,
          [...stated, ...renewed, ...(interval.ends ?? [])],
          since,
          page.version,
          Math.max(0, MAX_DROPPED - counts.ended),
        );
        if (gone === undefined) {
          // A sparse page can cover an arbitrarily large old population.
          // Hide the grant at once. Its replacement ignores all old baselines.
          await voidBaseline(tx, held.ref, "repair");
          await dropOrphans(tx, ended);
          return {
            status: "landed",
            ...counts,
            refused,
            erased: erased.size,
            withheld,
            done: false,
          };
        }
        left(cls, gone);
      }
      if (whole) {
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
    }
    await dropOrphans(tx, ended);
    let released = false;
    // Re-read under lock: a check may have shortened this walk while the page was in flight.
    const evidence = cappedEvidence(held.walk.evidence, page.evidence);
    const last = page.intervals.at(-1);
    const lost = Object.values(missing).reduce((sum, at) => sum + at.length, 0);
    if (lost > MAX_MISSING || gone.length > MAX_MISSING) {
      // Bound the retry list during the walk too. A full read needs no named answers.
      const whole = { ...newWalk(null, receivedAt), overlapSince: held.walk.overlapSince };
      await tx`
        UPDATE conditions.peer_grant
           SET walk = ${tx.json(whole as never)}, missing = '{}', received_version = ${received}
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
      };
      await tx`
        UPDATE conditions.peer_grant
           SET walk = ${tx.json(next as never)}, missing = ${tx.json(missing)},
               received_version = ${received}
         WHERE ref = ${held.ref}`;
      await takeEvidence(tx, held.ref, evidence, false);
    } else {
      released = await finishWalk(tx, held, page, page.done, {
        ctx,
        walk: held.walk,
        evidence,
        missing,
        received,
        receivedAt,
      });
    }
    return {
      status: "landed",
      ...counts,
      refused,
      erased: erased.size,
      withheld,
      done: page.done !== undefined,
      ...(released ? { released } : {}),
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
    walk: WalkState;
    evidence: CurrentPage["evidence"];
    missing: Record<string, number[]>;
    received: number;
    receivedAt: string;
    ctx: PageContext;
  },
): Promise<boolean> {
  if (Object.keys(state.missing).length > 0) {
    // Ask for the missing bodies from the last proven base. Until they arrive,
    // a shorter deadline applies but nothing renews the whole source.
    const retry =
      state.walk.overlapSince === undefined
        ? null
        : { ...newWalk(held, state.receivedAt), overlapSince: state.walk.overlapSince };
    await tx`
      UPDATE conditions.peer_grant
         SET walk = ${retry === null ? null : tx.json(retry as never)}, missing = ${tx.json(state.missing)},
             received_version = ${state.received}
       WHERE ref = ${held.ref}`;
    await takeEvidence(tx, held.ref, state.evidence, false);
    return false;
  }
  await tx`
    DELETE FROM conditions.peer_mark WHERE ctid IN (
      SELECT ctid FROM conditions.peer_mark
       WHERE grant_ref = ${held.ref} AND version <= ${page.startVersion}
       LIMIT ${MAX_DROPPED})`;
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'current', reason = NULL, walk = NULL, base = ${done.base},
           base_version = ${page.startVersion}, base_at = ${page.at}, boundary_at = ${done.boundary},
           received_version = ${state.received},
           missing = '{}', refused = 0, walked_at = ${state.receivedAt}
     WHERE ref = ${held.ref}`;
  await takeEvidence(tx, held.ref, state.evidence, true);
  const now = state.ctx.now();
  const at = Date.parse(now);
  const transferring =
    held.source_id === CROWD_SOURCE_ID ? [] : await transferringGrants(tx, held.source_id, now);
  const completed =
    transferring.find((g) => g.ref === held.ref) ??
    (state.ctx.scheduled ? await lockGrant(tx, held.ref, now) : undefined);
  // What is shown already may lose one overdue record. What is not must first keep them all.
  const serving = held.state === "current" && !transferring.length;
  const fits = (grant: HeldGrant) => (serving ? canServe(grant, at) : canBegin(grant, at));
  const lands = serving ? canRepair : canLand;
  // An active reader covers the previous change as its base advances. A
  // handover still owes the original quiet cut, even through a restart.
  const progress = !transferring.length && page.startVersion > (held.base_version ?? -1);
  // An exit may have arrived after the publisher made even a single-page answer.
  const overlap =
    Math.max(page.version, state.received) > page.startVersion
      ? {
          ...newWalk({ base: done.base, base_version: page.startVersion }, now),
          overlapSince: progress
            ? state.walk.startedAt
            : (state.walk.overlapSince ?? state.walk.startedAt),
        }
      : null;
  // An existing reader may need one overlap to recover a proof that
  // already lapsed. Further changes cannot keep deferring admission.
  const repair = serving && overlap !== null && state.walk.overlapSince === undefined;
  if (
    completed &&
    (!withinOverlapBudget(held, at) ||
      (overlap !== null && !lands({ ...completed, walk: overlap }, at)) ||
      (!repair && !fits(completed)))
  ) {
    await closeGrants(tx, [held.ref], "released", now);
    return true;
  }
  if (overlap !== null) {
    // Queue the next scan from the first page's version in the same commit.
    await tx`UPDATE conditions.peer_grant SET walk = ${tx.json(overlap as never)} WHERE ref = ${held.ref}`;
    return false;
  }
  await settleTransfer(tx, held.source_id, transferring, now);
  return false;
}

/** Whether a selection can be shown from now on and lose no record to one lost answer. */
const canBegin = (grant: HeldGrant, at: number) => nextCheck(grantClock(grant), at).keepsDeadline;

/** Shows the chosen origin once all that is read for it, under any name of the source, can be kept. */
async function settleTransfer(
  tx: Tx,
  sourceId: string,
  grants: readonly (HeldGrant & { readable: boolean })[],
  now: string,
): Promise<void> {
  const ready = grants.every(
    (g) =>
      !needsCurrentWalk(g) &&
      g.readable &&
      canBegin(g, Date.parse(now)) &&
      (g.keep_events || !eventClassesOf(g.selection).length),
  );
  if (grants.length > 0 && ready) await settleAuthority(tx, sourceId, now);
}

/**
 * Finishes a switch of origin that waits for no page any more: what it waited
 * for is no longer wanted, or a check just proved again what had been read.
 */
export async function settleChecked(ctx: ReceiverContext, grant: HeldGrant): Promise<void> {
  await ctx.sql.begin(async (tx) => {
    const held = await stillHeld(tx, grant, () => ctx.now(), { settles: true });
    if (held === undefined) return;
    const now = ctx.now();
    const transferring = await transferringGrants(tx, held.source_id, now);
    await settleTransfer(tx, held.source_id, transferring, now);
  });
}

/** Has the grant hold the items, writing no row that says so already. */
export async function joinMembers(
  tx: Tx,
  held: HeldGrant,
  cls: RecordClass,
  { members }: StoredItems,
): Promise<void> {
  const params = [JSON.stringify(members), held.ref, cls, held.baseline] as never[];
  const wanted = `jsonb_to_recordset($1::text::jsonb) AS n(item bigint, position bigint, version bigint,
    expires_at timestamptz, ends_at timestamptz, previous bigint, previous_expiry timestamptz, compatible boolean)`;
  // Only siblings that held the previous body at this exact position can
  // follow it. Their own proofs never lengthen on another grant's authority.
  if (members.some((m) => m.previous !== null && m.previous < m.version)) {
    await tx.unsafe(
      `UPDATE conditions.peer_member m
          SET shared_version = CASE WHEN n.compatible AND m.position = n.position THEN n.version END,
              expires_at = CASE WHEN m.renewed_version >= n.version THEN m.expires_at
                                ELSE LEAST(m.expires_at, n.expires_at) END
         FROM ${wanted}
        WHERE m.class = $3 AND m.item = n.item AND m.shared_version = n.previous
          AND n.previous < n.version AND m.grant_ref <> $2`,
      params.slice(0, 3),
    );
  }
  // A position is one row's of the publisher's: whatever else stood there is gone.
  const displaced = await tx.unsafe<{ item: number }[]>(
    `DELETE FROM conditions.peer_member m USING ${wanted}
      WHERE m.grant_ref = $2 AND m.class = $3 AND m.position = n.position AND m.item <> n.item
        AND (m.baseline <> $4 OR m.body_version <= n.version)
      RETURNING m.item::float8 AS item`,
    params,
  );
  await tx.unsafe(
    `INSERT INTO conditions.peer_member AS held
       (grant_ref, class, item, position, baseline, body_version, shared_version, expires_at, ends_at)
     SELECT $2, $3, n.item, n.position, $4, n.version,
            CASE WHEN n.previous IS NULL OR n.version >= n.previous THEN n.version
                 WHEN n.compatible AND EXISTS (
                   SELECT 1 FROM conditions.peer_member m
                    WHERE m.class = $3 AND m.item = n.item AND m.position = n.position
                      AND m.shared_version = n.previous) THEN n.previous END,
            LEAST(CASE WHEN $3 = 'observation' THEN n.ends_at END, n.expires_at,
                  CASE WHEN n.previous > n.version THEN n.previous_expiry END), n.ends_at
       FROM ${wanted}
      WHERE NOT EXISTS (
        SELECT 1 FROM conditions.peer_member m
         WHERE m.grant_ref = $2 AND m.class = $3 AND m.item = n.item AND m.baseline = $4
           AND m.position = n.position AND m.body_version = n.version)
     ON CONFLICT (grant_ref, class, item) DO UPDATE
       SET position = excluded.position, baseline = excluded.baseline,
           body_version = excluded.body_version, shared_version = excluded.shared_version,
           renewed_version = NULL, expires_at = excluded.expires_at, ends_at = excluded.ends_at
       WHERE held.baseline <> excluded.baseline OR held.body_version <= excluded.body_version`,
    params,
  );
  // A replacement may have moved the last membership to a new projection.
  // Reclamation can only find rows that still have a membership.
  if (displaced.length) await dropOrphans(tx, new Map([[cls, displaced.map((m) => m.item)]]));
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

/**
 * A whole interval replaces its membership. Changes can only contradict
 * provisional members newer than the base. Both preserve newer deliveries.
 * Probe one extra position before deleting so the caller can invalidate a
 * large difference in constant work, leaving old rows for reclamation.
 */
async function leaveUnstated(
  tx: Tx,
  held: HeldGrant,
  interval: Interval,
  stated: number[],
  since: number | null,
  version: number,
  budget: number,
): Promise<number[] | undefined> {
  const rows = await tx<{ position: number }[]>`
    SELECT m.position::float8 AS position FROM conditions.peer_member m
     WHERE m.grant_ref = ${held.ref} AND m.class = ${interval.class}
       AND m.position > ${interval.after} AND m.position <= ${interval.through}
       AND m.position <> ALL(${stated}::bigint[]) AND m.baseline = ${held.baseline}
       AND m.body_version > ${since ?? -1} AND m.body_version <= ${version}
     LIMIT ${budget + 1}`;
  if (rows.length > budget) return undefined;
  return leaveAt(
    tx,
    held,
    interval.class,
    version,
    rows.map((row) => row.position),
  );
}

/** Moves the deadlines of records held; returns the positions of those that are not. */
async function renew(
  tx: Tx,
  held: HeldGrant,
  cls: RecordClass,
  renewals: NonNullable<Interval["renewals"]>,
  version: number,
): Promise<number[]> {
  if (!renewals.length) return [];
  const positions = renewals.flatMap(({ expiresAt, at }) =>
    at.map((position) => ({ position, expires_at: expiresAt })),
  );
  const reading = cls === "observation";
  const rows = await tx<{ position: number }[]>`
    UPDATE conditions.peer_member m
       SET expires_at = LEAST(r.expires_at, ${reading ? tx`b.valid_until` : null}::timestamptz,
                             CASE WHEN b.version > ${version} THEN b.expires_at END),
           renewed_version = ${version}
      FROM jsonb_to_recordset(${JSON.stringify(positions)}::text::jsonb)
        AS r(position bigint, expires_at timestamptz),
        ${reading ? tx`conditions.peer_reading` : tx`conditions.peer_record`} b
     WHERE m.grant_ref = ${held.ref} AND m.class = ${cls} AND m.baseline = ${held.baseline}
       AND m.position = r.position AND m.item = ${reading ? tx`b.series` : tx`b.ref`}
       AND m.shared_version = b.version AND b.epoch = ${held.epoch}
       AND m.body_version <= ${version}
    RETURNING m.position::float8 AS position`;
  const found = new Set(rows.map((row) => row.position));
  return positions.flatMap(({ position }) => (found.has(position) ? [] : [position]));
}

export type EventsLanded =
  | { status: "landed"; events: number; gaps: number; refused: { id: string; reason: string }[] }
  | { status: "stale" }
  | { status: "malformed"; reason: string };

export const later = (
  a: { version: number; ordinal: number },
  b: { version: number; ordinal: number },
) => a.version > b.version || (a.version === b.version && a.ordinal > b.ordinal);

/** The stretch of a single event: nothing lies between the two positions. */
const stretchOf = (at: EventPosition): Pick<EventGap, "after" | "through"> => ({
  after:
    at.ordinal > 0
      ? { version: at.version, ordinal: at.ordinal - 1 }
      : { version: at.version - 1, ordinal: LAST_ORDINAL },
  through: at,
});

/**
 * Lands one page of a grant's events, in its history and nowhere else: what a
 * closure was a week ago neither closes the road again nor keeps a record
 * alive. The page has to go on from the last event held. A stretch can be read
 * again after an erasure took a body out of it. What is held of it stays.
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
    holes.push({ reason: "refused", ...stretchOf(event.at), class: event.class });
  }
  return landWithErasures(ctx.sql, async (tx, erasing): Promise<EventsLanded> => {
    const held = await stillHeld(tx, grant, () => ctx.now());
    if (
      !held?.keep_events ||
      eventClassesOf(held.selection).length === 0 ||
      held.history_revision !== grant.history_revision ||
      held.dependency_revision !== grant.dependency_revision ||
      held.event_version !== grant.event_version ||
      held.event_ordinal !== grant.event_ordinal
    ) {
      return { status: "stale" };
    }
    await lockReceived(tx, held.origin, held.source_id, erasing);
    const erased = await erasedAmong(tx, held, taken, receivedAt, erasing);
    const kept = taken.filter((event) => !erased.has(event));
    const referring = taken.filter((event) => erased.get(event) === "refers");
    const again = await noteReferring(tx, held, referring, receivedAt);
    await tx`
      INSERT INTO conditions.peer_event
        (grant_ref, history_revision, dependency_revision, epoch, version, ordinal, position, operation, class, record_id, revision,
         journalled_at, received_at, reason, record)
      SELECT ${held.ref}, ${held.history_revision},
             CASE WHEN e.record ? 'subject' OR e.record ? 'relations' OR e.record #> '{provenance,derivedFrom}' IS NOT NULL
               THEN ${held.dependency_revision}::bigint ELSE 0 END,
             ${held.epoch}, e.version, e.ordinal, e.position, e.operation, e.class, e.id,
             e.revision, e.at, ${receivedAt}, e.reason, e.record
        FROM jsonb_to_recordset(${JSON.stringify(kept)}::text::jsonb)
          AS e(version bigint, ordinal integer, position bigint, operation text, class text, id text,
               revision integer, at timestamptz, reason text, record jsonb)
       WHERE NOT EXISTS (
         SELECT FROM conditions.peer_event p
          WHERE p.grant_ref = ${held.ref} AND p.history_revision = ${held.history_revision}
            AND p.dependency_revision IN (0, ${held.dependency_revision}) AND p.epoch = ${held.epoch}
            AND p.version = e.version AND p.ordinal = e.ordinal)
      ON CONFLICT DO NOTHING`;
    // The page speaks for every single event of its stretch. One it gives after
    // all is no gap any more, and one it still cannot give it says again.
    await tx`
      DELETE FROM conditions.peer_event_gap g
       WHERE g.grant_ref = ${held.ref} AND g.history_revision = ${held.history_revision}
         AND g.epoch = ${held.epoch} AND g.reason IN ('refused', 'oversize', 'unproven')
         AND (g.after_version, g.after_ordinal) >= (${after.version}::bigint, ${after.ordinal}::integer)
         AND (g.through_version, g.through_ordinal) <=
             (${page.through.version}::bigint, ${page.through.ordinal}::integer)
         AND NOT EXISTS (
           SELECT FROM jsonb_to_recordset(${JSON.stringify(referring)}::text::jsonb)
                    AS r(version bigint, ordinal integer)
            WHERE r.version = g.through_version AND r.ordinal = g.through_ordinal)`;
    const gaps = [...page.gaps, ...holes];
    for (const gap of gaps) {
      await tx`
        INSERT INTO conditions.peer_event_gap AS held
          (grant_ref, history_revision, epoch, after_version, after_ordinal, through_version, through_ordinal,
           reason, class, noted_at)
        VALUES (${held.ref}, ${held.history_revision}, ${held.epoch}, ${gap.after.version}, ${gap.after.ordinal},
                ${gap.through.version}, ${gap.through.ordinal}, ${gap.reason}, ${gap.class ?? ""},
                ${receivedAt})
        ON CONFLICT (grant_ref, history_revision, epoch, after_version, after_ordinal, reason, class)
        DO UPDATE SET through_version = excluded.through_version,
                      through_ordinal = excluded.through_ordinal, noted_at = excluded.noted_at
          WHERE (held.through_version, held.through_ordinal) <
                (excluded.through_version, excluded.through_ordinal)`;
    }
    const through = again ?? page.through;
    await tx`
      UPDATE conditions.peer_grant
         SET event_version = ${through.version}, event_ordinal = ${through.ordinal}
       WHERE ref = ${held.ref}`;
    return {
      status: "landed",
      events: kept.length,
      gaps: gaps.length + referring.length,
      refused,
    };
  }) as Promise<EventsLanded>;
}

/**
 * Notes as gaps the events whose signed body refers to an erased record. They
 * are the holder's all the same, and their publisher may have made the page
 * before it took the reference out. Returns where to read on from so that they
 * are told again, which is before the first one not noted yet. One that comes
 * back as it was stays a gap, so a publisher that keeps the reference holds up
 * nothing behind it.
 */
async function noteReferring(
  tx: Tx,
  held: HeldGrant,
  events: readonly TakenEvent[],
  receivedAt: string,
): Promise<EventPosition | undefined> {
  if (events.length === 0) return undefined;
  const places = events.map(({ version, ordinal, class: cls }) => {
    const { after } = stretchOf({ version, ordinal });
    return {
      version,
      ordinal,
      class: cls,
      after_version: after.version,
      after_ordinal: after.ordinal,
    };
  });
  const fresh = await tx<EventPosition[]>`
    INSERT INTO conditions.peer_event_gap
      (grant_ref, history_revision, epoch, after_version, after_ordinal, through_version, through_ordinal,
       reason, class, noted_at)
    SELECT ${held.ref}, ${held.history_revision}, ${held.epoch}, r.after_version, r.after_ordinal,
           r.version, r.ordinal, 'refused', r.class, ${receivedAt}
      FROM jsonb_to_recordset(${JSON.stringify(places)}::text::jsonb)
        AS r(version bigint, ordinal integer, class text, after_version bigint, after_ordinal integer)
    ON CONFLICT DO NOTHING
    RETURNING through_version::float8 AS version, through_ordinal AS ordinal`;
  const [first, ...rest] = fresh;
  return (
    first && stretchOf(rest.reduce((at, other) => (later(at, other) ? other : at), first)).after
  );
}
