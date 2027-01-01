import { polledStateSec, type SourceExit } from "@openconditions/core";
import {
  ENDED_GRANT_TOLD_SEC,
  GRANT_TTL_SEC,
  type RevisionedClass,
  type SecretsKey,
} from "@openconditions/core/server";
import { isPublicLicense } from "@openconditions/ingest-framework";
import { isFusedSourceId, type RecordClass, sha256Hex } from "@openconditions/model";
import type postgres from "postgres";
import {
  type Evidence,
  type Grant,
  type GrantRefusal,
  type GrantsAnswer,
  PAGE_MAX_BODY_BYTES,
  type ProductsPage,
} from "../contract/messages.js";
import {
  classesOf,
  PROTOCOL_VERSION,
  type Refusal,
  Selection,
  selectionHash,
} from "../contract/selection.js";
import type { TokenBinding } from "../contract/token.js";

/**
 * What this instance grants its peers. A grant is made from what the operator
 * lets the peer have, narrowed by what the peer asks for, and holds only
 * while the source's rights and history are those it was made under. Every
 * answer under a grant begins with {@link resolveGrant} and ends with it:
 * what changed while the answer was made withholds the answer.
 */

export type Sql = postgres.Sql | postgres.TransactionSql;

/** The source of each instance's crowd reports. */
export const CROWD_SOURCE_ID = "crowd";

/** What a grant takes in an answer beside its selection and the texts of its source, with room to spare. */
const GRANT_FRAME_BYTES = 800;

/** How far back a peer reads events unless its trust tier says less. */
export const EVENT_WINDOW_SEC = 30 * 86_400;

/** What a peer is told it may read a minute unless its trust tier says otherwise. */
const DEFAULT_BUDGET: GrantsAnswer["budget"] = { pages: 300, walks: 60 };

/** What the operator lets one peer have: every public source, or those named. */
export interface PeerOffer {
  sources?: readonly string[];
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
  /** It may leave this instance at all. */
  open: boolean;
  rightsDigest: string;
  /** The rest is null for a source nothing of which was ever published. */
  epoch: string | null;
  version: number;
  repairFloor: number;
  eventFloor: number;
  eventsSince: Partial<Record<RevisionedClass, number>>;
  /** Its rows and journal are being brought to its current rights. */
  rebuilding: boolean;
  /** What its last accepted poll carries; null before the first. */
  evidence: Evidence | null;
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
  slowest_cadence_sec: number | null;
  freshness_window_sec: number | null;
  rights: unknown;
  extras_federate: boolean | null;
  epoch: string | null;
  version: string | null;
  repair_floor: string | null;
  event_floor: string | null;
  events_since: Partial<Record<RevisionedClass, number>> | null;
  pending: boolean | null;
  reflected: boolean | null;
  polled_at: Date | null;
  restored: boolean;
}

/**
 * The sources of `ids` as they are published now. A poll is dated by when its
 * attempt finished and holds for the intervals it was accepted at, as this
 * instance's own readers take it: an interval edited since promises nothing yet.
 */
async function loadPublishedSources(
  sql: Sql,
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
           COALESCE(ss.accepted_cadence_sec, s.cadence_sec) AS cadence_sec,
           COALESCE(ss.accepted_slowest_cadence_sec, s.cadence_sec) AS slowest_cadence_sec,
           COALESCE(ss.accepted_freshness_window_sec, s.freshness_window_sec) AS freshness_window_sec,
           s.withheld, s.access_mode, s.rights,
           s.extras_federate, p.epoch::text AS epoch, p.version::text AS version,
           p.repair_floor::text AS repair_floor, p.event_floor::text AS event_floor,
           p.events_since, p.pending, p.withheld AS reflected,
           ss.accepted_finished_at AS polled_at,
           EXISTS (SELECT 1 FROM conditions.instance_recovery) AS restored
      FROM unnest(${ids as string[]}::text[]) AS q(id)
      LEFT JOIN conditions.source s ON s.id = q.id
      LEFT JOIN conditions.source_publication p ON p.source_id = q.id
      LEFT JOIN conditions.source_status ss ON ss.source = q.id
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
  const withheld = row.withheld?.includes("copy") === true;
  return {
    id: row.id,
    aliases: (row.aliases ?? []).filter(mayLeave).map((alias) => alias.id),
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
    rightsDigest: sha256Hex(
      JSON.stringify([row.withheld, row.license, row.rights, row.access_mode, row.extras_federate]),
    ).slice(0, 32),
    epoch: row.epoch,
    version: Number(row.version ?? 0),
    repairFloor: Number(row.repair_floor ?? 0),
    eventFloor: Number(row.event_floor ?? 0),
    eventsSince: row.events_since ?? {},
    rebuilding:
      row.pending === true ||
      (row.reflected !== null && row.reflected !== withheld) ||
      // After a restore, what a source has here is a part of it until one poll read it whole.
      (row.restored && !crowd && row.polled_at === null),
    evidence: evidenceOf(row),
  };
}

const offered = (offer: PeerOffer | undefined, source: string): boolean =>
  offer !== undefined && (offer.sources === undefined || offer.sources.includes(source));

/** The source's other names a peer may hear: those of sources it is offered too. */
const aliasesFor = (offer: PeerOffer | undefined, source: PublishedSource): string[] =>
  source.aliases.filter((id) => offered(offer, id));

/** The classes whose events are journalled, as the operator configured them. */
async function journalledClasses(sql: Sql): Promise<Set<RecordClass>> {
  const rows = await sql<{ record_class: RecordClass }[]>`
    SELECT record_class FROM conditions.event_publication`;
  return new Set(rows.map((row) => row.record_class));
}

/** Which history this instance publishes from, as its journal has it. */
export async function readHistory(sql: Sql): Promise<{ epoch: string; startedAt: string }> {
  const [row] = await sql<{ epoch: string; started_at: Date }[]>`
    SELECT epoch::text AS epoch, started_at FROM conditions.federation_journal`;
  if (row === undefined) throw new Error("the journal has no epoch yet");
  return { epoch: row.epoch, startedAt: row.started_at.toISOString() };
}

/** What a source's last accepted poll carries, by the intervals it was accepted at. */
function evidenceOf(row: SourceRow): Evidence | null {
  if (row.polled_at === null) return null;
  const cadenceSec = row.cadence_sec ?? 0;
  const until = (sec: number) =>
    new Date((row.polled_at as Date).getTime() + sec * 1000).toISOString();
  return {
    polledAt: row.polled_at.toISOString(),
    cadenceSec,
    // As this instance's own readers take a state: the two show the same at any instant.
    statesUntil: until(polledStateSec(cadenceSec)),
    // Never less than this instance waits before it ends the records of a silent source.
    recordsUntil: until(
      Math.max(
        7200,
        4 * cadenceSec,
        2 * (row.slowest_cadence_sec ?? 0),
        row.freshness_window_sec ?? 0,
      ),
    ),
  };
}

export interface GrantRow {
  id: string;
  audience: string;
  source_id: string;
  selection: Selection;
  selection_hash: string;
  generation: number;
  /** The source's version when its holder was first given this selection: what ended by then it never had. */
  since_version: string;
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

function termsOf(ctx: PublisherContext, row: GrantRow, source: PublishedSource): Grant {
  const uses = row.selection.uses ?? ["display"];
  return {
    grant: row.id,
    generation: row.generation,
    epoch: row.epoch,
    origin: ctx.origin,
    audience: row.audience,
    source: source.id,
    aliases: aliasesFor(ctx.offerTo(row.audience), source),
    product: source.product,
    operator: source.operator,
    selection: row.selection,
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

type RefusedSelection = { refused: Refusal; source: string; detail: string };

/** Why a selection cannot be granted; undefined when it can. */
function refusalOf(
  selection: Selection,
  source: PublishedSource | undefined,
  offer: PeerOffer | undefined,
  journalled: ReadonlySet<RecordClass>,
): RefusedSelection | undefined {
  const refuse = (refused: Refusal, detail: string): RefusedSelection => ({
    refused,
    source: selection.source,
    detail,
  });
  // A source withheld from this peer is as unknown to it as one that is not here.
  if (source === undefined || !offered(offer, selection.source)) {
    return refuse("unknown_source", "no such source is offered to this instance");
  }
  if (!source.open) return refuse("not_published", "the source's terms do not let it be passed on");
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
    if (guarantee === "events" && !journalled.has(cls)) {
      return refuse("events_not_journalled", `this instance journals no events of ${cls} records`);
    }
  }
  return undefined;
}

/**
 * Brings what `audience` holds here to what it asks for: a grant for each
 * selection that can be granted, and none for any other. Asking again for
 * what it holds changes nothing until half the grant's time is over. A grant
 * whose source's rights or history changed takes a new generation, under
 * which nothing read before counts.
 */
export async function requestGrants(
  ctx: PublisherContext,
  audience: string,
  asked: readonly unknown[],
): Promise<GrantsAnswer> {
  const offer = ctx.offerTo(audience);
  const now = ctx.now();
  const expiresAt = new Date(Date.parse(now) + GRANT_TTL_SEC * 1000);
  const results = await ctx.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`federation_grant:${audience}`}, 0))`;
    await tx`
      UPDATE conditions.federation_grant SET closed_at = expires_at, closed_reason = 'expired'
       WHERE audience = ${audience} AND closed_at IS NULL AND expires_at <= ${now}`;
    const selections = asked.map((one) => Selection.safeParse(one));
    const sources = await loadPublishedSources(tx, [
      ...new Set(selections.flatMap((s) => (s.success ? [s.data.source] : []))),
    ]);
    const journalled = await journalledClasses(tx);
    const held = new Map(
      (
        await tx<GrantRow[]>`
          SELECT * FROM conditions.federation_grant
           WHERE audience = ${audience} AND closed_at IS NULL FOR UPDATE`
      ).map((row) => [row.selection_hash, row]),
    );
    const kept = new Set<string>();
    const answers: GrantsAnswer["results"] = [];
    let bytes = 0;
    for (const [i, parsed] of selections.entries()) {
      if (!parsed.success) {
        const source = (asked[i] as { source?: unknown } | null)?.source;
        answers.push({
          refused: "invalid_selection",
          source: typeof source === "string" && source.length > 0 ? source.slice(0, 200) : "?",
          detail: parsed.error.issues
            .map((e) => `${e.path.join(".")}: ${e.message}`)
            .join("; ")
            .slice(0, 500),
        });
        continue;
      }
      const selection = parsed.data;
      const source = sources.get(selection.source);
      const refused = refusalOf(selection, source, offer, journalled);
      if (refused !== undefined || source === undefined || source.epoch === null) {
        if (refused !== undefined) answers.push(refused);
        continue;
      }
      const hash = selectionHash(selection);
      const row = held.get(hash);
      bytes += Buffer.byteLength(
        JSON.stringify([selection, ...source.aliases, source.operator, source.attribution]),
      );
      bytes += GRANT_FRAME_BYTES;
      if (bytes > PAGE_MAX_BODY_BYTES) {
        answers.push({
          refused: "too_many_grants",
          source: selection.source,
          detail: "the grants asked for make an answer larger than a message may be",
        });
        continue;
      }
      kept.add(hash);
      const [granted] =
        row === undefined
          ? await tx<GrantRow[]>`
              INSERT INTO conditions.federation_grant
                (audience, source_id, selection, selection_hash, since_version, rights_digest, epoch,
                 issued_at, expires_at)
              VALUES (${audience}, ${selection.source}, ${tx.json(selection as never)}, ${hash},
                      -- One that lapsed and is asked for again goes on from where it was.
                      COALESCE((SELECT min(g.since_version) FROM conditions.federation_grant g
                                 WHERE g.audience = ${audience} AND g.source_id = ${selection.source}
                                   AND g.selection_hash = ${hash}), ${source.version}),
                      ${source.rightsDigest}, ${source.epoch}, ${now}, ${expiresAt})
              RETURNING *`
          : row.rights_digest !== source.rightsDigest || row.epoch !== source.epoch
            ? await tx<GrantRow[]>`
                UPDATE conditions.federation_grant
                   SET generation = generation + 1, rights_digest = ${source.rightsDigest},
                       epoch = ${source.epoch}, issued_at = ${now}, expires_at = ${expiresAt}
                 WHERE id = ${row.id} RETURNING *`
            : row.expires_at.getTime() - Date.parse(now) < (GRANT_TTL_SEC * 1000) / 2
              ? await tx<GrantRow[]>`
                  UPDATE conditions.federation_grant SET expires_at = ${expiresAt}
                   WHERE id = ${row.id} RETURNING *`
              : [row];
      if (granted === undefined) throw new Error("the grant was not written");
      held.set(hash, granted);
      answers.push({ granted: termsOf(ctx, granted, source) });
    }
    const released = [...held.values()].filter((g) => !kept.has(g.selection_hash)).map((g) => g.id);
    if (released.length > 0) {
      await tx`
        UPDATE conditions.federation_grant SET closed_at = ${now}, closed_reason = 'released'
         WHERE id = ANY(${released}::uuid[])`;
    }
    return answers;
  });
  return {
    type: "GrantsAnswer",
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience,
    history: await readHistory(ctx.sql),
    budget: offer?.budget ?? DEFAULT_BUDGET,
    results: results as GrantsAnswer["results"],
  };
}

/** What a request names a grant by. */
export interface GrantRef {
  grant: string;
  generation: number;
  epoch: string;
}

export type Resolved =
  | { ok: true; grant: GrantRow; source: PublishedSource }
  | {
      ok: false;
      status: GrantRefusal["status"];
      reason: GrantRefusal["reason"];
      /** The grant concerned, when it is the asker's: what it held under it is still subject to erasures. */
      grant?: GrantRow;
      source?: PublishedSource;
    };

/** Judges a stored grant against its source as it is now. */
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
  if (source === undefined || !source.open) return end("withdrawn");
  if (grant.closed_reason !== null) return end(grant.closed_reason);
  if (!offered(ctx.offerTo(audience), grant.source_id)) return end("denied");
  if (grant.expires_at.getTime() <= Date.parse(now)) return end("expired");
  if (source.epoch !== grant.epoch || ref.epoch !== grant.epoch) {
    return { ok: false, status: "stale", reason: "epoch", ...known };
  }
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

/** The answer to a request a grant does not carry. */
export function refusal(
  ctx: PublisherContext,
  audience: string,
  grant: string,
  { status, reason }: { status: GrantRefusal["status"]; reason: GrantRefusal["reason"] },
): GrantRefusal {
  return {
    type: "GrantRefusal",
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience,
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
    held: { grant: GrantRow; source: PublishedSource },
  ) => Promise<Answered<T>>,
): Promise<Answered<T>> {
  const made = (await ctx.sql.begin("isolation level repeatable read read only", async (tx) => {
    await tx`SET LOCAL statement_timeout = '5s'`;
    const resolved = await resolveGrant(tx, ctx, audience, ref);
    if (!resolved.ok) return { ok: false, refusal: refusal(ctx, audience, ref.grant, resolved) };
    return read(tx, resolved);
  })) as Answered<T>;
  if (!made.ok) return made;
  const after = await resolveGrant(ctx.sql, ctx, audience, ref);
  return after.ok ? made : { ok: false, refusal: refusal(ctx, audience, ref.grant, after) };
}

/** Closes the grants of `audience`, or of everyone, that the operator no longer offers or whose source's rights are gone. */
export async function closeLapsedGrants(ctx: PublisherContext): Promise<number> {
  const rows = await ctx.sql<GrantRow[]>`
    SELECT * FROM conditions.federation_grant WHERE closed_at IS NULL`;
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
  await ctx.sql`
    DELETE FROM conditions.federation_grant
     WHERE closed_at < ${new Date(Date.parse(now) - ENDED_GRANT_TOLD_SEC * 1000)}`;
  return closed;
}

/** Products a peer page lists at most. */
const PRODUCTS_PER_PAGE = 200;

/** The sources `audience` could be granted, with what each publishes, in id order. */
export async function readProducts(
  ctx: PublisherContext,
  audience: string,
  after: string | undefined,
): Promise<ProductsPage> {
  const offer = ctx.offerTo(audience);
  const rows = await ctx.sql<{ id: string }[]>`
    SELECT p.source_id AS id FROM conditions.source_publication p
     WHERE p.source_id > ${after ?? ""} ORDER BY p.source_id LIMIT ${PRODUCTS_PER_PAGE + 1}`;
  const page = rows.slice(0, PRODUCTS_PER_PAGE).map((row) => row.id);
  const sources = await loadPublishedSources(ctx.sql, page);
  const shown = [...sources.values()].filter((s) => s.open && offered(offer, s.id));
  const held = await ctx.sql<{ source_id: string; class: RecordClass }[]>`
    SELECT q.id AS source_id, c.class
      FROM unnest(${shown.map((s) => s.id)}::text[]) AS q(id)
     CROSS JOIN LATERAL (
       SELECT 'situation' AS class WHERE EXISTS (SELECT 1 FROM conditions.situation r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'feature' WHERE EXISTS (SELECT 1 FROM conditions.feature r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'offer' WHERE EXISTS (SELECT 1 FROM conditions.offer r WHERE r.source_id = q.id)
       UNION ALL
       SELECT 'observation' WHERE EXISTS (
         SELECT 1 FROM conditions.observation_latest r WHERE r.source_id = q.id)) c`;
  const journalled = await journalledClasses(ctx.sql);
  const last = page.at(-1);
  return {
    type: "ProductsPage",
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience,
    products: shown
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((s) => {
        const classes = held.filter((h) => h.source_id === s.id).map((h) => h.class);
        return {
          source: s.id,
          aliases: aliasesFor(offer, s),
          product: s.product,
          operator: s.operator,
          ...(s.name === null ? {} : { name: s.name }),
          ...(s.country === null ? {} : { country: s.country }),
          license: s.license,
          cadenceSec: s.cadenceSec,
          classes,
          events: classes.filter((cls) => journalled.has(cls)),
        };
      }),
    ...(rows.length > PRODUCTS_PER_PAGE && last !== undefined ? { next: last } : {}),
  };
}
