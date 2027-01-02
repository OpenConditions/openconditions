import { seriesKeyOf } from "@openconditions/core";
import { coreLog, resolveInstanceId } from "@openconditions/core/server";
import type {
  ClaimFacts,
  OutputFacts,
  SlotDescriptor,
  UnlicensedSource,
} from "@openconditions/importer-contract";
import type {
  CatalogFeed,
  ParseOutput,
  RecordDraft,
  SkipCounts,
} from "@openconditions/ingest-framework";
import {
  captureLicensing,
  effectiveRights,
  permissionsOf,
  resolveAttribution,
  reusableLicense,
} from "@openconditions/ingest-framework";
import {
  AttributionPublisher,
  type GrantState,
  type Licensing,
  type Registry,
  type RoutingRights,
  sourceRecordId,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import type { FlowOutput } from "@openconditions/road-network";
import {
  guardWriteBatches,
  LatestCache,
  type LatestCacheWrite,
  openSourcePublication,
  RAW_SOURCES,
  RAW_UNARCHIVED,
  type SourcePublication,
  tombstoneRecords,
  type WriteContext,
  type WriteSummary,
  writeSnapshotIn,
} from "@openconditions/storage";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import { type AttemptTerminal, guardEffects, type WorkPermit } from "../authority/permit.js";
import { spentBy } from "../authority/spent.js";
import { reservePublication } from "../capacity/publication.js";
import { slotOf } from "../domains.js";
import { assertSlotFormat } from "../source-formats.js";
import { heldText, type Whole } from "./completeness.js";
import { answeredOnly, type Heard } from "./heard.js";
import { dropUnheldRefs, keepStoredOffers } from "./kept-offers.js";
import {
  checkDecision,
  checkWindow,
  type MessageWindow,
  storeDecision,
  storeWindow,
  suppressedRecords,
} from "./message-window.js";
import {
  describeConflict,
  describeConflicts,
  type OwnershipConflict,
  setAsideOwnershipConflicts,
} from "./ownership.js";
import type { ReplayLayout } from "./replay-input.js";
import { advanceClocks } from "./report-clocks.js";
import { checkRetainedReadings } from "./retained-readings.js";
import type { Part } from "./roles.js";
import type { SessionPublication } from "./session.js";
import {
  type PublicationFacts,
  type SourcePollOutcome,
  upsertSourceStatus,
} from "./source-status.js";
import { keepUnread, NOTHING_UNREAD, type Unread } from "./unread-records.js";
import { retainUnstated } from "./unstated-records.js";

type Sql = postgres.Sql;

/** The model a poll seals its records against, and the instance it writes as. */
export interface WriteModel {
  registry: Registry;
  instanceId: string;
}

/**
 * The production registry and this instance's id, unless the caller supplies
 * its own. The id is the one the service validated at boot.
 */
export function writeModel(over: Partial<WriteModel> = {}): WriteModel {
  return {
    registry: over.registry ?? productionRegistry(),
    instanceId: over.instanceId ?? resolveInstanceId(),
  };
}

const grantState = (value: boolean | null): GrantState =>
  value === null ? "unknown" : value ? "yes" : "no";

/**
 * A review date or instant as the full UTC instant routing evidence requires
 * (a date alone is its midnight UTC); null when absent or unreadable.
 */
function reviewInstant(value: string | undefined): string | null {
  if (value === undefined) return null;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * A feed's rights as records carry them: the permission for each use (a grant
 * resting on checked evidence is `yes`, an unchecked one `unknown`, a denial
 * `no`), whether credit is required, the evidence the rights rest on (the
 * terms page, else the licence's; the licence id) and when the terms were
 * reviewed.
 */
export function routingRightsOf(
  src: Pick<CatalogFeed, "rights" | "evidence" | "terms" | "license" | "licenseUrl">,
): RoutingRights {
  const permissions = permissionsOf(src.rights, src.evidence);
  return {
    source_redistribution: permissions.redistribute,
    derived_redistribution: permissions.derive,
    commercial_use: permissions.commercial,
    // An obligation, not a use: what the licence asks for holds either way.
    attribution_required: grantState(src.rights.attributionRequired),
    retention: permissions.retain,
    evidence_origin: src.terms?.url ?? src.licenseUrl ?? null,
    evidence_version: src.license,
    reviewed_at: reviewInstant(src.terms?.reviewedAt),
  };
}

/** The service a record names as its issuer, where its slot's records may name one. */
function issuerOf(
  draft: RecordDraft,
  credits: SlotDescriptor["credits"],
): { name: string; url?: string } | undefined {
  // Every camera image may credit the operator it came from.
  if (credits !== "issuer" && draft["property"] !== "camera.image") return undefined;
  const { attribution } = draft["provenance"] as { attribution?: Record<string, unknown> };
  const issuer = AttributionPublisher.safeParse(attribution?.["publisher"]);
  return issuer.success ? issuer.data : undefined;
}

/** What a source's records are credited under. */
type Credited = Pick<
  CatalogFeed,
  "id" | "name" | "license" | "licenseUrl" | "rights" | "evidence" | "terms"
>;

/**
 * The publisher a record was taken from and the licence its data is under, for
 * a slot whose records each come under their own publisher's: the rights are
 * the registry's for that licence, as far as the feed's terms leave them. A
 * record that names none is no record of such a slot.
 */
function takenFrom(
  draft: RecordDraft,
  src: CatalogFeed,
): { publisher: { name: string }; credited: Credited } {
  const { upstream } = draft["provenance"] as {
    upstream?: { publisher?: string; license?: string }[];
  };
  const publisher = AttributionPublisher.safeParse({ name: upstream?.[0]?.publisher });
  const license = reusableLicense(upstream?.[0]?.license);
  if (upstream?.length !== 1 || !publisher.success || license === undefined)
    throw new Error(`${src.id}: a record names no one publisher and licence it is under`);
  return {
    publisher: publisher.data,
    credited: {
      id: src.id,
      name: publisher.data.name,
      license: license.id,
      licenseUrl: license.url,
      rights: effectiveRights(license.id, src.terms),
      evidence: src.evidence,
      ...(src.terms === undefined ? {} : { terms: src.terms }),
    },
  };
}

/**
 * Stamps the reviewed catalogue onto a draft's attribution at the ingestion
 * boundary: provider, licence, the catalogue child and parent policy it was
 * selected under, and the grants of its rights. A payload never states its
 * own rights; they come from the configuration, which a slot whose records
 * name their own publisher's licence looks up in the licence registry.
 */
export function stampAttribution(
  draft: RecordDraft,
  src: CatalogFeed,
  polledAt?: Date,
): RecordDraft {
  return attributionStamp(src, polledAt)(draft);
}

/**
 * When the data a draft credits was observed: its reading's instant, or the
 * start of its interval; undefined for a draft that states neither.
 */
function observedAt(draft: RecordDraft): Date | undefined {
  const time = draft["phenomenonTime"] as { instant?: unknown; start?: unknown } | undefined;
  const at = time?.instant ?? time?.start;
  if (typeof at !== "string") return undefined;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// Bound retention even when a feed supplies a different credit for every record.
const MAX_UPSTREAM_CREDITS = 128;

/** Only newly captured, validated licensing trees can be shared across drafts. */
function freezeCapture(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeCapture(child);
  Object.freeze(value);
}

/**
 * {@link stampAttribution} for the drafts of one poll. The catalogue's
 * `{year}` is the UTC year of the draft's reading, else of the poll
 * (`polledAt`, now when unset). Drafts that credit the feed alone share one
 * attribution object per year, so the write validates it once
 * (`Registry.observationDraftValidator`).
 */
export function attributionStamp(
  src: CatalogFeed,
  polledAt: Date = new Date(),
): (draft: RecordDraft) => RecordDraft {
  const slot = slotOf(src);
  const policyIds =
    src.policyIds ?? (src.parentSourceId ? [src.parentSourceId, src.id] : undefined);
  const attributionOf = (
    publisher: { name: string; url?: string } | undefined,
    at: Date,
    credited: Credited = src,
  ) => ({
    provider: resolveAttribution(src.attribution, at),
    ...(publisher ? { publisher } : {}),
    name: src.name,
    url: src.homepage,
    licensing: captureLicensing(credited),
    license: credited.license,
    ...(credited.licenseUrl ? { licenseUrl: credited.licenseUrl } : {}),
    ...(src.parentSourceId ? { parentSourceId: src.parentSourceId, childSourceId: src.id } : {}),
    ...(policyIds && policyIds.length > 0 ? { policyIds } : {}),
    rights: routingRightsOf(credited),
  });
  // One per year credited: a poll spans two at most, across New Year.
  const feedAttributions = new Map<number, ReturnType<typeof attributionOf>>();
  // Within this poll the source id is fixed. Upstream captures depend only on
  // the exact publisher and licence strings, independent of the reading year.
  const byPublisher = new Map<string, Map<string, Licensing>>();
  let credits = 0;
  function upstreamLicensing(name: string, license: string): Licensing {
    const known = byPublisher.get(name);
    const hit = known?.get(license);
    if (hit !== undefined) return hit;
    const captured = captureLicensing({ id: src.id, name, license });
    if (credits < MAX_UPSTREAM_CREDITS) {
      freezeCapture(captured);
      if (known) known.set(license, captured);
      else byPublisher.set(name, new Map([[license, captured]]));
      credits++;
    }
    return captured;
  }
  return (draft) => {
    const provenance = draft["provenance"] as Record<string, unknown> | undefined;
    if (provenance === undefined) return draft;
    assertSlotFormat(src, provenance["sourceFormat"]);
    const source = slot.credits === "upstream" ? takenFrom(draft, src) : undefined;
    const publisher = source?.publisher ?? issuerOf(draft, slot.credits);
    const at = observedAt(draft) ?? polledAt;
    let feedAttribution = feedAttributions.get(at.getUTCFullYear());
    if (publisher === undefined && feedAttribution === undefined) {
      feedAttribution = attributionOf(undefined, at);
      feedAttributions.set(at.getUTCFullYear(), feedAttribution);
    }
    return {
      ...draft,
      provenance: {
        ...provenance,
        ...(Array.isArray(provenance["upstream"])
          ? {
              upstream: provenance["upstream"].map((raw) => {
                if (!raw || typeof raw !== "object") return raw;
                const upstream = raw as Record<string, unknown>;
                // A source snapshot is already acquired evidence, including an
                // explicit absence of scoped terms. Never fill it from today's registry.
                if (upstream["source"] !== undefined) return upstream;
                return {
                  ...upstream,
                  licensing:
                    upstream["licensing"] ??
                    upstreamLicensing(
                      String(upstream["publisher"] ?? src.name),
                      String(upstream["license"] ?? "NOASSERTION"),
                    ),
                };
              }),
            }
          : {}),
        attribution: publisher ? attributionOf(publisher, at, source?.credited) : feedAttribution,
      },
    };
  };
}

/** One poll's identity, as its status and its records name it. */
export interface PollIdentity {
  /** When the poll started. */
  at: string;
  /** The poll attempt row, closed by the publication; also the raw payloads' fetch id. */
  id: number;
  /** The authority the publication commits under. */
  permit: WorkPermit;
  payloadHashes?: readonly string[];
  replay?: ReplayLayout;
  /** What it accepts of its endpoints, unless what it was told of now is not `believed`, or a part `refused`. */
  heard: (believed: boolean, refused?: readonly Part[]) => Heard;
}

type Counts = Omit<PublicationFacts, "wrote">;

interface PublicationInput {
  rejected: number;
  skipped?: SkipCounts;
  unlicensedSources?: readonly UnlicensedSource[];
  poll: PollIdentity;
  durationMs: number;
  now: string;
  model: WriteModel;
  session?: SessionPublication;
  incompleteAcquisition?: boolean;
  /** Answers of earlier polls were read again, for the sweep ended what they said. */
  reread?: boolean;
  /** Present when replacing a live list or its accumulated changes. */
  changesCovered?: boolean;
}

/** Opens a poll's publication, a session's only while the state it was made from stands. */
async function openPublication(
  tx: postgres.TransactionSql,
  sourceId: string,
  { session, poll }: PublicationInput,
): Promise<SourcePublication> {
  // Under the source's lock, so what another writer of it logged meanwhile is not counted.
  const publication = await openSourcePublication(tx, [sourceId]);
  const [row] = await tx<{ lsn: string }[]>`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
  spentBy(poll.permit).walFrom = row?.lsn ?? null;
  const storage = spentBy(poll.permit).storage;
  if (storage) {
    await storage.hold(tx);
    guardWriteBatches(tx, (bytes) => storage.hold(tx, bytes));
  }
  await session?.begin(tx);
  return publication;
}

// A withheld shrink leaves omitted series open. A change nobody could read leaves
// a gap. Neither can advance the cursor or the deadline of all readings. A
// reading that was read and rejected is no gap: its own series lapses.
const acceptsReadings = (input: PublicationInput, summary: WriteSummary): boolean =>
  summary.observations.withheld === undefined && input.changesCovered !== false;

/**
 * What a publication accepts of the endpoints it was made from: nothing of a list it
 * withheld, nor of a part of which not one record could be stored.
 */
const heardWith = (
  input: PublicationInput,
  summary: WriteSummary,
  refused: readonly Part[] = [],
): Heard => input.poll.heard(acceptsReadings(input, summary), refused);

/**
 * The records a write did not store: refused, left out for another with the same
 * id, or a reading too late for the history of its closed hour.
 */
export const refusedIn = ({ rejected, repeated, observations }: WriteSummary): number =>
  rejected.length + repeated.length + observations.pastRollup;

/** How many records of an answer are stored now as it states them, and how many could not be. */
interface Taken {
  cls: "situation" | "feature" | "offer" | "observation";
  accepted: number;
  refused: number;
}

/** What became of the drafts of the class a poll is about. */
function takenOf(cls: Taken["cls"], drafts: readonly RecordDraft[], summary: WriteSummary): Taken {
  const refused =
    summary.rejected.filter((r) => r.class === cls).length +
    (cls === "observation" ? summary.observations.pastRollup : 0);
  const stated = new Set(drafts.map((d) => d["id"])).size;
  return { cls, refused, accepted: Math.max(0, stated - refused) };
}

/** Why nothing holds that an answer says of a class, where not one record of it could be stored. */
function refusedWhole({ cls, accepted, refused }: Taken, summary: WriteSummary) {
  // A reading too late for its history may still be its series' latest.
  const stored = accepted > 0 || (cls === "observation" && summary.observations.latest > 0);
  if (stored || refused === 0) return undefined;
  const why = summary.rejected.find((r) => r.class === cls)?.issues[0]?.message;
  return `every ${cls} of the answer was refused (${refused})${why === undefined ? "" : `: ${why}`}`;
}

/** What of the live states is held back, since when and until when at the earliest, for the status. */
function withheldText(
  { poll: { permit } }: PublicationInput,
  { observations: { withheld } }: WriteSummary,
): string | undefined {
  if (withheld === undefined || permit.schedule === undefined) return undefined;
  const { series, held, shrink } = withheld;
  return (
    `the answer states ${held - series} of ${held} readings in effect, and the other ${series} ` +
    `are not ended: ${heldText(shrink, permit.schedule)}`
  );
}

/** Closes it with its attempt, a session's with the state it came to. */
async function closePublication(
  tx: postgres.TransactionSql,
  input: PublicationInput,
  terminal: AttemptTerminal,
  summary: WriteSummary,
  heard: Heard,
  taken: Taken,
  { completeWindow = false, failed = false }: { completeWindow?: boolean; failed?: boolean } = {},
): Promise<void> {
  const { session, poll, incompleteAcquisition } = input;
  terminal.accepted = taken.accepted;
  await session?.commit(tx);
  await spentBy(poll.permit).storage?.finish(
    tx,
    terminal,
    heard.states === "heard" &&
      !incompleteAcquisition &&
      (completeWindow ||
        (terminal.error === null &&
          (terminal.outcome === "changed" || terminal.outcome === "complete_empty"))),
  );
  // An answer of which not one record could be stored confirms nothing, unless it says that
  // and keeps what it lists. Changes may all be of the few places whose states cannot be stored.
  const refusal =
    input.changesCovered === undefined && !failed ? refusedWhole(taken, summary) : undefined;
  if (refusal !== undefined) throw new Error(refusal);
  await guardEffects(tx, poll.permit, terminal);
}

/**
 * Ends the records of a class the publisher ended itself, and those whose own
 * expiry is past, in a source that says nothing by leaving a record out.
 */
async function endStated(
  publication: SourcePublication,
  sourceId: string,
  cls: "situation" | "feature",
  ended: readonly string[],
  context: WriteContext,
  summary: WriteSummary,
): Promise<void> {
  const { tx } = publication;
  const ids = ended.map((id) => sourceRecordId(cls, sourceId, id));
  const rows = await tx<{ id: string; stated: boolean }[]>`
    SELECT id, id = ANY(${ids}::text[]) AS stated FROM conditions.${tx(cls)}
     WHERE source_id = ${sourceId} AND tombstoned_at IS NULL
       AND (id = ANY(${ids}::text[]) OR expires_at <= ${context.now}::timestamptz)`;
  for (const [stated, reason] of [
    [true, "withdrawn"],
    [false, "expired"],
  ] as const) {
    const of = rows.filter((row) => row.stated === stated).map(({ id }) => id);
    if (of.length === 0) continue;
    await tombstoneRecords(publication, sourceId, cls, of, reason, context, summary);
    if (stated) summary.counts[cls].withdrawn += of.length;
  }
}

/** A publication's outcome, as its source's status stores it and its poll returns it. */
type PublicationOutcome = Extract<
  SourcePollOutcome,
  "changed" | "complete_empty" | "partial" | "failed"
>;

/** A committed publication of features or readings. */
export interface Published {
  summary: WriteSummary;
  counts: Counts;
  outcome: PublicationOutcome;
  /** What it accepted of its poll's endpoints. */
  heard: Heard;
  /** Why the poll failed all the same: nothing of its answer could be stored. */
  failure?: string;
}

const publicationOutcome = ({ states }: Heard, empty = false): PublicationOutcome =>
  states === "withheld" ? "partial" : empty ? "complete_empty" : "changed";

async function recordPublication(
  tx: postgres.TransactionSql,
  src: Pick<CatalogFeed, "id" | "freshnessWindowSec">,
  input: PublicationInput,
  counts: Counts,
  outcome: PublicationOutcome,
  wrote: PublicationFacts["wrote"],
  heard: Heard,
  warning?: string,
): Promise<AttemptTerminal> {
  return upsertSourceStatus(
    tx,
    src.id,
    {
      freshnessWindowSec: src.freshnessWindowSec,
      outcome,
      attemptAt: input.poll.at,
      networkValidated: input.session?.networkValidated ?? true,
      durationMs: input.durationMs,
      ...(input.skipped ? { skipped: input.skipped } : {}),
      ...(input.unlicensedSources ? { unlicensedSources: input.unlicensedSources } : {}),
      ...(input.poll.payloadHashes ? { payloadHashes: input.poll.payloadHashes } : {}),
      heard,
      ...(warning ? { error: warning } : {}),
      publication: { ...counts, wrote },
    },
    input.poll.permit.schedule,
  );
}

/**
 * Writes one poll's situations of an event feed and closes its attempt, in
 * one transaction under the source's lock, so the records, their revisions,
 * their binding work and the source status commit together. A stored situation
 * the poll no longer holds is withdrawn only where it holds them all (`whole`, as
 * `completeness.ts` decides) and none of the entries nobody could read may be of it
 * (`unread`, {@link keepUnread}). A draft that does not validate is rejected and counted; a
 * poll holding more situations than a source may publish is refused whole.
 */
export async function publishSituations(
  sql: Sql,
  src: Pick<CatalogFeed, "id" | "freshnessWindowSec">,
  input: PublicationInput & {
    situations: readonly RecordDraft[];
    /** The messages a rolling bulletin's poll was decoded from, and what was decided on them. */
    window?: MessageWindow;
    bulletin?: ParseOutput["bulletin"];
    /** Whether a stored situation that is not among these has ended. */
    whole: boolean;
    /** The entries of the answer nobody could read, and whether ids are kept from one to the next. */
    unread?: Unread;
    stable?: boolean;
    /** Why the poll failed though it is written: it only says which of the stored records stand. */
    failure?: string;
    /** Shown on the status beside the publication, such as why it ends nothing. */
    warning?: string;
    sourcePublishedAt?: string;
    atomicCandidate?: boolean;
    clocks?: ParseOutput["clocks"];
  },
): Promise<Omit<Published, "counts">> {
  await reservePublication(sql, input.poll.permit, input);
  const { session, whole, unread = NOTHING_UNREAD } = input;
  let outcome: PublicationOutcome =
    input.bulletin || session?.partial
      ? "partial"
      : input.situations.length === 0 && whole && unread.entries === 0
        ? "complete_empty"
        : "changed";
  return knownCommit(sql, async (tx) => {
    const publication = await openPublication(tx, src.id, input);
    // A delayed generation can still be within its freshness window. Check
    // under the same lock as withdrawals, including after a terminal-only poll.
    const published = input.sourcePublishedAt;
    let repeated = false;
    if (published !== undefined) {
      const [previous] = await tx<
        { source_published_at: Date | null }[]
      >`SELECT source_published_at FROM conditions.source_status WHERE source = ${src.id}`;
      if (previous?.source_published_at) {
        const last = new Date(previous.source_published_at).getTime();
        if (Date.parse(published) < last) throw new Error("older situation snapshot");
        repeated = Date.parse(published) === last;
      }
    }
    if (input.clocks) await advanceClocks(publication, src.id, input.clocks);
    const { window, bulletin } = input;
    if (window) {
      if (!bulletin) throw new Error("bulletin: its reader decided nothing on its messages");
      checkDecision(window, bulletin);
      await checkWindow(tx, src.id, window, input.now);
    }
    const context = {
      ...writeContext(input),
      atomicCandidate: input.atomicCandidate === true,
      complete: window ? false : { feature: true, situation: whole, offer: true },
    };
    const kept =
      whole || unread.entries > 0
        ? await keepUnread(publication, src.id, "situation", {
            drafts: input.situations,
            registry: input.model.registry,
            unread,
            whole: whole && !window,
            stable: input.stable !== false,
            now: input.now,
          })
        : undefined;
    const situations = kept?.drafts ?? input.situations;
    const ids = situations.map((d) => String(d["id"]));
    const summary = await writeSnapshotIn(
      publication,
      src.id,
      { situations },
      kept === undefined ? context : { ...context, retained: kept.retained },
    );
    if (session && !whole) {
      await endStated(publication, src.id, "situation", session.ended, context, summary);
    }
    if (window && bulletin) {
      if (summary.rejected.length > 0)
        throw new Error("bulletin: a rejected record refuses all of its messages");
      const of = { stated: ids, now: input.now };
      const held = await suppressedRecords(tx, src.id, window, bulletin, of);
      await tombstoneRecords(publication, src.id, "situation", held, "withdrawn", context, summary);
      summary.counts.situation.withdrawn += held.length;
      await storeWindow(tx, src.id, window.messages, input.now);
      await storeDecision(tx, src.id, window, bulletin, input.now);
    }
    if (input.clocks && summary.rejected.length > 0)
      throw new Error("a rejected record refuses the whole answer its clocks are of");
    const [liveRow] = await tx<{ live: number; covered: boolean }[]>`
      SELECT count(*)::int AS live,
             ${window ? tx`count(*) FILTER (WHERE NOT (id = ANY(${ids}::text[]))) = 0` : tx`false`} AS covered
        FROM conditions.situation
       WHERE source_id = ${src.id} AND tombstoned_at IS NULL`;
    const live = liveRow?.live ?? 0;
    if (session && live === 0 && outcome === "changed") outcome = "complete_empty";
    const counts = summary.counts.situation;
    // Read again after a sweep, the same snapshot brings back what that ended.
    const added = input.reread ? 0 : counts.created + counts.restored;
    if (repeated && (added || counts.updated || counts.withdrawn))
      throw new Error("conflicting situation snapshots at the same publication time");
    // A feed that never withdraws by absence can still be replayed if this
    // poll supplied every live situation. Never diff a subset against a union.
    if (
      input.poll.replay &&
      kept?.composed !== true &&
      summary.rejected.length === 0 &&
      live === new Set(ids).size
    ) {
      await tx`UPDATE conditions.source_poll_attempt SET replay = ${tx.json(input.poll.replay)}
               WHERE id = ${input.poll.id} AND source = ${src.id}
                 AND NOT EXISTS (SELECT 1 FROM ${tx.unsafe(RAW_SOURCES)} s
                                  WHERE s.id = ${src.id} AND ${tx.unsafe(RAW_UNARCHIVED)})`;
    }
    // Every message of it came, whatever its reader withholds for what one says.
    const wholeWindow = !!window && !!bulletin && !input.warning && !session?.partial;
    const note = await kept?.note(summary);
    const taken = takenOf("situation", input.situations, summary);
    // What an answer lists that nobody could store stands all the same. Nothing else holds.
    const failure =
      input.failure ?? (note === undefined ? undefined : refusedWhole(taken, summary));
    if (failure !== undefined) outcome = "failed";
    const all = heardWith(input, summary, failure === undefined ? [] : ["readings"]);
    // A window can confirm every retained situation without proving national absence.
    // A narrower answer must never renew records it did not cover.
    const covers =
      wholeWindow &&
      bulletin.withheld === 0 &&
      liveRow?.covered === true &&
      all.states === "heard" &&
      !input.incompleteAcquisition;
    const heard = outcome !== "partial" || covers ? all : answeredOnly(all);
    const terminal = await recordPublication(
      tx,
      src,
      input,
      {
        activeEvents: live,
        rowCount: live,
        inserted: counts.created + counts.restored,
        updated: counts.updated,
        deleted: counts.withdrawn,
        rejected: input.rejected + refusedIn(summary),
      },
      outcome,
      // What a partial answer leaves out was not written again.
      heard === all ? ["records"] : [],
      heard,
      [failure, input.warning, note].filter((text) => text !== undefined).join(". ") ||
        session?.partial ||
        (bulletin &&
          `partial bulletin: expired=${bulletin.expired}, withheld=${bulletin.withheld}, unresolved=${bulletin.diagnostics.length}` +
            (window?.lacks === undefined ? "" : `; ${window.lacks}`)),
    );
    if (published !== undefined) {
      await tx`UPDATE conditions.source_status SET source_published_at = ${published}::timestamptz WHERE source = ${src.id}`;
    }
    await closePublication(tx, input, terminal, summary, heard, taken, {
      completeWindow: wholeWindow,
      failed: failure !== undefined,
    });
    return { summary, outcome, heard, ...(failure === undefined ? {} : { failure }) };
  });
}

/**
 * A poll's congestion situations with the start of the ones still under way:
 * a queue a poll derives again began when it was first derived, not at this
 * poll's readings, so it stays one situation instead of taking a revision
 * every poll. One that cleared (its situation withdrawn) starts anew.
 */
async function withOngoingOnsets(
  tx: postgres.TransactionSql,
  sourceId: string,
  situations: readonly RecordDraft[],
): Promise<RecordDraft[]> {
  if (situations.length === 0) return [];
  const ids = situations.map((d) => String(d["id"]));
  const ongoing = new Map(
    (
      await tx<{ id: string; start: string }[]>`
        SELECT id, record -> 'validity' ->> 'start' AS start FROM conditions.situation
         WHERE source_id = ${sourceId} AND tombstoned_at IS NULL AND id = ANY(${ids}::text[])
           AND record -> 'validity' ? 'start'`
    ).map((r) => [r.id, r.start]),
  );
  return situations.map((draft) => {
    const start = ongoing.get(String(draft["id"]));
    const validity = draft["validity"] as { start?: string } | undefined;
    if (start === undefined || validity?.start === undefined) return draft;
    if (Date.parse(start) >= Date.parse(validity.start)) return draft;
    return { ...draft, validity: { ...validity, start } };
  });
}

/**
 * Writes one poll of a flow feed and closes its attempt, in one transaction
 * under the source's lock: its measurement sites, their readings and the
 * congestion situations derived from them. The poll holds every derived
 * situation, so a cleared one is withdrawn, unless `situationsComplete` is
 * false (the poll could not derive any), which keeps the stored ones. It
 * holds only the sites that reported, so a site is never withdrawn for
 * missing one poll (the sweep retires the sites of a source that stopped
 * polling), unless `featuresComplete` says that it holds them all. A poll that `restatesTransient` ends the transient series it no
 * longer restates.
 *
 * The publication counts keep their meaning, records written: a new or
 * restored site or situation is inserted, a changed one or a new reading is
 * updated, a cleared situation deleted; the row count is the source's live
 * sites and situations.
 */
export async function publishFlows(
  sql: Sql,
  src: Pick<CatalogFeed, "id" | "freshnessWindowSec">,
  input: PublicationInput & {
    output: FlowOutput;
    atomic?: boolean;
    /** Whether the poll could derive all congestion there is: what it did not derive has cleared. */
    situationsComplete: boolean;
    /** The poll holds every feature of the source. */
    featuresComplete: boolean;
    /** The entries of its lists nobody could read. */
    unread?: Unread;
    /** Shown on the status beside the publication, such as why it ends nothing. */
    warning?: string;
    /** The poll restates every transient reading in effect: one it does not restate has ended. */
    restatesTransient?: boolean;
    /** Whether the readings are kept as history; default true. */
    keepsHistory?: boolean;
    stableSeries?: boolean;
    completeSeries?: boolean;
    /** Enough polls have stated the change that most of its places go through. */
    confirmedChange?: boolean;
  },
): Promise<Published> {
  await reservePublication(sql, input.poll.permit, input.output);
  const cache = latestCache.begin(src.id);
  const published = knownCommit<Published>(sql, async (tx) => {
    const publication = await openPublication(tx, src.id, input);
    const { output } = input;
    const keeping = input.featuresComplete
      ? await keepUnread(publication, src.id, "feature", {
          drafts: output.features,
          registry: input.model.registry,
          unread: input.unread ?? NOTHING_UNREAD,
          whole: true,
          stable: input.stableSeries === true,
          now: input.now,
        })
      : undefined;
    const summary = await writeSnapshotIn(
      publication,
      src.id,
      {
        situations: await withOngoingOnsets(tx, src.id, output.situations),
        features: output.features,
        observations: output.observations,
      },
      {
        ...writeContext(input),
        complete: {
          situation: input.situationsComplete,
          feature: input.featuresComplete,
        },
        ...(keeping === undefined ? {} : { retained: keeping.retained }),
        restatesTransient: input.restatesTransient === true,
        stableSeries: input.stableSeries === true,
        confirmedChange: input.confirmedChange === true,
        completeSeries:
          (input.completeSeries ?? input.featuresComplete) &&
          input.rejected === 0 &&
          !input.warning &&
          !input.incompleteAcquisition,
        ...(input.keepsHistory === false ? { keepsHistory: false } : {}),
        latestCache: cache,
      },
    );
    if (
      input.atomic &&
      (summary.rejected.length > 0 || summary.observations.withheld !== undefined)
    ) {
      throw new Error("atomic measurements: canonical rejection or withholding");
    }
    // Change-only readings can be cache hits. Confirm the stored value only
    // when this payload actually repeated it, excluding superseded drafts.
    const rejectedIds = new Set(
      summary.rejected.filter((r) => r.class === "observation").map((r) => r.id),
    );
    const confirmations = [];
    for (const draft of output.observations) {
      if (draft["property"] !== "traffic.los" || rejectedIds.has(draft["id"] as string)) continue;
      const { subjectKey, qualifierKey } = seriesKeyOf(draft);
      const time = draft["phenomenonTime"] as { instant?: string; start?: string };
      confirmations.push({
        subject: subjectKey,
        qualifier: qualifierKey,
        value: (draft["result"] as RecordDraft)["value"],
        starts_at: time.instant ?? time.start,
      });
    }
    if (confirmations.length > 0) {
      await tx`
        UPDATE conditions.observation_latest l SET los_confirmed_at = ${input.poll.at}
        FROM jsonb_to_recordset(${JSON.stringify(confirmations)}::text::jsonb)
          AS c(subject text, qualifier text, value text, starts_at timestamptz)
        WHERE l.source_id = ${src.id} AND l.property = 'traffic.los'
          AND l.subject_key = c.subject AND l.qualifier_key = c.qualifier
          AND l.value_text = c.value AND l.effective_from <= c.starts_at`;
    }
    const [live] = await tx<{ features: number; situations: number }[]>`
      SELECT (SELECT count(*)::int FROM conditions.feature
               WHERE source_id = ${src.id} AND tombstoned_at IS NULL) AS features,
             (SELECT count(*)::int FROM conditions.situation
               WHERE source_id = ${src.id} AND tombstoned_at IS NULL) AS situations`;
    const f = summary.counts.feature;
    const s = summary.counts.situation;
    const liveFeatures = live?.features ?? 0;
    const liveSituations = live?.situations ?? 0;
    const counts: Counts = {
      activeEvents: liveSituations,
      rowCount: liveFeatures + liveSituations,
      inserted: f.created + f.restored + s.created + s.restored,
      updated: f.updated + s.updated + summary.observations.kept,
      deleted: f.withdrawn + s.withdrawn,
      rejected: input.rejected + refusedIn(summary),
    };
    const heard = heardWith(input, summary);
    const outcome = publicationOutcome(heard);
    const terminal = await recordPublication(
      tx,
      src,
      input,
      counts,
      outcome,
      ["records"],
      heard,
      input.warning ?? (await keeping?.note(summary)),
    );
    const taken = takenOf("observation", output.observations, summary);
    await closePublication(tx, input, terminal, summary, heard, taken);
    return { summary, counts, outcome, heard };
  });
  return withCache(cache, published);
}

/** Check the resulting stored publication, including readings omitted by this poll.
 * The caller holds the source lock and has not committed its writes yet.
 */
async function assertCoherentReadings(
  tx: postgres.TransactionSql,
  sourceId: string,
): Promise<void> {
  const conflicts = await tx`
    SELECT 1 FROM conditions.observation_latest o
    LEFT JOIN conditions.feature f ON f.id = o.feature_id AND f.source_id = o.source_id
    WHERE o.source_id = ${sourceId} AND (
      f.id IS NULL OR f.tombstoned_at IS NOT NULL OR
      o.template #> '{provenance,attribution}' IS DISTINCT FROM f.record #> '{provenance,attribution}' OR
      o.template #> '{provenance,upstream}' IS DISTINCT FROM f.record #> '{provenance,upstream}'
    ) LIMIT 1`;
  if (conflicts.length > 0)
    throw new Error(
      `${sourceId}: rights incoherence, retained readings require a coherent full restatement`,
    );
}

/**
 * Writes one poll of a features feed and closes its attempt, in one
 * transaction under the source's lock: its features, their readings and its
 * offers. A stored feature or offer it no longer holds is withdrawn where it holds
 * them all (`whole`, as `completeness.ts` decides); readings are never withdrawn, a series
 * outliving a missing reading, but where it holds every state
 * a polled change-only series it does not state ends. The
 * row count is the source's live features. A poll that went on without the role
 * its offers are read from (`offersLeftOut`) withdraws none for being absent:
 * see `keepStoredOffers`.
 */
export async function publishFeatures(
  sql: Sql,
  src: Pick<CatalogFeed, "id" | "freshnessWindowSec">,
  input: PublicationInput & {
    output: Pick<
      ParseOutput,
      "features" | "observations" | "offers" | "offersNamedOnly" | "publication" | "unlicensed"
    >;
    /** The classes the poll holds whole: a stored record of one that is not in it has ended. */
    whole: Omit<Whole, "situations">;
    /** The entries of its lists nobody could read, and whether ids are kept from one poll to the next. */
    unread?: Unread;
    stable?: boolean;
    /** Why the poll failed though it is written: it only says which of the stored sites stand. */
    failure?: string;
    /** The stations and channels the source's metadata covers: any other stored reading refuses the poll. */
    covered?: { stated: OutputFacts["covered"] };
    /** Which ids only one feature may hold, checked where the poll does not replace them all. */
    claims?: ClaimFacts;
    /** All stored records and retained reading rights have to agree before commit. */
    atomicCoherence?: boolean;
    /** Shown on the status beside the publication, e.g. a held payload standing in for a failed role. */
    warning?: string;
    /** The role the offers are read from is not in the output: the stored ones stand while valid. */
    offersLeftOut?: boolean;
    atomicCandidate?: boolean;
    observationRevisions?: import("@openconditions/ingest-framework").ObservationRevision[];
  },
): Promise<Published> {
  await reservePublication(sql, input.poll.permit, {
    ...input.output,
    observationRevisions: input.observationRevisions,
  });
  const cache = latestCache.begin(src.id);
  const published = knownCommit<Published>(sql, async (tx) => {
    const publication = await openPublication(tx, src.id, input);
    const { output, whole } = input;
    const context = writeContext(input);
    if (input.covered) {
      const { observations } = output;
      await checkRetainedReadings(tx, src.id, input.covered.stated, observations, input.now);
    }
    let features = output.features;
    let conflicts: OwnershipConflict[] = [];
    if (input.claims && !whole.features) {
      // Read under the source's lock, so racing publications see each other's owners.
      const retained = await tx<{ record: Record<string, unknown> }[]>`
        SELECT record FROM conditions.feature WHERE source_id=${src.id}
          AND tombstoned_at IS NULL
          AND (record->'freshness'->>'expiresAt')::timestamptz > ${input.now}::timestamptz`;
      ({ accepted: features, conflicts } = setAsideOwnershipConflicts(
        output.features,
        retained.map(({ record }) => record),
        input.claims,
      ));
      if (conflicts.length > 0 && features.length === 0)
        throw new Error(`${describeConflicts(conflicts)}; preserving last-good publication`);
    }
    if (output.publication?.sourcePublishedAt !== undefined) {
      const [previous] = await tx<
        { source_published_at: Date | null }[]
      >`SELECT source_published_at FROM conditions.source_status WHERE source = ${src.id}`;
      if (
        previous?.source_published_at &&
        Date.parse(output.publication.sourcePublishedAt) <=
          new Date(previous.source_published_at).getTime()
      )
        throw new Error("source publication did not advance beyond the last accepted publication");
    }

    const stated = output.publication?.stated;
    if (stated) {
      context.retained = await retainUnstated(
        publication,
        src.id,
        context.instanceId,
        input.now,
        { features, offers: output.offers, offersLeftOut: input.offersLeftOut === true },
        stated,
      );
    }

    const { unread = NOTHING_UNREAD } = input;
    const keeping =
      whole.features || unread.entries > 0
        ? await keepUnread(publication, src.id, "feature", {
            drafts: features,
            registry: input.model.registry,
            offers: output.offers,
            left: output.unlicensed?.sites ?? [],
            unread,
            whole: whole.features,
            stable: input.stable !== false,
            now: input.now,
          })
        : undefined;
    if (keeping) context.retained = new Set([...(context.retained ?? []), ...keeping.retained]);

    if (input.atomicCoherence) {
      const previous = await tx<{ record: RecordDraft }[]>`
        SELECT record FROM conditions.feature WHERE source_id = ${src.id} AND tombstoned_at IS NULL`;
      const candidates = new Map(output.features.map((f) => [f["id"], f]));
      for (const { record } of previous) {
        const candidate = candidates.get(record["id"]);
        const channels = (candidate?.["components"] ?? []) as { key: string }[];
        if (
          !candidate ||
          ((record["components"] ?? []) as { key: string }[]).some(
            (c) => !channels.some((n) => n.key === c.key),
          )
        )
          throw new Error(
            `${src.id}: membership shrink requires coherent retirement of retained readings`,
          );
      }
    }
    const kept = input.offersLeftOut
      ? await keepStoredOffers(
          tx,
          src.id,
          context,
          { features, offers: output.offers, offersNamedOnly: output.offersNamedOnly },
          whole.features,
        )
      : undefined;
    if (output.offersNamedOnly && kept === undefined)
      features = dropUnheldRefs(features, output.offers);
    const summary = await writeSnapshotIn(
      publication,
      src.id,
      {
        features: kept?.features ?? features,
        observations: output.observations,
        offers: output.offers,
      },
      {
        ...context,
        atomicCandidate: input.atomicCandidate === true,
        observationRevisions: input.observationRevisions,
        complete: { feature: whole.features, offer: kept === undefined && whole.offers },
        statesComplete: whole.states && input.changesCovered !== false,
        leftOut: output.unlicensed?.sites ?? [],
        latestCache: cache,
      },
    );
    if (kept !== undefined && kept.ended.length > 0) {
      await tombstoneRecords(
        publication,
        src.id,
        "offer",
        kept.ended,
        "withdrawn",
        context,
        summary,
      );
      summary.counts.offer.withdrawn += kept.ended.length;
    }
    // A rejected feature would leave the ids it claims to whoever asks next.
    if (input.claims && summary.rejected.length > 0)
      throw new Error(`${src.id}: rejected publication; preserving last-good`);
    for (const conflict of conflicts)
      summary.rejected.push({
        class: "feature",
        id: conflict.id,
        issues: [
          { path: ["extras"], code: "ownership_conflict", message: describeConflict(conflict) },
        ],
      });
    if (input.atomicCoherence) {
      if (summary.rejected.length > 0 || summary.observations.withheld !== undefined)
        throw new Error(
          `${src.id}: publication rejected, storage did not accept the complete generation`,
        );
      await assertCoherentReadings(tx, src.id);
    }
    const [liveRow] = await tx<{ live: number }[]>`
      SELECT count(*)::int AS live FROM conditions.feature
       WHERE source_id = ${src.id} AND tombstoned_at IS NULL`;
    const live = liveRow?.live ?? 0;
    const f = summary.counts.feature;
    const o = summary.counts.offer;
    const counts: Counts = {
      activeEvents: live,
      rowCount: live,
      inserted: f.created + f.restored + o.created + o.restored,
      updated: f.updated + o.updated + summary.observations.kept,
      deleted: f.withdrawn + o.withdrawn,
      rejected: input.rejected + refusedIn(summary),
    };
    // The sites stand all the same, and confirm no state or price beside them.
    const states =
      input.changesCovered === undefined
        ? refusedWhole(takenOf("observation", output.observations, summary), summary)
        : undefined;
    const prices = refusedWhole(takenOf("offer", output.offers, summary), summary);
    const note = await keeping?.note(summary);
    const taken = takenOf("feature", output.features, summary);
    // What an answer lists that nobody could store stands all the same. Nothing else holds.
    const failure =
      input.failure ?? (note === undefined ? undefined : refusedWhole(taken, summary));
    const heard = heardWith(input, summary, [
      ...(states || failure ? (["readings"] as const) : []),
      ...(prices || failure ? (["offers"] as const) : []),
    ]);
    const listed = output.features.length + (output.unlicensed?.sites.length ?? 0);
    const outcome = failure === undefined ? publicationOutcome(heard, listed === 0) : "failed";
    const terminal = await recordPublication(
      tx,
      src,
      input,
      counts,
      outcome,
      kept === undefined && !prices && !failure ? ["offers", "records"] : ["records"],
      heard,
      conflicts.length > 0
        ? describeConflicts(conflicts)
        : [failure, input.warning ?? states ?? prices ?? withheldText(input, summary), note]
            .filter((text) => text !== undefined)
            .join(". ") || undefined,
    );
    if (output.publication?.sourcePublishedAt !== undefined) {
      await tx`UPDATE conditions.source_status
        SET source_published_at = ${output.publication.sourcePublishedAt}::timestamptz
        WHERE source = ${src.id}`;
    }
    await closePublication(tx, input, terminal, summary, heard, taken, {
      failed: failure !== undefined,
    });
    return {
      summary,
      counts,
      outcome,
      heard,
      ...(failure === undefined ? {} : { failure }),
    };
  });
  return withCache(cache, published);
}

/**
 * Writes the readings of a poll that fetched live states alone and closes its
 * attempt, in one transaction under the source's lock. The poll holds no
 * feature and no offer, so none is touched or withdrawn; it is a successful
 * poll of the source all the same. When it lists every state its source
 * publishes (`statesComplete`), a polled change-only series it does not state
 * ends, as in {@link publishFeatures}. The row count stays the source's live
 * features.
 */
export async function publishReadings(
  sql: Sql,
  src: Pick<CatalogFeed, "id" | "freshnessWindowSec">,
  input: PublicationInput & {
    observations: readonly RecordDraft[];
    /** Every state of the source is in the readings: a polled series they do not state has ended. */
    statesComplete: boolean;
    atomicCandidate?: boolean;
    observationRevisions?: import("@openconditions/ingest-framework").ObservationRevision[];
    /** All stored records and retained reading rights have to agree before commit. */
    atomicCoherence?: boolean;
    /** Shown on the status beside the publication, e.g. a held payload standing in for a failed role. */
    warning?: string;
  },
): Promise<Published> {
  await reservePublication(sql, input.poll.permit, input);
  const cache = latestCache.begin(src.id);
  const published = knownCommit<Published>(sql, async (tx) => {
    const publication = await openPublication(tx, src.id, input);
    const summary = await writeSnapshotIn(
      publication,
      src.id,
      { observations: input.observations },
      {
        ...writeContext(input),
        complete: false,
        statesComplete: input.statesComplete && input.changesCovered !== false,
        latestCache: cache,
        atomicCandidate: input.atomicCandidate === true,
        observationRevisions: input.observationRevisions,
      },
    );
    if (input.atomicCoherence) {
      if (summary.rejected.length > 0 || summary.observations.withheld !== undefined)
        throw new Error(
          `${src.id}: publication rejected, storage did not accept the complete generation`,
        );
      await assertCoherentReadings(tx, src.id);
    }
    const [liveRow] = await tx<{ live: number }[]>`
      SELECT count(*)::int AS live FROM conditions.feature
       WHERE source_id = ${src.id} AND tombstoned_at IS NULL`;
    const live = liveRow?.live ?? 0;
    const counts: Counts = {
      activeEvents: live,
      rowCount: live,
      inserted: 0,
      updated: summary.observations.kept,
      deleted: 0,
      rejected: input.rejected + refusedIn(summary),
    };
    const heard = heardWith(input, summary);
    const outcome = publicationOutcome(heard);
    const terminal = await recordPublication(
      tx,
      src,
      input,
      counts,
      outcome,
      [],
      heard,
      input.warning ?? withheldText(input, summary),
    );
    const taken = takenOf("observation", input.observations, summary);
    await closePublication(tx, input, terminal, summary, heard, taken);
    return { summary, counts, outcome, heard };
  });
  return withCache(cache, published);
}

/**
 * What this process's polls left in their sources' latest rows: a poll
 * reads no reading back that it shows unchanged. A feed polls in one
 * process; a restart starts it empty. Its budget is a share of this
 * process's heap limit, or `OPENCONDITIONS_LATEST_CACHE_MB`.
 */
const latestCache = new LatestCache();

/** A poll's transaction, the cache taking what it wrote when it commits and forgetting it when not. */
function withCache<T>(cache: LatestCacheWrite, transaction: Promise<T>): Promise<T> {
  return transaction.then(
    (done) => {
      cache.commit();
      return done;
    },
    (err: unknown) => {
      cache.discard();
      throw err;
    },
  );
}

/** The write context of a poll's complete snapshot. */
function writeContext(
  input: Pick<PublicationInput, "poll" | "now" | "model" | "reread">,
): WriteContext {
  return {
    registry: input.model.registry,
    instanceId: input.model.instanceId,
    now: input.now,
    polledAt: input.poll.at,
    complete: true,
    reread: input.reread === true,
    fetchId: input.poll.id,
    ...(input.poll.payloadHashes ? { payloadHashes: input.poll.payloadHashes } : {}),
  };
}

/** The situations a write changed: what the binder has to place again. */
export function changedSituations(summary: WriteSummary): string[] {
  return summary.changed.filter((c) => c.class === "situation").map((c) => c.id);
}

/** Logs the drafts a write rejected or left out, with their first issues, so a parser defect is visible. */
export function logRejections(sourceId: string, summary: WriteSummary): void {
  for (const r of summary.rejected.slice(0, 5)) {
    coreLog.warn(
      `[ingest] ${sourceId}: rejected ${r.class} ${r.id ?? "(no id)"}: ` +
        r.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
    );
  }
  if (summary.rejected.length > 5) {
    coreLog.warn(`[ingest] ${sourceId}: … and ${summary.rejected.length - 5} more rejected`);
  }
  if (summary.repeated.length > 0) {
    const ids = [...new Set(summary.repeated.map((r) => r.id))];
    coreLog.warn(
      `[ingest] ${sourceId}: ${summary.repeated.length} record(s) left out for a later one ` +
        `with the same id: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""}`,
    );
  }
}
