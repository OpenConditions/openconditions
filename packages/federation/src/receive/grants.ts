import { CROWD_SOURCE_ID } from "@openconditions/core";
import { GRANT_TTL_SEC, isInstanceHeld } from "@openconditions/core/server";
import { jcs, parseRecordId, type RecordClass, type Registry } from "@openconditions/model";
import { lockInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { cappedEvidence } from "../contract/evidence.js";
import {
  type ChecksAnswer,
  type ChecksRequest,
  type CurrentRequest,
  type EventPosition,
  type Evidence,
  type Grant,
  type GrantRefusal,
  type GrantsAnswer,
  type History,
  MAX_NAMED_BODIES,
  type Place,
} from "../contract/messages.js";
import {
  eventClassesOf,
  PROTOCOL_VERSION,
  Selection,
  selectionHash,
} from "../contract/selection.js";
import { isPeerBlocked } from "../peer-blocklist.js";
import { claimSource, closeGrants, heldAuthority, PURGED_REASONS } from "./authority.js";
import { shownUntil } from "./schedule.js";

/**
 * The grants this instance holds of its peers. A grant's row is the fence of
 * everything received under it: whatever lands takes the row's lock first and
 * is dropped when the grant, its generation, its epoch, the walk or the
 * choice of origin is another than it was asked for under, or when its time is
 * over by this instance's own clock.
 */

type Tx = postgres.TransactionSql;

export interface ReceiverContext {
  sql: postgres.Sql;
  registry: Registry;
  localInstanceId: string;
  now: () => string;
  /** Why a geometry cannot be right; none when it can. */
  implausible?: (geometry: unknown) => string[];
}

/** A walk under way, as it goes on after a restart. */
export interface WalkState {
  id: string;
  /** The page to ask for next. */
  page: number;
  /** The publisher's `next` of the last page landed. */
  next: string | null;
  /** The base the walk was begun from. */
  base: string | null;
  baseVersion: number | null;
  startVersion: number | null;
  /** The last interval landed: its class, and where it ended. */
  class: string | null;
  through: number;
  /** Local clock at the first request, retained through continuations and restart. */
  startedAt: number;
  /** Oldest scan that still needs a covering walk, in local epoch milliseconds. */
  overlapSince?: number;
  /** Exact named absences ahead of the scan at this cut. */
  gone?: { version: number; places: Place[] };
  /** The earliest limit of each part since page 1 was asked for, including checks crossing the walk. */
  evidence: Evidence | null;
  /** Why no page of it was taken since an instant; absent once one was. */
  unread?: { since: string; why: string };
}

export interface HeldGrant {
  ref: number;
  origin: string;
  source_id: string;
  selection: Selection;
  selection_hash: string;
  grant_id: string;
  generation: number;
  epoch: string;
  terms: Grant;
  authority_generation: number;
  state: "pending" | "current" | "closed";
  reason: string | null;
  baseline: number;
  base: string | null;
  base_version: number | null;
  boundary_at: Date | null;
  /** The first deadline another poll has to renew, among the records held as it was read. */
  deadline_at: Date | null;
  confirmation_until: Date | null;
  walk: WalkState | null;
  /** The latest version anything of it was received at. */
  received_version: number;
  missing: Record<string, number[]>;
  refused: number;
  /** The publisher's last poll the base covers, and how often it polled then; 0 while none is known. */
  polled_at: Date | null;
  poll_started_at: Date | null;
  cadence_sec: number;
  expires_at: Date;
  keep_events: boolean;
  history_revision: number;
  dependency_revision: number;
  event_version: number | null;
  event_ordinal: number | null;
  control_version: number | null;
  control_ordinal: number | null;
  controls_pending: boolean | null;
  control_revision: number;
  walked_at: Date | null;
  closed_at: Date | null;
  /** Read for a choice of origin that is not shown yet. */
  transferring: boolean;
}

/** `now` is the placeholder of the instant up to which a passed deadline no longer counts. */
const columns = (now: `$${number}`) =>
  [
    "ref::float8 AS ref",
    "origin, source_id, selection, selection_hash, grant_id::text AS grant_id, generation",
    "epoch::text AS epoch, terms, authority_generation::float8 AS authority_generation, state, reason",
    "baseline, base, base_version::float8 AS base_version, boundary_at, walk",
    // Read anew each time: an erasure or a sibling's page changes it without a walk.
    `(SELECT m.expires_at FROM conditions.peer_member m
     WHERE m.grant_ref = g.ref AND m.baseline = g.baseline AND g.state = 'current'
       AND m.shared_version IS NOT NULL AND m.expires_at IS NOT NULL
       AND m.expires_at > COALESCE(${now}::timestamptz, '-infinity')
       AND (m.ends_at IS NULL OR m.expires_at < m.ends_at)
     ORDER BY m.expires_at LIMIT 1) AS deadline_at`,
    "received_version::float8 AS received_version, missing, refused",
    "polled_at, poll_started_at, cadence_sec, expires_at",
    `CASE WHEN source_id <> 'crowd' THEN LEAST(
      CASE WHEN selection->'coverage' ? 'observation' THEN readings_until END,
      CASE WHEN selection->'coverage' ? 'offer' THEN offers_until END,
      CASE WHEN selection->'coverage' ?| ARRAY['feature','situation'] THEN records_until END)
    END AS confirmation_until`,
    "conditions.peer_source_allows(source_id, 'keep') AS keep_events",
    "history_revision::float8 AS history_revision, dependency_revision::float8 AS dependency_revision",
    "event_version::float8 AS event_version, event_ordinal",
    "control_version::float8 AS control_version, control_ordinal, controls_pending",
    "control_revision::float8 AS control_revision, walked_at, closed_at",
    `EXISTS (SELECT FROM conditions.source_authority a
     WHERE a.source_id = g.source_id AND a.origin = g.origin AND a.generation = g.authority_generation
       AND a.shown_generation < a.generation) AS transferring`,
  ].join(", ");

/**
 * The grants held of a peer; with `closed`, also those that ended and may still
 * be told of erasures. Deadlines that passed by `now` are left out; without it none is.
 */
export async function heldGrants(
  sql: postgres.Sql | Tx,
  origin: string,
  opts: { closed?: boolean; now?: string } = {},
): Promise<HeldGrant[]> {
  return sql.unsafe<HeldGrant[]>(
    `SELECT ${columns("$2")} FROM conditions.peer_grant g
      WHERE g.origin = $1 ${opts.closed === true ? "" : "AND g.state <> 'closed'"} ORDER BY g.ref`,
    [origin, opts.now ?? null],
  );
}

/** Recheck every sibling at handover. The choice is already locked across its local aliases. */
export async function transferringGrants(tx: Tx, sourceId: string, now: string) {
  return tx.unsafe<(HeldGrant & { readable: boolean })[]>(
    `SELECT ${columns("$2")}, conditions.peer_source_allows(g.source_id, 'read') AS readable
     FROM conditions.peer_grant g
      WHERE EXISTS (SELECT FROM conditions.source_authority a
       JOIN conditions.source_authority s USING (logical_id)
       WHERE a.source_id=$1 AND a.origin IS NOT NULL AND a.shown_generation<a.generation
         AND s.source_id=g.source_id AND s.origin=g.origin AND s.generation=g.authority_generation
         AND g.selection_hash=ANY(s.required_selections))
      ORDER BY g.ref`,
    [sourceId, now],
  );
}

/** Takes a grant's lock and reads it as it is now, its deadline as {@link heldGrants} does. */
export async function lockGrant(tx: Tx, ref: number, now?: string): Promise<HeldGrant | undefined> {
  const [row] = await tx.unsafe<HeldGrant[]>(
    `SELECT ${columns("$2")} FROM conditions.peer_grant g WHERE g.ref = $1 FOR UPDATE`,
    [ref, now ?? null],
  );
  return row;
}

/**
 * Takes the locks of every grant of a source that an erasure may write to, in
 * one order. Before the erasures' own lock, as every landing takes its grant's:
 * one that waits for the erasure holds nothing the erasure needs.
 */
export const lockSourceGrants = (
  tx: Tx,
  { origin, source_id: sourceId }: Pick<HeldGrant, "origin" | "source_id">,
) =>
  tx`SELECT 1 FROM conditions.peer_grant g
      WHERE g.origin = ${origin} AND g.source_id = ${sourceId} ORDER BY g.ref FOR UPDATE`;

/**
 * Whether what was asked for under `asked` may still land at `at`, this
 * instance's own clock: the same grant, generation, epoch and baseline, its time
 * not over, the origin still the one chosen by the same choice, and the peer not
 * blocked here meanwhile. The choice is locked with the grant until the landing
 * commits, and before it, as whoever changes the choice does: that closes the
 * grants after it. A landing that ends a walk (`settles`) may complete a choice.
 */
export async function stillHeld(
  tx: Tx,
  asked: Pick<
    HeldGrant,
    "ref" | "source_id" | "grant_id" | "generation" | "epoch" | "baseline" | "control_revision"
  >,
  at: () => string,
  opts: { settles?: boolean; checking?: boolean } = {},
): Promise<HeldGrant | undefined> {
  const chosen =
    asked.source_id === CROWD_SOURCE_ID
      ? undefined
      : await heldAuthority(tx, asked.source_id, opts);
  const now = await lockGrant(tx, asked.ref);
  if (
    now === undefined ||
    now.state === "closed" ||
    now.expires_at.getTime() <= Date.parse(at()) ||
    now.grant_id !== asked.grant_id ||
    now.generation !== asked.generation ||
    now.epoch !== asked.epoch ||
    (!opts.checking &&
      (now.controls_pending !== false || now.control_revision !== asked.control_revision)) ||
    now.baseline !== asked.baseline
  ) {
    return undefined;
  }
  if (
    now.source_id !== CROWD_SOURCE_ID &&
    (chosen?.origin !== now.origin || chosen.generation !== now.authority_generation)
  ) {
    return undefined;
  }
  const [allowed] = await tx`SELECT 1 WHERE NOT conditions.instance_is_held()
    AND ${now.expires_at} > conditions.trusted_now()
    AND NOT EXISTS (SELECT FROM conditions.federation_blocklist WHERE peer_id=${now.origin})`;
  return allowed ? now : undefined;
}

/**
 * Voids what a grant's holder has read under it: everything of it is hidden by
 * this commit, and shown again only once it has been read whole anew.
 */
export async function voidBaseline(tx: Tx, ref: number | number[], reason: string): Promise<void> {
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'pending', reason = ${reason}, baseline = baseline + 1, base = NULL,
           base_version = NULL, base_at = NULL, boundary_at = NULL, walk = NULL,
           polled_at = NULL, poll_started_at = NULL, cadence_sec = 0, readings_until = NULL, offers_until = NULL,
           records_until = NULL, received_version = 0, missing = '{}'::jsonb
     WHERE ref = ANY(${typeof ref === "number" ? [ref] : ref}::bigint[]) AND state <> 'closed'`;
}

/**
 * Hides grants whose bodies may name what was erased, until a walk from the
 * base each has, if any, or a check that finds nothing changed since then: both
 * say by themselves what stands. What was asked for before counts no more.
 */
export async function hideUntilRead(tx: Tx, refs: readonly number[], reason: string) {
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'pending', reason = ${reason}, walk = NULL, control_revision = control_revision + 1
     WHERE ref = ANY(${refs as number[]}::bigint[]) AND state <> 'closed'`;
}

/** An answer of an installation that another one of the same instance has replaced. */
export class ReplacedInstallation extends Error {}

/** How far ahead of this clock a history may have begun: as far as two clocks may differ, and some. */
const HISTORY_SKEW_MS = 60_000;

/**
 * Takes an answer's history for the peer's, unless one that began later was
 * seen before: a restored instance and the one it was restored from go by one
 * name and sign with one key, and the earlier one's answers would undo the
 * later one's. Every answer is held to it before anything else of it is read.
 * One that says it begins in the future is refused: taken over, it would shut
 * out whatever replaces it until then.
 *
 * A later history voids all that was received under the one before, open
 * grants and ended ones, in the transaction that takes it: nobody can tell any
 * more what was erased of it. What is still wanted is asked for anew, and its
 * events begin anew with it. Returns whether the history was replaced.
 */
export async function takeHistory(
  sql: postgres.Sql,
  origin: string,
  { epoch, startedAt }: History,
  now: string,
): Promise<boolean> {
  const [seen] = await sql<{ epoch: string }[]>`
    SELECT epoch::text AS epoch FROM conditions.peer_history WHERE peer_instance_id = ${origin}`;
  if (seen?.epoch === epoch) return false;
  if (Date.parse(startedAt) > Date.parse(now) + HISTORY_SKEW_MS) {
    throw new Error(
      `${origin} answers from a history that begins ${startedAt}, which is not yet: its clock was ahead when it began`,
    );
  }
  return sql.begin(async (tx) => {
    await lockPeer(tx, origin);
    const [known] = await tx<{ epoch: string; started_at: Date }[]>`
      SELECT epoch::text AS epoch, started_at FROM conditions.peer_history
       WHERE peer_instance_id = ${origin}`;
    if (known?.epoch === epoch) return false;
    if (known !== undefined && known.started_at.getTime() >= Date.parse(startedAt)) {
      throw new ReplacedInstallation(
        `${origin} answers from a history begun ${startedAt}, and one begun ${known.started_at.toISOString()} was seen: two installations run as ${origin}, and this one is the earlier`,
      );
    }
    await tx`
      INSERT INTO conditions.peer_history (peer_instance_id, epoch, started_at, seen_at)
      VALUES (${origin}, ${epoch}, ${startedAt}, ${now})
      ON CONFLICT (peer_instance_id) DO UPDATE SET epoch = excluded.epoch,
        started_at = excluded.started_at, seen_at = excluded.seen_at`;
    if (known === undefined) return false;
    const held = await heldGrants(tx, origin, { closed: true });
    await closeGrants(
      tx,
      held.map((grant) => grant.ref),
      "restored",
      now,
    );
    return true;
  }) as Promise<boolean>;
}

/** Serializes what changes which grants a peer is held to. */
const lockPeer = (tx: Tx, origin: string) =>
  tx`SELECT pg_advisory_xact_lock(hashtextextended(${`peer_grant:${origin}`}, 0))`;

/**
 * The configured selection set, including unsupported or refused products,
 * fences an explicit switch. A narrower one may leave only what was read
 * already, under any name of the source: its next check finishes the switch.
 */
async function requireSelections(tx: Tx, origin: string, wanted: readonly WantedSource[]) {
  const scopes = wanted.map(({ selection }) => ({
    source: selection.source,
    hash: selectionHash(selection),
  }));
  await tx`
    WITH wanted AS (
      SELECT source, array_agg(DISTINCT hash ORDER BY hash) AS hashes
      FROM jsonb_to_recordset(${JSON.stringify(scopes)}::text::jsonb) AS w(source text, hash text)
      GROUP BY source
    ), required AS (
      SELECT a.source_id, COALESCE(w.hashes, '{}'::text[]) AS hashes
      FROM conditions.source_authority a LEFT JOIN wanted w ON w.source = a.source_id
      WHERE a.origin = ${origin} AND a.shown_generation < a.generation
    )
    UPDATE conditions.source_authority a SET required_selections = r.hashes
      FROM required r WHERE a.source_id = r.source_id AND a.required_selections <> r.hashes`;
}

/** What an instance asks a peer for of one source, with the ids it is known by here. */
export interface WantedSource {
  selection: Selection;
  aliases?: readonly string[];
}

export type GrantOutcome = { source: string; selectionHash: string } & (
  | { status: "held" | "taken" | "renewed" | "replaced"; ref: number }
  | { status: "refused"; reason: string; detail: string }
  /** The source is this instance's own or another peer's: the operator has to choose. */
  | { status: "conflict"; reason: "collected_here" | "other_origin"; by: string }
  | { status: "malformed"; detail: string }
);

/** What is asked of each peer, by instance id: everything this instance wants to read of others. */
export type Configured = ReadonlyMap<string, readonly WantedSource[]>;

export interface Reconciled {
  /** Grants whose time was over. */
  expired: number;
  /** Grants that nothing configured asks for any more. */
  released: number;
  /** Grants of instances that are peers no longer, of which nothing is kept. */
  untrusted: number;
}

/**
 * Brings the grants held here to what this instance is configured to read and
 * to its own clock, whatever any peer answers or whether one answers at all. It
 * runs before anything is asked of a peer, and again with every clean-up.
 */
export async function reconcileGrants(
  sql: postgres.Sql,
  configured: Configured,
  peers: readonly string[],
  now: string,
): Promise<Reconciled> {
  const wanted = [...configured].flatMap(([origin, sources]) =>
    sources.map(({ selection }) => ({
      origin,
      source: selection.source,
      hash: selectionHash(selection),
    })),
  );
  return sql.begin(async (tx) => {
    for (const [origin, selections] of configured) await requireSelections(tx, origin, selections);
    const close = async (where: postgres.PendingQuery<postgres.Row[]>, reason: string) => {
      const rows = await tx<{ ref: string }[]>`
        SELECT g.ref::text AS ref FROM conditions.peer_grant g WHERE ${where} ORDER BY g.ref FOR UPDATE`;
      await closeGrants(
        tx,
        rows.map((row) => Number(row.ref)),
        reason,
        now,
      );
      return rows.length;
    };
    return {
      untrusted: await close(
        tx`g.origin <> ALL(${peers as string[]}::text[])
           AND (g.state <> 'closed' OR g.reason <> ALL(${[...PURGED_REASONS]}::text[]))`,
        "untrusted",
      ),
      expired: await close(tx`g.state <> 'closed' AND g.expires_at <= ${now}`, "expired"),
      released: await close(
        tx`g.state <> 'closed' AND NOT EXISTS (
             SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(wanted)}::text::jsonb)
                      AS w(origin text, source text, hash text)
              WHERE w.origin = g.origin AND w.source = g.source_id AND w.hash = g.selection_hash)`,
        "released",
      ),
    };
  }) as Promise<Reconciled>;
}

/** What is wrong with a grant as the answer to what was asked; undefined when nothing is. */
function mismatchOf(now: string, selection: Selection, grant: Grant): string | undefined {
  if (grant.source !== selection.source) return `the grant is of ${grant.source}`;
  if (grant.selection !== selectionHash(selection)) {
    return "the grant selects something else than was asked for";
  }
  if (jcs(grant.uses) !== jcs(Selection.parse(selection).uses ?? ["display"])) {
    return "the grant names different uses than were requested";
  }
  if (Date.parse(grant.expiresAt) <= Date.parse(now)) return "the grant has run out";
  return undefined;
}

/** Validate the entire batch before a refusal, renewal or new history can have any effect. */
export function grantsMismatch(
  wanted: readonly WantedSource[],
  answer: GrantsAnswer,
  now: string,
): string | undefined {
  if (wanted.length !== answer.results.length)
    return "a grant decision is required for every selection";
  const ids = new Map<string, string>();
  for (const [i, { selection }] of wanted.entries()) {
    const result = answer.results[i];
    if (!result || "refused" in result) continue;
    const grant = result.granted;
    const wrong = mismatchOf(now, selection, grant);
    if (wrong) return wrong;
    if (grant.generation <= (grant.withdrawnThrough ?? 0)) return "the grant was withdrawn";
    const prior = ids.get(grant.grant);
    if (prior !== undefined && prior !== grant.selection) return "one grant names two selections";
    ids.set(grant.grant, grant.selection);
  }
  return undefined;
}

export function completeChecks(
  asked: readonly Pick<HeldGrant, "grant_id">[],
  answer: ChecksAnswer,
): boolean {
  const expected = new Set(asked.map((g) => g.grant_id));
  return (
    answer.results.length === asked.length &&
    answer.results.every((r) => expected.delete(r.grant)) &&
    expected.size === 0
  );
}

/**
 * Takes over a peer's answer to what this instance wants of it, all of it: a
 * grant no longer wanted, or refused now, is closed, which hides what it
 * holds. One of a source that is to be read from elsewhere ends when that was
 * read (`conditions.settle_authority`). A grant under another generation or epoch than the one held voids
 * everything read before, and one that ended goes on in its own row. The same
 * grant again changes nothing but what it says of itself: its end, its credit,
 * how the publisher knows the source.
 */
export async function takeGrants(
  ctx: ReceiverContext,
  origin: string,
  wanted: readonly WantedSource[],
  answer: GrantsAnswer,
  // A local retry delay can leave a refused selection out of this request.
  configured: readonly WantedSource[] = wanted,
): Promise<GrantOutcome[]> {
  const now = ctx.now();
  const wrong = grantsMismatch(wanted, answer, now);
  if (wrong)
    return wanted.map(({ selection }) => ({
      source: selection.source,
      selectionHash: selectionHash(selection),
      status: "malformed",
      detail: wrong,
    }));
  return ctx.sql.begin(async (tx) => {
    // What was decided here while the answer was on its way is looked at now: who
    // is blocked, who speaks for each source. A grant taken over shows nothing
    // before it was read whole, and then only what this instance allows.
    await lockInstanceRevision(tx);
    if ((await isInstanceHeld(tx)) || (await isPeerBlocked(tx, origin))) return [];
    await lockPeer(tx, origin);
    const [history] = await tx<
      { epoch: string }[]
    >`SELECT epoch FROM conditions.peer_history WHERE peer_instance_id = ${origin}`;
    if (history && history.epoch !== answer.history.epoch) return [];
    const held = new Map(
      (await heldGrants(tx, origin, { closed: true })).map((row) => [row.selection_hash, row]),
    );
    const kept = new Set<number>();
    const outcomes: GrantOutcome[] = [];
    for (const [i, { selection, aliases = [] }] of wanted.entries()) {
      const named = { source: selection.source, selectionHash: selectionHash(selection) };
      const result = answer.results[i];
      if (!result) throw new TypeError("missing grant decision");
      const row = held.get(named.selectionHash);
      const withdrawn =
        "granted" in result ? result.granted.withdrawnThrough : result.withdrawnThrough;
      if (row && withdrawn !== undefined && row.generation <= withdrawn) {
        await closeGrants(tx, [row.ref], "withdrawn", now);
        row.reason = "withdrawn";
        row.state = "closed";
      }
      if ("refused" in result) {
        outcomes.push({
          ...named,
          status: "refused",
          reason: result.refused,
          detail: result.detail,
        });
        continue;
      }
      const grant = result.granted;
      const claim = await claimSource(
        tx,
        origin,
        [selection.source, ...aliases.filter((id) => id !== selection.source)],
        now,
      );
      if (!claim.ok) {
        // One that still stands is what is shown until the origin chosen since was read whole.
        if (row !== undefined) kept.add(row.ref);
        outcomes.push({ ...named, status: "conflict", reason: claim.reason, by: claim.by });
        continue;
      }
      const same =
        row !== undefined &&
        row.state !== "closed" &&
        row.expires_at.getTime() > Date.parse(now) &&
        row.grant_id === grant.grant &&
        row.generation === grant.generation &&
        row.epoch === grant.epoch &&
        sameProjection(row.terms, grant) &&
        row.authority_generation === claim.generation;
      const taken = same
        ? await extendGrant(tx, row, grant, now)
        : await beginGrant(tx, origin, selection, grant, claim.generation, now, row);
      kept.add(taken.grant.ref);
      held.set(named.selectionHash, taken.grant);
      outcomes.push({ ...named, status: taken.status, ref: taken.grant.ref });
    }
    await closeGrants(
      tx,
      [...held.values()]
        .filter((row) => row.state !== "closed" && !kept.has(row.ref))
        .map((row) => row.ref),
      "not_granted",
      now,
    );
    await requireSelections(tx, origin, configured);
    return outcomes;
  }) as Promise<GrantOutcome[]>;
}

/**
 * When a grant taken over now ends here: as it says, and never later than any
 * may last. So nothing stands for longer after the last answer, whatever the
 * peer states.
 */
const endOf = (grant: Grant, now: string): string =>
  new Date(
    Math.min(Date.parse(grant.expiresAt), Date.parse(now) + GRANT_TTL_SEC * 1000),
  ).toISOString();

interface Taken {
  status: "held" | "taken" | "renewed" | "replaced";
  grant: HeldGrant;
}

/** Takes over what the same grant says of itself now. */
async function extendGrant(tx: Tx, row: HeldGrant, grant: Grant, now: string): Promise<Taken> {
  const expiresAt = endOf(grant, now);
  if (jcs(row.terms) === jcs(grant) && row.expires_at.getTime() === Date.parse(expiresAt)) {
    return { status: "held", grant: row };
  }
  await tx`
    UPDATE conditions.peer_grant SET expires_at = ${expiresAt}, terms = ${tx.json(grant as never)}
     WHERE ref = ${row.ref}`;
  return { status: "renewed", grant: { ...row, terms: grant, expires_at: new Date(expiresAt) } };
}

/** A release can change the generation without changing the body. Conversely,
 * the rights digest can change which extras are public at the same row version.
 * Current storage and retained history must use the same distinction. */
export const projectionKey = (grant: Grant) => `${grant.projection}:${grant.rights.digest}`;

const sameProjection = (before: Grant, after: Grant) =>
  projectionKey(before) === projectionKey(after);

/** Reuse authorized history across a release. A changed projection must replay
 * from the start, including any gaps, independently of erasure progress. */
async function beginGrant(
  tx: Tx,
  origin: string,
  selection: Selection,
  grant: Grant,
  authorityGeneration: number,
  now: string,
  before: HeldGrant | undefined,
): Promise<Taken> {
  if (before !== undefined && (before.epoch !== grant.epoch || before.grant_id !== grant.grant))
    await closeGrants(tx, [before.ref], "restored", now);
  const replay = before !== undefined && !sameProjection(before.terms, grant);
  const [row] = await tx<{ ref: string }[]>`
    INSERT INTO conditions.peer_grant AS held
      (origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
       authority_generation, expires_at, shown_until)
    VALUES (${origin}, ${selection.source}, ${tx.json(selection as never)}, ${selectionHash(selection)},
            ${grant.grant}, ${grant.generation}, ${grant.epoch}, ${tx.json(grant as never)},
            ${authorityGeneration}, ${endOf(grant, now)}, ${shownUntil(now)})
    ON CONFLICT (origin, source_id, selection_hash) DO UPDATE
      SET grant_id = excluded.grant_id, generation = excluded.generation, epoch = excluded.epoch,
          terms = excluded.terms, authority_generation = excluded.authority_generation,
          history_revision = held.history_revision + ${replay ? 1 : 0},
          event_version = CASE WHEN NOT ${replay} THEN held.event_version END,
          event_ordinal = CASE WHEN NOT ${replay} THEN held.event_ordinal END,
          control_revision = held.control_revision + 1,
          controls_pending = CASE WHEN held.controls_pending THEN true
                                  WHEN NOT ${replay} AND (held.event_version IS NOT NULL OR EXISTS (
                                    SELECT FROM conditions.peer_event e WHERE e.grant_ref = held.ref
                                      AND e.history_revision = held.history_revision))
                                    THEN NULL ELSE false END,
          expires_at = excluded.expires_at, shown_until = excluded.shown_until,
          state = 'pending', closed_at = NULL
    RETURNING ref::text AS ref`;
  const ref = Number(row?.ref);
  if (before !== undefined) await voidBaseline(tx, ref, "replaced");
  const held = await lockGrant(tx, ref);
  if (held === undefined) throw new Error("the grant was not written");
  return { status: before === undefined ? "taken" : "replaced", grant: held };
}

/** A walk not begun yet: from what the last one covered, or of everything. */
export const newWalk = (
  from: Pick<HeldGrant, "base" | "base_version"> | null,
  now: string,
): WalkState => ({
  id: globalThis.crypto.randomUUID(),
  startedAt: Date.parse(now),
  page: 1,
  next: null,
  base: from?.base ?? null,
  baseVersion: from?.base_version ?? null,
  startVersion: null,
  class: null,
  through: 0,
  evidence: null,
});

/** Has a grant read whole again, what it holds shown meanwhile: every stretch of it is compared as it comes. */
async function readWhole(tx: Tx, grant: HeldGrant, now: string): Promise<void> {
  const walk = { ...newWalk(null, now), overlapSince: grant.walk?.overlapSince };
  await tx`
    UPDATE conditions.peer_grant SET walk = ${tx.json(walk as never)}
     WHERE ref = ${grant.ref} AND state <> 'closed'`;
}

/**
 * Has each grant that leaves records out read whole once more, what it holds
 * shown meanwhile: a newly started service may run what the last one did not,
 * and of a peer whose versions are known now less is left out than before.
 */
export async function readLeftOut(sql: postgres.Sql, origin: string, now: string): Promise<void> {
  await sql`
    UPDATE conditions.peer_grant SET walk = ${sql.json(newWalk(null, now) as never)}
     WHERE origin = ${origin} AND state <> 'closed' AND refused > 0`;
}

/**
 * Has the grants that may cover a record read whole once more, what they hold
 * shown meanwhile: its erasure here was lifted, and a publisher that changed
 * nothing says nothing of it by itself. Returns the peers it is read from.
 */
export async function readAgain(sql: postgres.Sql, id: string, now: string): Promise<string[]> {
  const ref = parseRecordId(id);
  if (!ref) return [];
  const rows = await sql<{ origin: string }[]>`
    UPDATE conditions.peer_grant SET walk = ${sql.json(newWalk(null, now) as never)}
     WHERE state <> 'closed' AND selection -> 'coverage' ? ${ref.class}
       AND (source_id = ${ref.namespace}
         OR (source_id = ${CROWD_SOURCE_ID} AND origin = ${ref.namespace}))
    RETURNING origin`;
  return [...new Set(rows.map((row) => row.origin))].sort();
}

/** The request that goes on with a grant's walk, or begins one, noted before it is sent. */
export async function nextPageRequest(
  ctx: ReceiverContext,
  grant: HeldGrant,
): Promise<{ request: CurrentRequest; grant: HeldGrant } | undefined> {
  const held = (await ctx.sql.begin(async (tx) => {
    const row = await stillHeld(tx, grant, () => ctx.now());
    if (row === undefined || (row.walk !== null && (row.walk.page > 1 || !row.walk.evidence)))
      return row;
    // Page 1 is made after every check answered so far, and states anew what those limited.
    const walk = row.walk === null ? newWalk(row, ctx.now()) : { ...row.walk, evidence: null };
    await tx`
      UPDATE conditions.peer_grant SET walk = ${tx.json(walk as never)} WHERE ref = ${row.ref}`;
    return { ...row, walk };
  })) as HeldGrant | undefined;
  if (held?.walk == null) return undefined;
  const { walk } = held;
  const bodies = namedMissing(held.missing);
  return {
    grant: held,
    request: {
      type: "CurrentRequest",
      protocol: PROTOCOL_VERSION,
      origin: held.origin,
      audience: ctx.localInstanceId,
      grant: held.grant_id,
      generation: held.generation,
      epoch: held.epoch,
      walk: walk.id,
      page: walk.page,
      ...(walk.page === 1 && walk.base !== null ? { base: walk.base } : {}),
      ...(walk.page > 1 && walk.next !== null ? { next: walk.next } : {}),
      ...(bodies.length > 0 ? { bodies } : {}),
    },
  };
}

/**
 * Notes why a page of the walk under way could not be taken, for the operator:
 * a source whose changes are not read looks the same as a quiet one until its
 * records lapse. The next page that lands clears it.
 */
export async function noteUnread(
  sql: postgres.Sql,
  ref: number,
  why: string,
  now: string,
): Promise<void> {
  await sql`
    UPDATE conditions.peer_grant
       SET walk = walk || jsonb_build_object('unread', jsonb_build_object(
             'since', COALESCE(walk #>> '{unread,since}', ${now}::text), 'why', ${why.slice(0, 500)}::text))
     WHERE ref = ${ref} AND walk IS NOT NULL`;
}

/** As many missing records as one request may name. */
const namedMissing = (missing: HeldGrant["missing"]): Place[] =>
  Object.entries(missing)
    .flatMap(([cls, positions]) => positions.map((at) => ({ class: cls as RecordClass, at })))
    .slice(0, MAX_NAMED_BODIES);

/**
 * Neither a quiet check nor a handover can cover what a walk has yet to read,
 * nor what the pages of one that was given up brought past the base: where that
 * ended since, only a walk from the base says so.
 */
export const needsCurrentWalk = (g: HeldGrant): boolean =>
  g.walk !== null ||
  Object.keys(g.missing).length > 0 ||
  g.received_version > (g.base_version ?? 0);

const positionOf = (version: number | null, ordinal: number | null): EventPosition | undefined =>
  version === null || ordinal === null ? undefined : { version, ordinal };

/**
 * One check for each grant given, as far as each has been read. The base is
 * sent only for a grant that has all of it: nothing that is missing here is
 * ever said to be unchanged.
 */
export function checksRequest(
  ctx: ReceiverContext,
  origin: string,
  grants: readonly HeldGrant[],
): ChecksRequest {
  return {
    type: "ChecksRequest",
    protocol: PROTOCOL_VERSION,
    origin,
    audience: ctx.localInstanceId,
    checks: grants.map((g) => {
      const controls = positionOf(g.control_version, g.control_ordinal);
      const events = positionOf(g.event_version, g.event_ordinal);
      return {
        grant: g.grant_id,
        generation: g.generation,
        epoch: g.epoch,
        ...(g.base === null || needsCurrentWalk(g) ? {} : { base: g.base }),
        ...(controls === undefined ? {} : { controls }),
        ...(!g.keep_events || eventClassesOf(g.selection).length === 0 || events === undefined
          ? {}
          : { events }),
      };
    }),
  };
}

/** What a peer's answer to a check leaves to be done for a grant. */
export interface Due {
  ref: number;
  controls: boolean;
  walk: boolean;
  events: boolean;
  /** The grant is to be asked for again. */
  grant: boolean;
  /** Its publisher did not know the base it was sent, which the walk then begins without. */
  invalid: boolean;
}

/**
 * Takes over what the publisher's polls carry. An answer that covers all that
 * is held says it anew, whatever its instants: answers are taken in the order
 * they were asked for, so one poll dated by a clock that ran ahead is corrected
 * by the next. Any other may only end things sooner, and that it does at once.
 */
export async function takeEvidence(
  tx: Tx,
  ref: number,
  evidence: Evidence | null | undefined,
  covers: boolean,
): Promise<void> {
  if (evidence === undefined || (evidence === null && !covers)) return;
  const { readingsUntil = null, offersUntil = null, recordsUntil = null } = evidence ?? {};
  if (!covers) {
    await tx`
      UPDATE conditions.peer_grant
         SET readings_until = LEAST(readings_until, ${readingsUntil}),
             offers_until = LEAST(offers_until, ${offersUntil}),
             records_until = LEAST(records_until, ${recordsUntil})
       WHERE ref = ${ref}`;
    return;
  }
  await tx`
    UPDATE conditions.peer_grant
       SET polled_at = ${evidence?.polledAt ?? null}, poll_started_at = ${evidence?.pollStartedAt ?? null},
           cadence_sec = ${evidence?.cadenceSec ?? 0},
           readings_until = ${readingsUntil}, offers_until = ${offersUntil},
           records_until = ${recordsUntil}
     WHERE ref = ${ref}`;
}

/** What a refusal leaves to be done: nothing, to read everything anew, or to ask for the grant again. */
type AfterRefusal = "nothing" | "read" | "ask";

/**
 * Applies why a publisher does not answer for a grant, in the transaction that
 * holds its row, whether a check or any other request was told so. An end is
 * taken over as it is stated, also for a grant that ended here before: one
 * whose rights are gone since, or that its publisher can tell of no more,
 * leaves nothing.
 */
async function takeStanding(
  tx: Tx,
  held: HeldGrant,
  {
    status,
    reason,
  }: Pick<GrantRefusal, "status"> & { reason?: GrantRefusal["reason"] | undefined },
  now: string,
): Promise<AfterRefusal> {
  if (status === "ended") {
    await closeGrants(tx, [held.ref], reason ?? "unknown", now);
    return "nothing";
  }
  if (status === "stale" && reason === "epoch") {
    await closeGrants(tx, [held.ref], "restored", now);
    return held.state === "closed" ? "nothing" : "ask";
  }
  if (held.state === "closed") return "nothing";
  if (status === "pending") {
    if (held.state !== "pending" || held.walk !== null || held.base !== null)
      await voidBaseline(tx, held.ref, reason ?? "pending");
    return "nothing";
  }
  if (status === "stale") {
    await voidBaseline(tx, held.ref, reason ?? "stale");
    return "ask";
  }
  await readWhole(tx, held, now);
  return "read";
}

/** Takes over a refusal of what was asked for under `asked`, unless the grant is another one by now. */
export async function takeRefusal(
  ctx: ReceiverContext,
  asked: HeldGrant,
  refusal: GrantRefusal,
): Promise<AfterRefusal> {
  return ctx.sql.begin(async (tx) => {
    const held = await lockGrant(tx, asked.ref);
    if (
      held?.grant_id !== asked.grant_id ||
      held.generation !== asked.generation ||
      held.epoch !== asked.epoch ||
      held.baseline !== asked.baseline ||
      (refusal.status === "invalid" &&
        (held.walk?.id !== asked.walk?.id || held.walk?.page !== asked.walk?.page))
    ) {
      return "nothing";
    }
    return takeStanding(tx, held, refusal, ctx.now());
  }) as Promise<AfterRefusal>;
}

/**
 * Applies a peer's answer to a check, each grant for itself and only if it is
 * still what the check was made of. An unchanged source's polls extend what
 * was read; nothing else about the contact does. A grant whose terms or
 * history changed hides what it holds until it was read anew.
 */
export async function takeChecks(
  ctx: ReceiverContext,
  asked: readonly HeldGrant[],
  answer: ChecksAnswer,
): Promise<Due[]> {
  if (!completeChecks(asked, answer))
    throw new TypeError("expected one check result for every grant");
  const due: Due[] = [];
  const byGrant = new Map(answer.results.map((result) => [result.grant, result]));
  for (const grant of asked) {
    const result = byGrant.get(grant.grant_id);
    if (!result) throw new TypeError("missing check result");
    const todo: Due = {
      ref: grant.ref,
      controls: result.controls,
      events: result.events,
      walk: false,
      grant: false,
      invalid: false,
    };
    await ctx.sql.begin(async (tx) => {
      const now = ctx.now();
      const { status } = result;
      const active = status === "unchanged" || status === "changed";
      const held = active
        ? await stillHeld(tx, grant, () => ctx.now(), { checking: true })
        : await lockGrant(tx, grant.ref);
      // An answer that announces erasures counts once the last of them was read.
      if (!result.controls && held?.controls_pending !== true) {
        await tx`
          UPDATE conditions.peer_grant SET shown_until = ${shownUntil(now)}
           WHERE ref = ${grant.ref} AND grant_id = ${grant.grant_id}
             AND generation = ${grant.generation} AND epoch = ${grant.epoch}`;
      }
      // Erasures outlive a baseline and a generation. Fence even a check
      // crossing a release. Only a final control page can clear a backlog.
      if (result.controls) {
        await tx`UPDATE conditions.peer_grant
          SET controls_pending = true, control_revision = control_revision + 1
          WHERE ref = ${grant.ref} AND grant_id = ${grant.grant_id} AND epoch = ${grant.epoch}`;
      } else if (held?.controls_pending) {
        todo.controls = true;
      } else if (active && held?.controls_pending === null) {
        await tx`UPDATE conditions.peer_grant SET controls_pending = false WHERE ref = ${grant.ref}`;
      }
      if (!active) {
        todo.events = false;
        if (
          held?.grant_id !== grant.grant_id ||
          held.generation !== grant.generation ||
          held.epoch !== grant.epoch ||
          held.baseline !== grant.baseline
        )
          return;
        const after = await takeStanding(tx, held, { ...result, status }, now);
        todo.grant = after === "ask";
        todo.walk = after === "read";
        todo.invalid = after === "read";
        return;
      }
      if (held === undefined) {
        todo.events = false;
        return;
      }
      todo.events &&= held.keep_events && eventClassesOf(held.selection).length > 0;
      // An erasure can invalidate even an empty baseline or delay a handover.
      // Keep the walk queued behind controls instead of advancing the base.
      if (todo.controls || result.status === "changed" || needsCurrentWalk(held)) {
        if (held.walk !== null && result.evidence != null) {
          const evidence = cappedEvidence(held.walk.evidence, result.evidence);
          await tx`
            UPDATE conditions.peer_grant SET walk = ${tx.json({ ...held.walk, evidence } as never)}
             WHERE ref = ${held.ref}`;
        }
        await takeEvidence(tx, held.ref, result.evidence, false);
        todo.walk = true;
        return;
      }
      if (held.base !== grant.base || held.base_version === null) return;
      const covered = result.version ?? held.base_version;
      if (result.base !== undefined && covered > held.base_version) {
        await tx`
          UPDATE conditions.peer_grant SET base = ${result.base}, base_version = ${covered}
           WHERE ref = ${held.ref}`;
      }
      await takeEvidence(tx, held.ref, result.evidence, true);
      // Hidden for an erasure, and as it was asked about after it: see hideUntilRead.
      if (held.state === "pending" && held.control_revision === grant.control_revision) {
        await tx`UPDATE conditions.peer_grant SET state = 'current', reason = NULL WHERE ref = ${held.ref}`;
      }
    });
    if (todo.controls || todo.walk || todo.events || todo.grant) due.push(todo);
  }
  return due;
}
