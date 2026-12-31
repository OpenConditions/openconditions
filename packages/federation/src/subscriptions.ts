/**
 * Federation subscription storage and validation (`conditions.federation_subscription`).
 *
 * A subscription is the relationship a peer establishes to receive this
 * instance's outbox, plus HOW it wants delivery. `deliveryMode` layers push
 * (webhook/sse) as a LATENCY optimization over the proven pull contract: the
 * ordering authority is the outbox's composite `(txid, seq)` cursor.
 *
 * `cursor` is the PUSH-CHANNEL cursor. Under `priorityOnly` the push channel
 * carries ONLY priority entries (a situation that closes a road or all its
 * lanes, or an incident), and this cursor advances ONLY across those (the scan
 * is priority-restricted at SQL) — it can never be advanced past a
 * non-priority but subscriber-matching entry, because such an entry is not
 * part of the push channel. COMPLETENESS is the peer's OWN independent pull of
 * `/peer/outbox`, which is never `priorityOnly`-restricted; push is a latency
 * optimization for priority entries, never the completeness channel. A dropped
 * push loses nothing: the push cursor is not advanced (priority entries
 * re-push, idempotently) and the peer's pull covers everything regardless.
 *
 * The filter is a {@link RecordFilter}. Validation is fail-closed: a key the
 * filter does not have is refused, not ignored; a push mode
 * (webhook/sse) demands a NARROW filter (a bbox, a kind, domain, property or
 * privacy-class allow-list, or a maxAge bound) so a subscriber cannot ask the
 * publisher to firehose its whole journal over a push channel; a subscription
 * that wants observations must name their properties, since flow series change
 * by the tens of thousands every minute; and a webhook demands a public https
 * `inboxUrl` (an SSRF-guarded target — the same egress guard the POST later
 * dials through).
 *
 * A subscription is a lease ({@link SUBSCRIPTION_LEASE_SEC}): created with
 * one, renewed by every accepted PATCH. One that ran out stops acting (it is
 * not pushed and its peer no longer sees it) and is deleted by
 * {@link expireSubscriptions}, so a peer that disappeared stops having this
 * instance journal for it.
 */

import { assertPublicUrl } from "@openconditions/ingest-framework";
import { RECORD_CLASSES } from "@openconditions/model";
import type postgres from "postgres";
import { EVIDENCE_TIERS } from "./contract/selection.js";
import { RECORD_FILTER_KEYS, type RecordFilter } from "./record-filter.js";

export type DeliveryMode = "pull" | "webhook" | "sse";
export type SubscriptionStatus = "active" | "push_disabled";

/** The delivery modes a subscription may request. */
export const DELIVERY_MODES: readonly DeliveryMode[] = ["pull", "webhook", "sse"];

/**
 * How long a subscription lasts unless renewed, in seconds: 30 days, the
 * Tier-1 live window. A subscriber away longer than that has to start over
 * from the archive anyway, so a subscription it no longer renews is not worth
 * journalling for.
 */
export const SUBSCRIPTION_LEASE_SEC = 30 * 86_400;

/** When a subscription created or renewed at `now` runs out. */
function leaseEnd(now: string): Date {
  return new Date(Date.parse(now) + SUBSCRIPTION_LEASE_SEC * 1000);
}

export interface FederationSubscription {
  id: string;
  peerId: string;
  filter: RecordFilter;
  deliveryMode: DeliveryMode;
  inboxUrl: string | null;
  /** Last composite `(txid, seq)` cursor delivered/acked to this peer (wire form). */
  cursor: string;
  priorityOnly: boolean;
  pushFailures: number;
  revision: number;
  status: SubscriptionStatus;
  createdAt: string;
  updatedAt: string;
  /** When the lease runs out unless a PATCH renews it (ISO 8601). */
  expiresAt: string;
}

export interface CreateSubscriptionInput {
  filter?: RecordFilter;
  deliveryMode?: DeliveryMode;
  inboxUrl?: string;
  priorityOnly?: boolean;
}

export interface UpdateSubscriptionInput {
  filter?: RecordFilter;
  deliveryMode?: DeliveryMode;
  inboxUrl?: string | null;
  priorityOnly?: boolean;
}

/** Why a subscription request was rejected; the route maps each to an HTTP status. */
export type SubscriptionValidationCode =
  | "invalid-delivery-mode"
  | "over-broad-filter"
  | "invalid-filter"
  | "inbox-required"
  | "inbox-not-public";

export class SubscriptionValidationError extends Error {
  readonly code: SubscriptionValidationCode;
  /** A narrower filter to suggest back to the caller (set for over-broad-filter). */
  readonly recommended?: RecordFilter;

  constructor(code: SubscriptionValidationCode, message: string, recommended?: RecordFilter) {
    super(message);
    this.name = "SubscriptionValidationError";
    this.code = code;
    if (recommended !== undefined) this.recommended = recommended;
  }
}

/** The peer already holds a subscription with this target: `existingId`. */
export class SubscriptionConflictError extends Error {
  constructor(readonly existingId: string) {
    super("the peer already holds a subscription with this delivery target");
    this.name = "SubscriptionConflictError";
  }
}

/** What a push channel is meant for — closures and incidents: a narrower
 *  `kinds` recommendation handed back when a webhook/sse filter is over-broad. */
const RECOMMENDED_NARROW_KINDS = ["closure", "incident"];

/** Rejects an allow-list that is not a non-empty array of non-empty strings
 *  (an open vocabulary — only blank/malformed entries fail). */
function assertStringAllowList(value: unknown, label: string): void {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
  ) {
    throw new SubscriptionValidationError(
      "invalid-filter",
      `${label} must be a non-empty array of non-empty strings`,
    );
  }
}

/**
 * Validates filter VALUES (not just key presence). Untrusted JSON reaches here,
 * so each present field is range/shape checked and a violation throws
 * {@link SubscriptionValidationError} (`invalid-filter`) the route turns into 422.
 * Applied for every delivery mode, so a `pull` subscription cannot store a
 * malformed bbox/maxAge that would later mis-scope its pages either.
 */
function validateFilterValues(filter: RecordFilter): void {
  // Fail closed on a non-object filter (a string/array would let every field read
  // below be `undefined` and pass — then get stored as non-object JSON).
  if (filter === null || typeof filter !== "object" || Array.isArray(filter)) {
    throw new SubscriptionValidationError("invalid-filter", "filter must be a JSON object");
  }

  // A key this build does not know would be ignored, and the subscriber sent
  // more than it asked for.
  const unknownKeys = Object.keys(filter).filter(
    (key) => !(RECORD_FILTER_KEYS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    throw new SubscriptionValidationError(
      "invalid-filter",
      `filter.${unknownKeys[0]} is not a filter this instance knows (${RECORD_FILTER_KEYS.join(", ")})`,
    );
  }

  const bbox: unknown = filter.bbox;
  if (bbox !== undefined) {
    if (
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      !bbox.every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        "filter.bbox must be [west, south, east, north] — four finite numbers",
      );
    }
    const [west, south, east, north] = bbox as [number, number, number, number];
    if (west < -180 || west > 180 || east < -180 || east > 180) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        "filter.bbox longitudes (west, east) must be within [-180, 180]",
      );
    }
    if (south < -90 || south > 90 || north < -90 || north > 90) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        "filter.bbox latitudes (south, north) must be within [-90, 90]",
      );
    }
    if (west >= east) {
      throw new SubscriptionValidationError("invalid-filter", "filter.bbox requires west < east");
    }
    if (south >= north) {
      throw new SubscriptionValidationError("invalid-filter", "filter.bbox requires south < north");
    }
  }

  for (const field of ["kinds", "domains", "properties", "privacyClasses"] as const) {
    if (filter[field] !== undefined) assertStringAllowList(filter[field], `filter.${field}`);
  }
  if (filter.classes !== undefined) {
    assertStringAllowList(filter.classes, "filter.classes");
    const unknown = filter.classes.filter(
      (c) => !(RECORD_CLASSES as readonly string[]).includes(c),
    );
    if (unknown.length > 0) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        `filter.classes must name record classes (${RECORD_CLASSES.join(", ")}), not ${unknown.join(", ")}`,
      );
    }
    if (filter.classes.includes("observation") && filter.properties === undefined) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        "a subscription that wants observations must name their properties (filter.properties)",
      );
    }
  }

  const minEvidenceTier: unknown = filter.minEvidenceTier;
  if (
    minEvidenceTier !== undefined &&
    !(EVIDENCE_TIERS as readonly unknown[]).includes(minEvidenceTier)
  ) {
    throw new SubscriptionValidationError(
      "invalid-filter",
      `filter.minEvidenceTier must be one of ${EVIDENCE_TIERS.join(", ")}`,
    );
  }

  const maxAgeSec: unknown = filter.maxAgeSec;
  if (maxAgeSec !== undefined) {
    if (typeof maxAgeSec !== "number" || !Number.isFinite(maxAgeSec) || maxAgeSec <= 0) {
      throw new SubscriptionValidationError(
        "invalid-filter",
        "filter.maxAgeSec must be a finite number greater than 0",
      );
    }
  }

  const sourceLiveness: unknown = filter.sourceLiveness;
  if (sourceLiveness !== undefined && typeof sourceLiveness !== "boolean") {
    throw new SubscriptionValidationError(
      "invalid-filter",
      "filter.sourceLiveness must be true or false",
    );
  }
}

/**
 * Whether a filter narrows the journal at all (any of the source-side bounds).
 * Naming only classes does not: one class of a busy instance is still its
 * firehose.
 */
export function filterIsBounded(filter: RecordFilter): boolean {
  return (
    filter.bbox !== undefined ||
    filter.kinds !== undefined ||
    filter.domains !== undefined ||
    filter.properties !== undefined ||
    filter.privacyClasses !== undefined ||
    filter.maxAgeSec !== undefined
  );
}

/**
 * Normalizes and validates a create/patch request. Push modes (webhook/sse)
 * require a bounded filter; webhook additionally requires a public https inbox,
 * or one on the subscribing peer's own allowed private host (see
 * {@link InboxHosts}). Throws {@link SubscriptionValidationError} the route
 * turns into 422.
 */
export function validateSubscriptionShape(
  input: {
    filter: RecordFilter;
    deliveryMode: DeliveryMode;
    inboxUrl: string | null;
    priorityOnly: boolean;
  },
  inboxHosts?: InboxHosts,
): void {
  if (!DELIVERY_MODES.includes(input.deliveryMode)) {
    throw new SubscriptionValidationError(
      "invalid-delivery-mode",
      `deliveryMode must be one of ${DELIVERY_MODES.join(", ")}`,
    );
  }

  // Value-level validation runs for every mode — a malformed bbox/maxAge is
  // refused whether the subscription pulls or is pushed.
  validateFilterValues(input.filter);

  const isPush = input.deliveryMode === "webhook" || input.deliveryMode === "sse";

  if (isPush && !filterIsBounded(input.filter)) {
    throw new SubscriptionValidationError(
      "over-broad-filter",
      "a webhook/sse subscription needs a bounded filter (a bbox, a kinds, " +
        "domains, properties or privacyClasses allow-list, or a maxAgeSec " +
        "bound) — an unbounded push would firehose the whole journal",
      { ...input.filter, kinds: RECOMMENDED_NARROW_KINDS },
    );
  }

  if (input.deliveryMode === "webhook") {
    if (input.inboxUrl === null || input.inboxUrl.length === 0) {
      throw new SubscriptionValidationError(
        "inbox-required",
        "a webhook subscription requires an inboxUrl",
      );
    }
    assertInboxUrl(input.inboxUrl, inboxHosts);
  } else if (input.inboxUrl !== null && input.inboxUrl.length > 0) {
    // A non-webhook mode still gets its inbox SSRF-checked if one is supplied,
    // so a later PATCH to webhook cannot smuggle a private target in unchecked.
    assertInboxUrl(input.inboxUrl, inboxHosts);
  }
}

/**
 * The private hosts this instance reaches (OPENCONDITIONS_EGRESS_ALLOWED_HOSTS)
 * and the subscribing peer's pinned actor URL. A webhook inbox on the peer's
 * own host, where that is allowed, may be private and plain http, as the
 * service's other requests to it are; one on any other allowed host is
 * refused, since the push egress would reach it.
 */
export interface InboxHosts {
  allowedHosts: ReadonlySet<string>;
  actorUrl?: string;
}

/** A URL's host as the egress guard compares it: lower case, IPv6 unbracketed. */
function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

/** Rejects a non-public or non-https inbox target (the webhook POST egress
 *  re-guards through guardedFetch, but the target is refused up front too). */
function assertInboxUrl(inboxUrl: string, inboxHosts?: InboxHosts): void {
  let parsed: URL;
  try {
    parsed = new URL(inboxUrl);
  } catch {
    throw new SubscriptionValidationError("inbox-not-public", "inboxUrl is not a valid URL");
  }
  const host = hostOf(parsed);
  const actorUrl = inboxHosts?.actorUrl;
  const allowed = inboxHosts?.allowedHosts.has(host) ?? false;
  const own =
    allowed &&
    actorUrl !== undefined &&
    URL.canParse(actorUrl) &&
    hostOf(new URL(actorUrl)) === host;
  if (allowed && !own) {
    throw new SubscriptionValidationError(
      "inbox-not-public",
      "inboxUrl on a private host must be on the subscribing peer's own host",
    );
  }
  if (parsed.protocol !== "https:" && !(own && parsed.protocol === "http:")) {
    throw new SubscriptionValidationError("inbox-not-public", "inboxUrl must be an https URL");
  }
  try {
    assertPublicUrl(inboxUrl, own ? new Set([host]) : undefined);
  } catch {
    throw new SubscriptionValidationError(
      "inbox-not-public",
      "inboxUrl must be a public address (no loopback/private/link-local targets)",
    );
  }
}

interface SubscriptionRow {
  id: string;
  peer_id: string;
  filter: RecordFilter;
  delivery_mode: DeliveryMode;
  inbox_url: string | null;
  cursor: string;
  priority_only: boolean;
  push_failures: number;
  revision: number;
  status: SubscriptionStatus;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
}

function rowToSubscription(row: SubscriptionRow): FederationSubscription {
  return {
    id: row.id,
    peerId: row.peer_id,
    filter: row.filter,
    deliveryMode: row.delivery_mode,
    inboxUrl: row.inbox_url,
    cursor: row.cursor,
    priorityOnly: row.priority_only,
    pushFailures: row.push_failures,
    revision: row.revision,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
  };
}

/**
 * Creates a subscription for `peerId`. Validates the shape first (throws
 * {@link SubscriptionValidationError} on an over-broad/invalid request), then
 * inserts a fresh row at the journal-start cursor `"0.0"`, leased for
 * {@link SUBSCRIPTION_LEASE_SEC}. A pull subscription, or a webhook to an
 * inbox, the peer already holds is refused with
 * {@link SubscriptionConflictError}: the peer patches that one. The peer's
 * expired subscriptions are deleted first, in the same transaction, so one not
 * yet deleted never answers 409 for a subscription the peer cannot see.
 */
export async function createSubscription(
  sql: postgres.Sql,
  peerId: string,
  input: CreateSubscriptionInput,
  now: string,
  inboxHosts?: InboxHosts,
): Promise<FederationSubscription> {
  const filter = input.filter ?? {};
  const deliveryMode = input.deliveryMode ?? "pull";
  const inboxUrl = input.inboxUrl ?? null;
  const priorityOnly = input.priorityOnly ?? true;

  validateSubscriptionShape({ filter, deliveryMode, inboxUrl, priorityOnly }, inboxHosts);

  const id = globalThis.crypto.randomUUID();
  const at = new Date(now);
  return sql.begin(async (tx) => {
    await tx`
      DELETE FROM conditions.federation_subscription
      WHERE peer_id = ${peerId} AND expires_at <= ${at}`;
    const [row] = await tx<SubscriptionRow[]>`
      INSERT INTO conditions.federation_subscription
        (id, peer_id, filter, delivery_mode, inbox_url, cursor, priority_only, status,
         created_at, updated_at, expires_at)
      VALUES (${id}, ${peerId}, ${tx.json(filter as never)}, ${deliveryMode}, ${inboxUrl},
              '0.0', ${priorityOnly}, 'active', ${at}, ${at}, ${leaseEnd(now)})
      ON CONFLICT DO NOTHING
      RETURNING *`;
    if (row === undefined) {
      const held = await heldTarget(tx, peerId, deliveryMode, inboxUrl);
      throw new SubscriptionConflictError(held ?? "");
    }
    return rowToSubscription(row);
  });
}

/** Lists a peer's own subscriptions whose lease has not run out at `now`, newest first. */
export async function listSubscriptions(
  sql: postgres.Sql,
  peerId: string,
  now: string,
): Promise<FederationSubscription[]> {
  const rows = await sql<SubscriptionRow[]>`
    SELECT * FROM conditions.federation_subscription
    WHERE peer_id = ${peerId} AND expires_at > ${new Date(now)}
    ORDER BY created_at DESC, id DESC`;
  return rows.map(rowToSubscription);
}

/**
 * Loads one subscription by id, or null if it does not exist or its lease
 * ran out at `now`.
 */
export async function getSubscription(
  sql: postgres.Sql,
  id: string,
  now: string,
): Promise<FederationSubscription | null> {
  const [row] = await sql<SubscriptionRow[]>`
    SELECT * FROM conditions.federation_subscription
    WHERE id = ${id} AND expires_at > ${new Date(now)}`;
  return row ? rowToSubscription(row) : null;
}

/**
 * Deletes the subscriptions whose lease ran out at `now`, returning which:
 * their peers stopped renewing them.
 */
export async function expireSubscriptions(
  sql: postgres.Sql,
  now: string,
): Promise<{ id: string; peerId: string }[]> {
  const rows = await sql<{ id: string; peer_id: string }[]>`
    DELETE FROM conditions.federation_subscription
    WHERE expires_at <= ${new Date(now)}
    RETURNING id, peer_id`;
  return rows.map((row) => ({ id: row.id, peerId: row.peer_id }));
}

/**
 * Patches a subscription's filter/deliveryMode/inboxUrl/priorityOnly. The MERGED
 * shape is validated (so a PATCH cannot leave the row over-broad or with a bad
 * inbox), and the effective values are written. Returns the updated row, or null
 * if it does not exist. `existing` is passed so the route can enforce ownership
 * before the locked read merges against current state.
 *
 * A PATCH also RE-ENABLES push: `status` resets to `active` and `push_failures`
 * to 0. A peer whose inbox went down (flipping the row to `push_disabled`) fixes
 * it and PATCHes — e.g. a new `inboxUrl` — to resume push without having to
 * DELETE and recreate (and re-push history). The push cursor is left untouched,
 * so resumption is exactly where delivery stalled.
 *
 * Every accepted PATCH, one that changes nothing included, renews the lease
 * for {@link SUBSCRIPTION_LEASE_SEC} from `now`. A subscription whose lease
 * already ran out is not patched (null): the peer creates it again.
 */
export async function updateSubscription(
  sql: postgres.Sql,
  existing: FederationSubscription,
  patch: UpdateSubscriptionInput,
  now: string,
  inboxHosts?: InboxHosts,
): Promise<FederationSubscription | null> {
  return sql.begin(async (tx) => {
    const [current] = await tx<SubscriptionRow[]>`
      SELECT * FROM conditions.federation_subscription
      WHERE id = ${existing.id} AND peer_id = ${existing.peerId}
        AND expires_at > ${new Date(now)} FOR UPDATE`;
    if (!current) return null;
    const filter = patch.filter ?? current.filter;
    const deliveryMode = patch.deliveryMode ?? current.delivery_mode;
    const inboxUrl = patch.inboxUrl !== undefined ? patch.inboxUrl : current.inbox_url;
    const priorityOnly = patch.priorityOnly ?? current.priority_only;
    validateSubscriptionShape({ filter, deliveryMode, inboxUrl, priorityOnly }, inboxHosts);
    // An expired subscription of the peer's must not stand in the way either.
    await tx`
      DELETE FROM conditions.federation_subscription
      WHERE peer_id = ${current.peer_id} AND expires_at <= ${new Date(now)}`;
    const held = await heldTarget(tx, current.peer_id, deliveryMode, inboxUrl, current.id);
    if (held !== undefined) throw new SubscriptionConflictError(held);
    const [row] = await tx<SubscriptionRow[]>`
      UPDATE conditions.federation_subscription
      SET filter = ${tx.json(filter as never)}, delivery_mode = ${deliveryMode},
          inbox_url = ${inboxUrl}, priority_only = ${priorityOnly},
          status = 'active', push_failures = 0, revision = revision + 1,
          updated_at = ${new Date(now)}, expires_at = ${leaseEnd(now)}
      WHERE id = ${current.id} RETURNING *`;
    if (row === undefined) return null;
    return rowToSubscription(row);
  });
}

/**
 * The peer's subscription that already pushes to `inboxUrl` (a webhook) or
 * journals for its pull, other than `except`; undefined when none does. SSE
 * subscriptions are not counted: each is its own stream.
 */
async function heldTarget(
  sql: postgres.Sql | postgres.TransactionSql,
  peerId: string,
  deliveryMode: DeliveryMode,
  inboxUrl: string | null,
  except = "",
): Promise<string | undefined> {
  if (deliveryMode === "sse") return undefined;
  const [row] = await sql<{ id: string }[]>`
    SELECT id FROM conditions.federation_subscription
    WHERE peer_id = ${peerId} AND delivery_mode = ${deliveryMode}
      AND coalesce(inbox_url, '') = ${inboxUrl ?? ""} AND id <> ${except}`;
  return row?.id;
}

/** Deletes a subscription by id; returns whether a row was removed. */
export async function deleteSubscription(sql: postgres.Sql, id: string): Promise<boolean> {
  const rows =
    await sql`DELETE FROM conditions.federation_subscription WHERE id = ${id} RETURNING id`;
  return rows.length > 0;
}
