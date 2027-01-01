import { CROWD_SOURCE_ID, recordWithheld, type SourceExit } from "@openconditions/core";
import {
  ENDED_GRANT_TOLD_SEC,
  GRANT_TTL_SEC,
  type RevisionedClass,
  type SecretsKey,
} from "@openconditions/core/server";
import { isPublicLicense, LICENSES } from "@openconditions/ingest-framework";
import {
  FUSED_SOURCE_IDS,
  isFusedSourceId,
  type RecordClass,
  sha256Hex,
} from "@openconditions/model";
import type postgres from "postgres";
import { boxesOf, boxStanding } from "../contract/area.js";
import {
  ENTRY_MAX_BYTES,
  type EventPosition,
  type Evidence,
  type Grant,
  type GrantRefusal,
  type GrantsAnswer,
  type History,
  MAX_ALIASES,
  MAX_PRODUCTS,
  MAX_SELECTIONS,
  MESSAGE_MAX_BYTES,
  type ProductsPage,
} from "../contract/messages.js";
import {
  admittedEvidence,
  classesOf,
  eventClassesOf,
  PROTOCOL_VERSION,
  type Refusal,
  Selection,
  selectionHash,
} from "../contract/selection.js";
import type { TokenBinding } from "../contract/token.js";
import { isPeerBlocked } from "../peer-blocklist.js";

/**
 * What this instance grants its peers. A grant is made from what the operator
 * lets the peer have, narrowed by what the peer asks for, and holds only
 * while the source's rights and history are those it was made under. Every
 * answer under a grant begins with {@link resolveGrant} and ends with it:
 * what changed while the answer was made withholds the answer.
 */

export type Sql = postgres.Sql | postgres.TransactionSql;

/** How far back a peer reads events unless its trust tier says less. */
export const EVENT_WINDOW_SEC = 30 * 86_400;

/** What a peer is told it may read a minute unless its trust tier says otherwise. */
const DEFAULT_BUDGET: GrantsAnswer["budget"] = { pages: 300, walks: 60 };

/** What the operator lets one peer have: every public source, or those named. */
export interface PeerOffer {
  sources?: readonly string[];
  /** A request must fit one whole selection, never a combination of their terms. */
  selections?: readonly Selection[];
}

/** What a peer is offered, with how far back its trust tier lets it read events and how much a minute. */
export interface OfferTerms extends PeerOffer {
  eventWindowSec?: number;
  budget?: GrantsAnswer["budget"];
}

export interface PublisherContext {
  sql: postgres.Sql;
  /** Seals the notes of a walk the peer brings back. */
  key: SecretsKey;
  /** This instance's id. */
  origin: string;
  now: () => string;
  /** What the operator lets a peer have; undefined for one that is no peer. */
  offerTo: (audience: string) => OfferTerms | undefined;
}

/** How far back `audience` reads events here. */
export const eventWindowOf = (ctx: PublisherContext, audience: string): number =>
  ctx.offerTo(audience)?.eventWindowSec ?? EVENT_WINDOW_SEC;

/** What a source is published as, read in one statement with where its publication stands. */
export interface PublishedSource {
  id: string;
  /** Other sources of this instance, each open to peers, that the operator said are the same one. */
  aliases: string[];
  product: string;
  operator: string;
  name: string | null;
  country: string | null;
  license: string;
  attribution: string;
  cadenceSec: number;
  extrasFederate: boolean;
  /** The exits its policy closes, among them those of records derived from it. */
  withheld: readonly SourceExit[];
  /** Its terms let it leave this instance at all. */
  open: boolean;
  /** This instance speaks for it: no peer was chosen for it here. */
  own: boolean;
  rightsDigest: string;
  /** The rest is null for a source nothing of which was ever published. */
  epoch: string | null;
  version: number;
  repairFloor: number;
  eventFloor: number;
  eventFloors: Partial<Record<RecordClass, EventPosition>>;
  restrictedRevision: string;
  journalled: RevisionedClass[];
  eventsSince: Partial<Record<RevisionedClass, number>>;
  /** What is stored of it is not yet what its publisher says now: its rights or who speaks for it changed, or it was restored. */
  rebuilding: boolean;
  /** What its last accepted poll carries; null before the first. */
  evidence: Evidence | null;
}

/** Without the origin we cannot rule out a derived record when only direct copies may leave. */
export function mayIdentify(source: PublishedSource, origin: string | undefined): boolean {
  return !recordWithheld(source.withheld, origin ?? "derived", "copy");
}

/** What decides whether a source may be passed on. */
interface SourceTerms {
  id: string;
  license: string | null;
  access_mode: string | null;
  withheld: SourceExit[] | null;
}

interface SourceRow extends SourceTerms {
  aliases: SourceTerms[] | null;
  product: string | null;
  operator: string | null;
  credit_name: string | null;
  country: string | null;
  attribution: string | null;
  cadence_sec: number | null;
  rights: unknown;
  own: boolean;
  settled: boolean;
  extras_federate: boolean | null;
  epoch: string | null;
  version: string | null;
  repair_floor: string | null;
  event_floor: string | null;
  event_floors: PublishedSource["eventFloors"] | null;
  policy_generation: string | null;
  event_generation: string | null;
  authority_generation: number | null;
  restricted_revision: string;
  journalled: RevisionedClass[];
  events_since: Partial<Record<RevisionedClass, number>> | null;
  pending: boolean | null;
  reflected: boolean | null;
  polled_at: Date | null;
  polled_every_sec: number | null;
  readings_until: Date | null;
  offers_until: Date | null;
  records_until: Date | null;
  awaiting_poll: boolean;
}

/** The sources of `ids` as they are published now, in one statement: what decides a grant is one state of it. */
export async function loadPublishedSources(
  sql: postgres.ISql,
  ids: readonly string[],
): Promise<Map<string, PublishedSource>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<SourceRow[]>`
    SELECT q.id,
           (SELECT jsonb_agg(jsonb_build_object('id', o.source_id, 'license', x.license,
                     'access_mode', x.access_mode, 'withheld', x.withheld) ORDER BY o.source_id)
              FROM conditions.source_authority a
              JOIN conditions.source_authority o ON o.logical_id = a.logical_id
              JOIN conditions.source x ON x.id = o.source_id
             WHERE a.source_id = q.id AND o.source_id <> q.id) AS aliases,
           s.product, s.operator, s.credit_name, s.country, s.license, s.attribution,
           COALESCE(e.cadence_sec, s.cadence_sec) AS cadence_sec,
           s.withheld, s.access_mode, s.rights, conditions.source_is_own(q.id) AS own,
           NOT EXISTS (SELECT 1 FROM conditions.source_authority a
                        WHERE a.source_id = q.id AND a.shown_generation < a.generation) AS settled,
           s.extras_federate, p.epoch::text AS epoch, p.version::text AS version,
           p.repair_floor::text AS repair_floor, p.event_floor::text AS event_floor,
           p.event_floors, s.policy_generation, p.event_generation,
           (SELECT generation FROM conditions.source_authority WHERE source_id = q.id) AS authority_generation,
           COALESCE((SELECT restricted_revision FROM conditions.instance_state), 0)::text AS restricted_revision,
           ARRAY(SELECT DISTINCT record_class FROM conditions.event_publication
                  WHERE source_id IN ('*', q.id)) AS journalled,
           p.events_since, (p.pending OR s.pending_removal IS NOT NULL) AS pending,
           p.withheld AS reflected, e.polled_at,
           e.cadence_sec AS polled_every_sec, e.readings_until, e.offers_until, e.records_until,
           EXISTS (SELECT 1 FROM conditions.instance_recovery)
             AND NOT EXISTS (SELECT 1 FROM conditions.accepted_after_restore() fresh
                              WHERE fresh.source = q.id) AS awaiting_poll
      FROM unnest(${ids as string[]}::text[]) AS q(id)
      LEFT JOIN conditions.source s ON s.id = q.id
      LEFT JOIN conditions.source_publication p ON p.source_id = q.id
      LEFT JOIN conditions.source_evidence e ON e.source = q.id
     WHERE s.id IS NOT NULL OR q.id = ${CROWD_SOURCE_ID}`;
  return new Map(rows.map((row) => [row.id, sourceOf(row)]));
}

/** Whether a source's terms let it leave this instance at all. */
const mayLeave = ({ id, license, access_mode: mode, withheld }: SourceTerms): boolean =>
  withheld?.includes("copy") !== true &&
  mode === "bulk" &&
  !isFusedSourceId(id) &&
  isPublicLicense(license ?? "");

function sourceOf(row: SourceRow): PublishedSource {
  const crowd = row.id === CROWD_SOURCE_ID;
  const withheld = row.withheld?.includes("copy") === true || !row.own;
  return {
    id: row.id,
    aliases: (row.aliases ?? [])
      .filter(mayLeave)
      .map((alias) => alias.id)
      .slice(0, MAX_ALIASES),
    product: row.product ?? "reports",
    operator: row.operator ?? "",
    name: row.credit_name,
    country: row.country,
    // Each crowd report states the terms its instance took it under.
    license: row.license ?? "NOASSERTION",
    attribution: row.attribution ?? "",
    cadenceSec: row.cadence_sec ?? 0,
    extrasFederate: row.extras_federate === true,
    withheld: row.withheld ?? [],
    open: crowd || mayLeave(row),
    own: row.own,
    rightsDigest: sha256Hex(
      JSON.stringify([
        row.withheld,
        row.license,
        row.rights,
        row.access_mode,
        row.extras_federate,
        row.policy_generation,
        row.event_generation,
        row.authority_generation,
      ]),
    ).slice(0, 32),
    epoch: row.epoch,
    version: Number(row.version ?? 0),
    repairFloor: Number(row.repair_floor ?? 0),
    eventFloor: Number(row.event_floor ?? 0),
    eventFloors: row.event_floors ?? {},
    restrictedRevision: row.restricted_revision,
    journalled: row.journalled,
    eventsSince: row.events_since ?? {},
    rebuilding:
      row.pending === true ||
      !row.settled ||
      (row.reflected !== null && row.reflected !== withheld) ||
      // After a restore, what a source has here is a part of it until one poll read it whole.
      (!crowd && row.awaiting_poll),
    evidence: evidenceOf(row),
  };
}

function offeredIds(offer: PeerOffer | undefined): readonly string[] | undefined {
  if (!offer) return [];
  if (!offer.selections) return offer.sources;
  return [...(offer.sources ?? []), ...offer.selections.map((s) => s.source)];
}

function offered(offer: PeerOffer | undefined, source: string): boolean {
  return (
    offer !== undefined &&
    ((offer.sources === undefined && offer.selections === undefined) ||
      offer.sources?.includes(source) === true ||
      offer.selections?.some((s) => s.source === source) === true)
  );
}

/** Subsets include both halves of a selection that crosses the antimeridian. */
export function withinOffer(request: Selection, bound: Selection): boolean {
  if (request.source !== bound.source) return false;
  if (
    bound.area &&
    (!request.area ||
      !boxesOf(request.area).every((part) => boxStanding(part, bound.area) === "within"))
  )
    return false;
  if (!admittedEvidence(request).every((tier) => admittedEvidence(bound).includes(tier)))
    return false;
  const uses = bound.uses ?? ["display"];
  if (!(request.uses ?? ["display"]).every((use) => uses.includes(use))) return false;
  return classesOf(request).every((cls) => {
    const coverage = bound.coverage[cls];
    if (
      !coverage ||
      (coverage !== request.coverage[cls] &&
        !(coverage === "events" && request.coverage[cls] === "current"))
    )
      return false;
    const field = cls === "observation" ? "properties" : "kinds";
    const allowed = bound[field];
    return !allowed || request[field]?.every((code) => allowed.includes(code)) === true;
  });
}

function allowsSelection(offer: PeerOffer | undefined, request: Selection): boolean {
  if (!offer) return false;
  if (!offer.selections) return offered(offer, request.source);
  return (
    offer.sources?.includes(request.source) === true ||
    offer.selections.some((limit) => withinOffer(request, limit))
  );
}

/** The source's other names a peer may hear: those of sources it is offered too. */
const aliasesFor = (offer: PeerOffer | undefined, source: PublishedSource): string[] =>
  source.aliases.filter((id) => offered(offer, id));

/** Which history this instance publishes from, as its journal has it. */
async function readHistory(sql: Sql): Promise<History> {
  const [row] = await sql<{ epoch: string; started_at: Date }[]>`
    SELECT epoch::text AS epoch, started_at FROM conditions.federation_journal`;
  if (row === undefined) throw new Error("the journal has no epoch yet");
  return { epoch: row.epoch, startedAt: row.started_at.toISOString() };
}

/** What every answer to `audience` begins with: between whom it is, and from which history. */
export async function envelope(sql: Sql, ctx: PublisherContext, audience: string) {
  return {
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience,
    history: await readHistory(sql),
  } as const;
}

/** What the polls of a source carry, as this instance's own readers go by it. */
function evidenceOf(row: SourceRow): Evidence | null {
  const { polled_at: polledAt, readings_until: readings } = row;
  const { offers_until: offers, records_until: records } = row;
  return polledAt === null || readings === null || offers === null || records === null
    ? null
    : {
        polledAt: polledAt.toISOString(),
        cadenceSec: row.polled_every_sec ?? 0,
        readingsUntil: readings.toISOString(),
        offersUntil: offers.toISOString(),
        recordsUntil: records.toISOString(),
      };
}

const earlier = (a: string, b: string) => (Date.parse(a) <= Date.parse(b) ? a : b);

/**
 * What a walk may say of a source's polls: nothing later than when it began,
 * since it covers no poll after that, and nothing later than now, since an
 * earlier end holds at once. The interval is the one in force now, by which
 * the next poll is expected.
 */
export const cappedEvidence = (begun: Evidence | null, now: Evidence | null): Evidence | null =>
  begun === null || now === null
    ? (begun ?? now)
    : {
        polledAt: begun.polledAt,
        cadenceSec: now.cadenceSec,
        readingsUntil: earlier(begun.readingsUntil, now.readingsUntil),
        offersUntil: earlier(begun.offersUntil, now.offersUntil),
        recordsUntil: earlier(begun.recordsUntil, now.recordsUntil),
      };

export interface GrantRow {
  id: string;
  audience: string;
  source_id: string;
  selection: Selection;
  selection_hash: string;
  generation: number;
  /** The source's version when its holder was first given this selection: what ended by then it never had. */
  since_version: string;
  withdrawn_through: number;
  rights_digest: string;
  epoch: string;
  issued_at: Date;
  expires_at: Date;
  closed_at: Date | null;
  closed_reason: "denied" | "withdrawn" | "expired" | "released" | null;
}

/** What the tokens of a grant are sealed for. */
export const bindingOf = (grant: GrantRow): TokenBinding => ({
  grant: grant.id,
  generation: grant.generation,
  epoch: grant.epoch,
  selectionHash: grant.selection_hash,
});

/** What is said of a source wherever it is offered or granted. */
const describe = (offer: PeerOffer | undefined, source: PublishedSource) => ({
  source: source.id,
  aliases: aliasesFor(offer, source),
  product: source.product,
  operator: source.operator,
});

/** Whether an entry of an answer stays within its share of the message. */
const fitsEntry = (entry: unknown): boolean =>
  Buffer.byteLength(JSON.stringify(entry), "utf8") <= ENTRY_MAX_BYTES;

function termsOf(ctx: PublisherContext, row: GrantRow, source: PublishedSource): Grant {
  const uses = row.selection.uses ?? ["display"];
  return {
    grant: row.id,
    generation: row.generation,
    ...(row.withdrawn_through > 0 ? { withdrawnThrough: row.withdrawn_through } : {}),
    epoch: row.epoch,
    ...describe(ctx.offerTo(row.audience), source),
    selection: row.selection_hash,
    uses,
    projection: "public",
    eventWindowSec: eventWindowOf(ctx, row.audience),
    rights: {
      digest: source.rightsDigest,
      license: source.license,
      attribution: source.attribution,
    },
    issuedAt: row.issued_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
  };
}

type RefusedSelection = { refused: Refusal; detail: string };

/** Why a selection cannot be granted; undefined when it can. */
function refusalOf(
  selection: Selection,
  source: PublishedSource | undefined,
  offer: PeerOffer | undefined,
): RefusedSelection | undefined {
  const refuse = (refused: Refusal, detail: string): RefusedSelection => ({ refused, detail });
  // A source withheld from this peer is as unknown to it as one that is not here.
  if (source === undefined || !offered(offer, selection.source)) {
    return refuse("unknown_source", "no such source is offered to this instance");
  }
  if (!allowsSelection(offer, selection))
    return refuse("not_published", "the request exceeds the selection offered to this peer");
  if (!source.open) return refuse("not_published", "the source's terms do not let it be passed on");
  if (!source.own) {
    return refuse("not_published", "this instance reads the source from another one");
  }
  if (source.epoch === null)
    return refuse("not_published", "nothing of the source is published yet");
  if (selection.uses?.includes("routing")) {
    return refuse(
      "use_unsupported",
      "live routing needs the measured extent of each reading and its matched parent, which this instance does not vouch for",
    );
  }
  for (const cls of classesOf(selection)) {
    const guarantee = selection.coverage[cls];
    if (guarantee === "every_value" || (guarantee === "events" && cls === "observation")) {
      return refuse(
        "guarantee_unsupported",
        `${cls} records are published as what holds now; values between two reads are not kept for peers`,
      );
    }
    if (guarantee === "events" && !source.journalled.includes(cls as RevisionedClass)) {
      return refuse(
        "events_not_journalled",
        `this instance journals no events of the source's ${cls} records`,
      );
    }
  }
  return undefined;
}

/** A grant before it was made: what it says is measured before anything is written. */
const UNMADE = "00000000-0000-4000-8000-000000000000";

/**
 * Brings what `audience` holds here to what it asks for: a grant for each
 * selection that can be granted, and none for any other. Asking again for
 * what it holds changes nothing until half the grant's time is over. A grant
 * that ended, or whose source's rights or history changed, takes a new
 * generation, under which nothing read before counts.
 *
 * Each grant fits its share of the answer before it is made, so the grants an
 * instance may hold always fit one answer together.
 */
export async function requestGrants(
  ctx: PublisherContext,
  audience: string,
  asked: readonly unknown[],
): Promise<GrantsAnswer> {
  if (asked.length > MAX_SELECTIONS) throw new RangeError("too many selections");
  const now = ctx.now();
  const expiresAt = new Date(Date.parse(now) + GRANT_TTL_SEC * 1000);
  return ctx.sql.begin(async (tx): Promise<GrantsAnswer> => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`federation_grant:${audience}`}, 0))`;
    const offer = (await isPeerBlocked(tx, audience)) ? undefined : ctx.offerTo(audience);
    await tx`
      UPDATE conditions.federation_grant SET closed_at = expires_at, closed_reason = 'expired'
       WHERE audience = ${audience} AND closed_at IS NULL AND expires_at <= ${now}`;
    const selections = asked.map((one) => Selection.safeParse(one));
    const hashes = selections.flatMap((s) => (s.success ? [selectionHash(s.data)] : []));
    // Reserve room for one complete replacement. Closed grants still owe
    // controls until their deadline, so refuse more churn before consuming it.
    const capacity = MAX_SELECTIONS * 2;
    const [count] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT 1 FROM conditions.federation_grant WHERE audience=${audience} LIMIT ${capacity}
      ) retained`;
    let remaining = capacity - (count?.n ?? 0);
    const held = new Map(
      (
        await tx<GrantRow[]>`
          SELECT * FROM conditions.federation_grant WHERE audience = ${audience}
            AND (closed_at IS NULL OR selection_hash = ANY(${hashes}::text[])) FOR UPDATE`
      ).map((row) => [row.selection_hash, row]),
    );
    const sources = await loadPublishedSources(tx, [
      ...new Set(selections.flatMap((s) => (s.success ? [s.data.source] : []))),
    ]);
    const kept = new Set<string>();
    const results: GrantsAnswer["results"] = [];
    for (const parsed of selections) {
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((e) => `${e.path.join(".")}: ${e.message}`)
          .join("; ")
          .slice(0, 500);
        results.push({ refused: "invalid_selection", detail });
        continue;
      }
      const selection = parsed.data;
      const source = sources.get(selection.source);
      const hash = selectionHash(selection);
      const row = held.get(hash);
      const refused = refusalOf(selection, source, offer);
      if (refused !== undefined || source === undefined || source.epoch === null) {
        if (!refused) throw new Error("a grant needs a published source");
        if (row && !source?.open && row.withdrawn_through < row.generation) {
          await tx`UPDATE conditions.federation_grant SET withdrawn_through = generation,
                    closed_at = COALESCE(closed_at, ${now}), closed_reason = 'withdrawn'
                   WHERE id = ${row.id}`;
          row.withdrawn_through = row.generation;
          row.closed_at = new Date(now);
        }
        results.push(
          row?.withdrawn_through
            ? { ...refused, withdrawnThrough: row.withdrawn_through }
            : refused,
        );
        continue;
      }
      if (!row && remaining <= 0) {
        results.push({
          refused: "not_published",
          detail: "this peer has too many previous selections still owed erasures",
        });
        continue;
      }
      const anew: GrantRow = {
        id: row?.id ?? UNMADE,
        audience,
        source_id: source.id,
        selection,
        selection_hash: hash,
        generation: (row?.generation ?? 0) + 1,
        since_version: row?.since_version ?? String(source.version),
        withdrawn_through: row?.withdrawn_through ?? 0,
        rights_digest: source.rightsDigest,
        epoch: source.epoch,
        issued_at: new Date(now),
        expires_at: expiresAt,
        closed_at: null,
        closed_reason: null,
      };
      if (!fitsEntry({ granted: termsOf(ctx, anew, source) })) {
        results.push({
          refused: "not_published",
          detail: "what has to be said of the source takes more room than an answer has for it",
        });
        continue;
      }
      if (!row) remaining--;
      kept.add(hash);
      const stands =
        row !== undefined &&
        row.closed_at === null &&
        row.rights_digest === source.rightsDigest &&
        row.epoch === source.epoch;
      const granted = !stands
        ? await makeGrant(tx, anew)
        : row.expires_at.getTime() - Date.parse(now) < (GRANT_TTL_SEC * 1000) / 2
          ? await extendGrant(tx, row, expiresAt)
          : row;
      held.set(hash, granted);
      results.push({ granted: termsOf(ctx, granted, source) });
    }
    const released = [...held.values()].filter(
      (g) => g.closed_at === null && !kept.has(g.selection_hash),
    );
    await tx`
      UPDATE conditions.federation_grant SET closed_at = ${now}, closed_reason = 'released'
       WHERE id = ANY(${released.map((g) => g.id)}::uuid[])`;
    const answer: GrantsAnswer = {
      type: "GrantsAnswer",
      ...(await envelope(tx, ctx, audience)),
      budget: offer?.budget ?? DEFAULT_BUDGET,
      results,
    };
    const bytes = Buffer.byteLength(JSON.stringify(answer), "utf8");
    if (bytes > MESSAGE_MAX_BYTES.GrantsAnswer) {
      throw new Error(`an answer of ${bytes} bytes to ${audience}: no grant of it was made`);
    }
    return answer;
  }) as Promise<GrantsAnswer>;
}

/** Writes a grant that is new, was closed, or goes on under another generation: one row for what one peer asks of one source. */
async function makeGrant(tx: postgres.TransactionSql, grant: GrantRow): Promise<GrantRow> {
  const [row] = await tx<GrantRow[]>`
    INSERT INTO conditions.federation_grant AS held
      (audience, source_id, selection, selection_hash, since_version, rights_digest, epoch,
       issued_at, expires_at)
    VALUES (${grant.audience}, ${grant.source_id}, ${tx.json(grant.selection as never)},
            ${grant.selection_hash}, ${grant.since_version}, ${grant.rights_digest}, ${grant.epoch},
            ${grant.issued_at}, ${grant.expires_at})
    ON CONFLICT (audience, source_id, selection_hash) DO UPDATE
      SET generation = held.generation + 1, rights_digest = excluded.rights_digest,
          epoch = excluded.epoch, issued_at = excluded.issued_at, expires_at = excluded.expires_at,
          closed_at = NULL, closed_reason = NULL
    RETURNING *`;
  if (row === undefined) throw new Error("the grant was not written");
  return row;
}

async function extendGrant(
  tx: postgres.TransactionSql,
  grant: GrantRow,
  expiresAt: Date,
): Promise<GrantRow> {
  await tx`UPDATE conditions.federation_grant SET expires_at = ${expiresAt} WHERE id = ${grant.id}`;
  return { ...grant, expires_at: expiresAt };
}

/** What a request names a grant by. */
export interface GrantRef {
  grant: string;
  generation: number;
  epoch: string;
}

export type Resolved =
  | { ok: true; grant: GrantRow; source: PublishedSource; reason?: never }
  | {
      ok: false;
      status: GrantRefusal["status"];
      reason: GrantRefusal["reason"];
      /** The grant concerned, when it is the asker's: what it held under it is still subject to erasures. */
      grant?: GrantRow;
      source?: PublishedSource;
    };

/**
 * Judges a stored grant against its source as it is now. A request under
 * another history of the source is told that before anything else of the
 * grant, one that ended included: no position of it means anything any more, so
 * nobody can be told what was erased of it.
 */
function judge(
  ctx: PublisherContext,
  audience: string,
  ref: GrantRef,
  grant: GrantRow | undefined,
  source: PublishedSource | undefined,
  now: string,
): Resolved {
  if (grant === undefined || grant.audience !== audience) {
    return { ok: false, status: "ended", reason: "unknown" };
  }
  const known = { grant, ...(source === undefined ? {} : { source }) };
  const end = (reason: "denied" | "withdrawn" | "expired" | "released") =>
    ({ ok: false, status: "ended", reason, ...known }) as const;
  if (source === undefined) return end("withdrawn");
  if (source.epoch !== ref.epoch) return { ok: false, status: "stale", reason: "epoch", ...known };
  if (!source.open || (ref.generation > 0 && ref.generation <= grant.withdrawn_through))
    return end("withdrawn");
  if (grant.closed_reason !== null) return end(grant.closed_reason);
  if (!source.own || !allowsSelection(ctx.offerTo(audience), grant.selection)) return end("denied");
  if (
    eventClassesOf(grant.selection).some(
      (cls) => !source.journalled.includes(cls as RevisionedClass),
    )
  )
    return end("denied");
  if (grant.expires_at.getTime() <= Date.parse(now)) return end("expired");
  if (grant.epoch !== ref.epoch) return { ok: false, status: "stale", reason: "epoch", ...known };
  if (ref.generation !== grant.generation || source.rightsDigest !== grant.rights_digest) {
    return { ok: false, status: "stale", reason: "generation", ...known };
  }
  if (source.rebuilding) return { ok: false, status: "pending", reason: "rebuilding", ...known };
  return { ok: true, grant, source };
}

/** Where each grant named stands now, for the instance that names it. */
export async function resolveGrants(
  sql: Sql,
  ctx: PublisherContext,
  audience: string,
  refs: readonly GrantRef[],
): Promise<Resolved[]> {
  const rows = await sql<GrantRow[]>`
    SELECT * FROM conditions.federation_grant
     WHERE id = ANY(${refs.map((r) => r.grant)}::uuid[])`;
  const grants = new Map(rows.map((row) => [row.id, row]));
  const sources = await loadPublishedSources(sql, [...new Set(rows.map((row) => row.source_id))]);
  const now = ctx.now();
  return refs.map((ref) => {
    const grant = grants.get(ref.grant);
    return judge(ctx, audience, ref, grant, sources.get(grant?.source_id ?? ""), now);
  });
}

/** Revalidate only the grants a signed response would affirm, after the signer returns. */
export async function grantsStand(
  ctx: PublisherContext,
  audience: string,
  refs: readonly GrantRef[],
  { allowPending = false }: { allowPending?: boolean } = {},
) {
  if (!refs.length) return true;
  // A grant can be issued during a rebuild. No data may leave under it yet.
  return (await resolveGrants(ctx.sql, ctx, audience, refs)).every(
    (result) => result.ok || (allowPending && result.status === "pending"),
  );
}

/** {@link resolveGrants} for one. */
export async function resolveGrant(
  sql: Sql,
  ctx: PublisherContext,
  audience: string,
  ref: GrantRef,
): Promise<Resolved> {
  const [resolved] = await resolveGrants(sql, ctx, audience, [ref]);
  return resolved ?? { ok: false, status: "ended", reason: "unknown" };
}

/** What a message from this instance to another begins with. */
export type Envelope = Awaited<ReturnType<typeof envelope>>;

/** The answer to a request a grant does not carry. */
export function refusal(
  head: Envelope,
  grant: string,
  { status, reason }: { status: GrantRefusal["status"]; reason: GrantRefusal["reason"] },
): GrantRefusal {
  return {
    type: "GrantRefusal",
    ...head,
    grant,
    status,
    reason,
    ...(status === "pending" ? { retryAfterSec: 60 } : {}),
  };
}

/** What an answer was made of, or the refusal that replaces it. */
export type Answered<T> = { ok: true; value: T } | { ok: false; refusal: GrantRefusal };

/**
 * Makes an answer under a grant from one snapshot, and lets it go only if the
 * grant still stands once it is made: a denial committed while a page was
 * read or serialized withholds it, however long that took.
 */
export async function answerUnder<T>(
  ctx: PublisherContext,
  audience: string,
  ref: GrantRef,
  read: (
    tx: postgres.TransactionSql,
    held: { grant: GrantRow; source: PublishedSource; head: Envelope },
  ) => Promise<Answered<T>>,
): Promise<Answered<T>> {
  let revision: string | undefined;
  const made = (await ctx.sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL statement_timeout = '5s'`;
    const resolved = await resolveGrant(tx, ctx, audience, ref);
    const head = await envelope(tx, ctx, audience);
    if (!resolved.ok) return { ok: false, refusal: refusal(head, ref.grant, resolved) };
    revision = resolved.source.restrictedRevision;
    return read(tx, { ...resolved, head });
  })) as Answered<T>;
  if (!made.ok) return made;
  const after = await resolveGrant(ctx.sql, ctx, audience, ref);
  if (after.ok && revision === after.source.restrictedRevision) return made;
  return {
    ok: false,
    refusal: refusal(
      await envelope(ctx.sql, ctx, audience),
      ref.grant,
      after.ok ? { status: "stale", reason: "generation" } : after,
    ),
  };
}

/** Retire at most one batch after the last date a former peer can still request controls. */
export async function pruneClosedGrants(sql: postgres.Sql, now: string): Promise<void> {
  await sql`
    DELETE FROM conditions.federation_grant WHERE id IN (
      SELECT id FROM conditions.federation_grant
       WHERE closed_at < ${new Date(Date.parse(now) - ENDED_GRANT_TOLD_SEC * 1000)}
       ORDER BY closed_at LIMIT ${MAX_SELECTIONS} FOR UPDATE SKIP LOCKED)`;
}

/** One bounded maintenance turn. A later turn continues after the last open grant examined. */
export async function closeLapsedGrants(
  ctx: PublisherContext,
  cursor: { after?: { audience: string; id: string } } = {},
): Promise<number> {
  const rows = await ctx.sql<GrantRow[]>`
    SELECT * FROM conditions.federation_grant WHERE closed_at IS NULL
      AND (audience,id)>(${cursor.after?.audience ?? ""},${cursor.after?.id ?? UNMADE}::uuid)
    ORDER BY audience,id LIMIT ${MAX_SELECTIONS}`;
  const sources = await loadPublishedSources(ctx.sql, [...new Set(rows.map((r) => r.source_id))]);
  const now = ctx.now();
  let closed = 0;
  for (const row of rows) {
    const judged = judge(
      ctx,
      row.audience,
      { grant: row.id, generation: row.generation, epoch: row.epoch },
      row,
      sources.get(row.source_id),
      now,
    );
    if (judged.ok || judged.status !== "ended") continue;
    const done = await ctx.sql`
      UPDATE conditions.federation_grant SET closed_at = ${now}, closed_reason = ${judged.reason as string}
       WHERE id = ${row.id} AND closed_at IS NULL
         -- Asked for again since it was judged, it is another grant.
         AND generation = ${row.generation} AND expires_at = ${row.expires_at}`;
    closed += done.count;
  }
  await pruneClosedGrants(ctx.sql, now);
  const last = rows.length === MAX_SELECTIONS ? rows.at(-1) : undefined;
  if (last) cursor.after = { audience: last.audience, id: last.id };
  else delete cursor.after;
  return closed;
}

/**
 * The sources `audience` could be granted, with what each publishes, in id
 * order. A page is filled from those alone, and the next one is asked for after
 * the last of them: a source that is not offered is named nowhere.
 */
export async function readProducts(
  ctx: PublisherContext,
  audience: string,
  after: string | undefined,
): Promise<ProductsPage> {
  const offer = ctx.offerTo(audience);
  // Apply the offer before pagination. In particular a sparse offer never
  // needs to load all intervening catalogue entries just to fill one page.
  const allowed = offeredIds(offer);
  const rows = await ctx.sql<{ id: string }[]>`
    SELECT p.source_id AS id FROM conditions.source_publication p
      LEFT JOIN conditions.source s ON s.id=p.source_id
     WHERE p.source_id > ${after ?? ""}
       ${allowed === undefined ? ctx.sql`` : ctx.sql`AND p.source_id=ANY(${[...allowed]}::text[])`}
       AND conditions.source_is_own(p.source_id)
       AND (p.source_id=${CROWD_SOURCE_ID} OR
         (s.access_mode='bulk' AND NOT s.withheld @> '{copy}'
          AND p.source_id <> ALL(${[...FUSED_SOURCE_IDS]}::text[]) AND s.license=ANY(${LICENSES.filter((l) => isPublicLicense(l.id)).map((l) => l.id)}::text[])))
     ORDER BY p.source_id LIMIT ${MAX_PRODUCTS + 1}`;
  const sources = await loadPublishedSources(
    ctx.sql,
    rows.map((r) => r.id),
  );
  const shown = rows
    .flatMap((row) => sources.get(row.id) ?? [])
    .filter((s) => s.open && s.own && offered(offer, s.id));
  const page = shown.slice(0, MAX_PRODUCTS);
  const held = await ctx.sql<{ source_id: string; class: RecordClass }[]>`
    SELECT q.id AS source_id, c.class
      FROM unnest(${page.map((s) => s.id)}::text[]) AS q(id)
     CROSS JOIN LATERAL (
       SELECT 'situation' AS class WHERE EXISTS (SELECT 1 FROM conditions.situation r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'feature' WHERE EXISTS (SELECT 1 FROM conditions.feature r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'offer' WHERE EXISTS (SELECT 1 FROM conditions.offer r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'observation' WHERE EXISTS (
         SELECT 1 FROM conditions.observation_latest r WHERE r.source_id = q.id)) c`;
  const last = page.at(-1);
  return {
    type: "ProductsPage",
    ...(await envelope(ctx.sql, ctx, audience)),
    products: page
      .map((s) => {
        const bounds = offer?.selections?.filter((item) => item.source === s.id) ?? [];
        const classes = held
          .filter(
            (h) =>
              h.source_id === s.id &&
              (!bounds.length || bounds.some((item) => item.coverage[h.class])),
          )
          .map((h) => h.class);
        return {
          ...describe(offer, s),
          ...(s.name === null ? {} : { name: s.name }),
          ...(s.country === null ? {} : { country: s.country }),
          license: s.license,
          cadenceSec: s.cadenceSec,
          classes,
          events: classes.filter(
            (cls) =>
              s.journalled.includes(cls as RevisionedClass) &&
              (!bounds.length || bounds.some((item) => item.coverage[cls] === "events")),
          ),
        };
      })
      .filter(fitsEntry),
    ...(shown.length > MAX_PRODUCTS && last !== undefined ? { next: last.id } : {}),
  };
}
