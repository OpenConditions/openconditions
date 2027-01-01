import { GRANT_TTL_SEC } from "@openconditions/core/server";
import { jcs, type RecordClass, type Registry } from "@openconditions/model";
import type postgres from "postgres";
import {
  type ChecksAnswer,
  type ChecksRequest,
  type CurrentRequest,
  type EndReason,
  type EventPosition,
  type Evidence,
  type Grant,
  type GrantsAnswer,
  MAX_NAMED_BODIES,
  type Place,
} from "../contract/messages.js";
import {
  eventClassesOf,
  PROTOCOL_VERSION,
  type Refusal,
  type Selection,
  selectionHash,
} from "../contract/selection.js";
import { isPeerBlocked } from "../peer-blocklist.js";
import { CROWD_SOURCE_ID } from "../publish/grants.js";
import { claimSource, closeGrants, heldAuthority } from "./authority.js";

/**
 * The grants this instance holds of its peers. A grant's row is the fence of
 * everything received under it: whatever lands takes the row's lock first and
 * is dropped when the grant, its generation, its epoch, the walk or the
 * choice of origin is another than it was asked for under.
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
  refused: number;
  ahead: boolean;
  /** The earliest deadline stated so far, still to come. */
  deadline: string | null;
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
  deadline_at: Date | null;
  walk: WalkState | null;
  ahead: boolean;
  missing: Record<string, number[]>;
  refused: number;
  /** The publisher's last poll the base covers, and how often it polled then; 0 while none is known. */
  polled_at: Date | null;
  cadence_sec: number;
  expires_at: Date;
  event_version: number | null;
  event_ordinal: number | null;
  control_version: number | null;
  control_ordinal: number | null;
  walked_at: Date | null;
  answered_at: Date | null;
  closed_at: Date | null;
}

const COLUMNS = [
  "ref::float8 AS ref",
  "origin, source_id, selection, selection_hash, grant_id::text AS grant_id, generation",
  "epoch::text AS epoch, terms, authority_generation::float8 AS authority_generation, state, reason",
  "baseline, base, base_version::float8 AS base_version, boundary_at, deadline_at, walk, ahead, missing, refused",
  "polled_at, cadence_sec, expires_at",
  "event_version::float8 AS event_version, event_ordinal",
  "control_version::float8 AS control_version, control_ordinal, walked_at, answered_at, closed_at",
].join(", ");

/** The grants held of a peer; with `closed`, also those that ended and may still be told of erasures. */
export async function heldGrants(
  sql: postgres.Sql | Tx,
  origin: string,
  opts: { closed?: boolean } = {},
): Promise<HeldGrant[]> {
  return sql.unsafe<HeldGrant[]>(
    `SELECT ${COLUMNS} FROM conditions.peer_grant
      WHERE origin = $1 ${opts.closed === true ? "" : "AND state <> 'closed'"} ORDER BY ref`,
    [origin],
  );
}

/** Takes a grant's lock and reads it as it is now. */
export async function lockGrant(tx: Tx, ref: number): Promise<HeldGrant | undefined> {
  const [row] = await tx.unsafe<HeldGrant[]>(
    `SELECT ${COLUMNS} FROM conditions.peer_grant WHERE ref = $1 FOR UPDATE`,
    [ref],
  );
  return row;
}

/**
 * Whether what was asked for under `asked` may still land: the same grant,
 * generation, epoch and baseline, the origin still the one chosen by the same
 * choice, and the peer not blocked here meanwhile. The choice is locked with
 * the grant until the landing commits, and before it, as whoever changes the
 * choice does: that closes the grants after it.
 */
export async function stillHeld(
  tx: Tx,
  asked: Pick<HeldGrant, "ref" | "source_id" | "grant_id" | "generation" | "epoch" | "baseline">,
): Promise<HeldGrant | undefined> {
  const chosen =
    asked.source_id === CROWD_SOURCE_ID ? undefined : await heldAuthority(tx, asked.source_id);
  const now = await lockGrant(tx, asked.ref);
  if (
    now === undefined ||
    now.state === "closed" ||
    now.grant_id !== asked.grant_id ||
    now.generation !== asked.generation ||
    now.epoch !== asked.epoch ||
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
  return (await isPeerBlocked(tx as unknown as postgres.Sql, now.origin)) ? undefined : now;
}

/**
 * Voids what a grant's holder has read under it: everything of it is hidden by
 * this commit, and shown again only once it has been read whole anew.
 */
export async function voidBaseline(tx: Tx, ref: number, reason: string): Promise<void> {
  await tx`
    UPDATE conditions.peer_grant
       SET state = 'pending', reason = ${reason}, baseline = baseline + 1, base = NULL,
           base_version = NULL, base_at = NULL, boundary_at = NULL, deadline_at = NULL, walk = NULL,
           polled_at = NULL, cadence_sec = 0, states_until = NULL, records_until = NULL,
           ahead = false, missing = '{}'::jsonb
     WHERE ref = ${ref} AND state <> 'closed'`;
}

/** An answer of an installation that another one of the same instance has replaced. */
export class ReplacedInstallation extends Error {}

/**
 * Takes an answer's history for the peer's, unless one that began later was
 * seen before: a restored instance and the one it was restored from go by one
 * name and sign with one key, and the earlier one's answers would undo the
 * later one's. What happened at the peer between the last event read of the
 * history it had and the one it has now is a gap in what is held here.
 */
export async function takeHistory(
  sql: postgres.Sql,
  origin: string,
  { epoch, startedAt }: GrantsAnswer["history"],
  now: string,
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`peer_grant:${origin}`}, 0))`;
    const [known] = await tx<{ epoch: string; started_at: Date }[]>`
      SELECT epoch::text AS epoch, started_at FROM conditions.peer_history
       WHERE peer_instance_id = ${origin}`;
    if (known?.epoch === epoch) return;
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
    if (known === undefined) return;
    await tx`
      INSERT INTO conditions.peer_event_gap
        (grant_ref, epoch, after_version, after_ordinal, through_version, through_ordinal, reason, noted_at)
      SELECT ref, epoch, event_version, event_ordinal, event_version, 2147483647, 'restore', ${now}
        FROM conditions.peer_grant
       WHERE origin = ${origin} AND state <> 'closed' AND event_version IS NOT NULL
      ON CONFLICT DO NOTHING`;
  });
}

/** What an instance asks a peer for of one source, with the ids it is known by here. */
export interface WantedSource {
  selection: Selection;
  aliases?: readonly string[];
}

export type GrantOutcome = { source: string; selectionHash: string } & (
  | { status: "held" | "taken" | "renewed" | "replaced"; ref: number }
  | { status: "refused"; reason: Refusal; detail: string }
  /** The source is this instance's own or another peer's: the operator has to choose. */
  | { status: "conflict"; reason: "collected_here" | "other_origin"; by: string }
  | { status: "malformed"; detail: string }
);

/** Closes the grants held of any peer but those named: their configuration asks for nothing any more. */
export async function releaseUnwanted(
  sql: postgres.Sql,
  origins: readonly string[],
  now: string,
): Promise<number> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ ref: string }[]>`
      SELECT ref::text AS ref FROM conditions.peer_grant
       WHERE state <> 'closed' AND origin <> ALL(${origins as string[]}::text[]) FOR UPDATE`;
    await closeGrants(
      tx,
      rows.map((row) => Number(row.ref)),
      "released",
      now,
    );
    return rows.length;
  }) as Promise<number>;
}

/** What is wrong with a grant as the answer to what was asked; undefined when nothing is. */
function mismatchOf(
  ctx: ReceiverContext,
  origin: string,
  selection: Selection,
  grant: Grant,
): string | undefined {
  if (grant.origin !== origin) return `the grant is ${grant.origin}'s`;
  if (grant.audience !== ctx.localInstanceId) return `the grant is for ${grant.audience}`;
  if (grant.source !== selection.source) return `the grant is of ${grant.source}`;
  if (selectionHash(grant.selection) !== selectionHash(selection)) {
    return "the grant selects something else than was asked for";
  }
  if (Date.parse(grant.expiresAt) <= Date.parse(ctx.now())) return "the grant has run out";
  return undefined;
}

/**
 * Takes over a peer's answer to what this instance wants of it, all of it: a
 * grant no longer wanted, or refused now, is closed, which hides what it
 * holds. A grant under another generation or epoch than the one held voids
 * everything read before. The same grant again changes nothing but what it says
 * of itself: its end, its credit, how the publisher knows the source.
 */
export async function takeGrants(
  ctx: ReceiverContext,
  origin: string,
  wanted: readonly WantedSource[],
  answer: GrantsAnswer,
): Promise<GrantOutcome[]> {
  const now = ctx.now();
  return ctx.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`peer_grant:${origin}`}, 0))`;
    const held = new Map(
      (await heldGrants(tx, origin)).map((row) => [`${row.source_id} ${row.selection_hash}`, row]),
    );
    const kept = new Set<number>();
    const outcomes: GrantOutcome[] = [];
    for (const [i, { selection, aliases = [] }] of wanted.entries()) {
      const named = { source: selection.source, selectionHash: selectionHash(selection) };
      const result = answer.results[i];
      if (result === undefined || "refused" in result) {
        outcomes.push(
          result === undefined
            ? { ...named, status: "malformed", detail: "the peer left the selection unanswered" }
            : { ...named, status: "refused", reason: result.refused, detail: result.detail },
        );
        continue;
      }
      const grant = result.granted;
      const wrong = mismatchOf(ctx, origin, selection, grant);
      if (wrong !== undefined) {
        outcomes.push({ ...named, status: "malformed", detail: wrong });
        continue;
      }
      const claim = await claimSource(
        tx,
        origin,
        [selection.source, ...aliases.filter((id) => id !== selection.source)],
        now,
      );
      if (!claim.ok) {
        outcomes.push({ ...named, status: "conflict", reason: claim.reason, by: claim.by });
        continue;
      }
      const row = held.get(`${selection.source} ${named.selectionHash}`);
      const taken =
        row === undefined
          ? await insertGrant(tx, origin, selection, grant, claim.generation, now)
          : await renewGrant(tx, row, grant, claim.generation, now);
      kept.add(taken.ref);
      outcomes.push({ ...named, ...taken });
    }
    await closeGrants(
      tx,
      [...held.values()].filter((row) => !kept.has(row.ref)).map((row) => row.ref),
      "not_granted",
      now,
    );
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

async function insertGrant(
  tx: Tx,
  origin: string,
  selection: Selection,
  grant: Grant,
  authorityGeneration: number,
  now: string,
): Promise<{ status: "taken"; ref: number }> {
  const [row] = await tx<{ ref: string }[]>`
    INSERT INTO conditions.peer_grant
      (origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
       authority_generation, expires_at)
    VALUES (${origin}, ${selection.source}, ${tx.json(selection as never)}, ${selectionHash(selection)},
            ${grant.grant}, ${grant.generation}, ${grant.epoch}, ${tx.json(grant as never)},
            ${authorityGeneration}, ${endOf(grant, now)})
    RETURNING ref::text AS ref`;
  return { status: "taken", ref: Number(row?.ref) };
}

async function renewGrant(
  tx: Tx,
  row: HeldGrant,
  grant: Grant,
  authorityGeneration: number,
  now: string,
): Promise<{ status: "held" | "renewed" | "replaced"; ref: number }> {
  const same =
    row.grant_id === grant.grant &&
    row.generation === grant.generation &&
    row.epoch === grant.epoch &&
    row.authority_generation === authorityGeneration;
  const expiresAt = endOf(grant, now);
  if (same) {
    if (jcs(row.terms) === jcs(grant) && row.expires_at.getTime() === Date.parse(expiresAt)) {
      return { status: "held", ref: row.ref };
    }
    await tx`
      UPDATE conditions.peer_grant
         SET expires_at = ${expiresAt}, terms = ${tx.json(grant as never)}
       WHERE ref = ${row.ref}`;
    return { status: "renewed", ref: row.ref };
  }
  await voidBaseline(tx, row.ref, "replaced");
  if (row.epoch !== grant.epoch) await noteRestart(tx, row, now);
  await tx`
    UPDATE conditions.peer_grant
       SET grant_id = ${grant.grant}, generation = ${grant.generation}, epoch = ${grant.epoch},
           terms = ${tx.json(grant as never)}, authority_generation = ${authorityGeneration},
           expires_at = ${expiresAt}
     WHERE ref = ${row.ref}`;
  return { status: "replaced", ref: row.ref };
}

/**
 * Notes that a source's history started over at its publisher: what happened
 * after the last event read of the old one is not known and never will be.
 */
async function noteRestart(tx: Tx, row: HeldGrant, now: string): Promise<void> {
  if (row.event_version !== null) {
    await tx`
      INSERT INTO conditions.peer_event_gap
        (grant_ref, epoch, after_version, after_ordinal, through_version, through_ordinal, reason, noted_at)
      VALUES (${row.ref}, ${row.epoch}, ${row.event_version}, ${row.event_ordinal},
              ${row.event_version}, 2147483647, 'restore', ${now})
      ON CONFLICT DO NOTHING`;
  }
  await tx`
    UPDATE conditions.peer_grant
       SET event_version = NULL, event_ordinal = NULL, control_version = NULL, control_ordinal = NULL
     WHERE ref = ${row.ref}`;
}

/** A walk not begun yet: from what the last one covered, or of everything. */
const newWalk = (from: Pick<HeldGrant, "base" | "base_version"> | null): WalkState => ({
  id: globalThis.crypto.randomUUID(),
  page: 1,
  next: null,
  base: from?.base ?? null,
  baseVersion: from?.base_version ?? null,
  startVersion: null,
  class: null,
  through: 0,
  refused: 0,
  ahead: false,
  deadline: null,
});

/** Has a grant read whole again, what it holds shown meanwhile: every stretch of it is compared as it comes. */
export async function readWhole(tx: Tx, ref: number): Promise<void> {
  await tx`
    UPDATE conditions.peer_grant SET walk = ${tx.json(newWalk(null) as never)}
     WHERE ref = ${ref} AND state <> 'closed'`;
}

/**
 * Gives up a walk whose publisher does not know its own notes of it any more,
 * and begins one of everything, unless another was begun or landed meanwhile.
 */
export async function restartWalk(ctx: ReceiverContext, grant: HeldGrant): Promise<void> {
  await ctx.sql.begin(async (tx) => {
    const held = await stillHeld(tx, grant);
    if (held?.walk?.id === grant.walk?.id && held?.walk?.page === grant.walk?.page) {
      await readWhole(tx, grant.ref);
    }
  });
}

/** The request that goes on with a grant's walk, or begins one, noted before it is sent. */
export async function nextPageRequest(
  ctx: ReceiverContext,
  grant: HeldGrant,
): Promise<{ request: CurrentRequest; grant: HeldGrant } | undefined> {
  const held = (await ctx.sql.begin(async (tx) => {
    const row = await stillHeld(tx, grant);
    if (row === undefined || row.walk !== null) return row;
    const walk = newWalk(row);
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

/** As many missing records as one request may name. */
const namedMissing = (missing: HeldGrant["missing"]): Place[] =>
  Object.entries(missing)
    .flatMap(([cls, positions]) => positions.map((at) => ({ class: cls as RecordClass, at })))
    .slice(0, MAX_NAMED_BODIES);

/** Whether the grant still lacks something its base speaks for: a record to ask for, or a walk to finish. */
const lacking = (g: Pick<HeldGrant, "walk" | "missing">): boolean =>
  g.walk !== null || Object.keys(g.missing).length > 0;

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
        ...(g.base === null || lacking(g) ? {} : { base: g.base }),
        ...(controls === undefined ? {} : { controls }),
        ...(eventClassesOf(g.selection).length === 0
          ? {}
          : { events: events ?? { version: 0, ordinal: 0 } }),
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
 * Takes over what the publisher's last poll carries: given only with an answer
 * the base covers. Answers are taken in the order they were asked for, so the
 * last one stands, whatever its instants: one poll dated by a clock that ran
 * ahead is corrected by the next.
 */
export async function takeEvidence(
  tx: Tx,
  ref: number,
  evidence: Evidence | null | undefined,
): Promise<void> {
  if (evidence === undefined) return;
  await tx`
    UPDATE conditions.peer_grant
       SET polled_at = ${evidence?.polledAt ?? null}, cadence_sec = ${evidence?.cadenceSec ?? 0},
           states_until = ${evidence?.statesUntil ?? null},
           records_until = ${evidence?.recordsUntil ?? null}
     WHERE ref = ${ref}`;
}

/**
 * Closes a grant its publisher ended. Everything of it is hidden by this
 * commit. What is left of it is deleted in batches afterwards, its events too
 * when the rights to the source are gone.
 */
export async function endGrant(
  ctx: ReceiverContext,
  ref: number,
  reason: EndReason,
): Promise<void> {
  await ctx.sql.begin((tx) => closeGrants(tx, [ref], reason, ctx.now()));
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
  const due: Due[] = [];
  const byGrant = new Map(answer.results.map((result) => [result.grant, result]));
  for (const grant of asked) {
    const result = byGrant.get(grant.grant_id);
    if (result === undefined) continue;
    const todo: Due = {
      ref: grant.ref,
      controls: result.controls,
      events: result.events,
      walk: false,
      grant: false,
      invalid: false,
    };
    if (grant.state === "closed") {
      if (todo.controls) due.push({ ...todo, events: false });
      continue;
    }
    await ctx.sql.begin(async (tx) => {
      const held = await stillHeld(tx, grant);
      if (held === undefined) {
        todo.events = false;
        return;
      }
      const now = ctx.now();
      switch (result.status) {
        case "ended":
          await closeGrants(tx, [held.ref], result.reason ?? "unknown", now);
          todo.events = false;
          return;
        case "stale":
          await voidBaseline(tx, held.ref, result.reason ?? "stale");
          todo.grant = true;
          todo.events = false;
          return;
        case "invalid":
          await readWhole(tx, held.ref);
          todo.walk = true;
          todo.invalid = true;
          return;
        case "changed":
          todo.walk = true;
          return;
        case "pending":
          return;
        case "unchanged": {
          if (lacking(held)) {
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
          await takeEvidence(tx, held.ref, result.evidence);
        }
      }
    });
    if (todo.controls || todo.walk || todo.events || todo.grant) due.push(todo);
  }
  return due;
}
