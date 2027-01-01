/**
 * Webhook push delivery — a LATENCY optimization over the pull contract, NOT a
 * second ordering authority and NOT the completeness channel.
 *
 * THE CHANNEL CONTRACT (read this before touching the cursor).
 *  - The webhook push channel delivers ONLY priority entries when `priorityOnly`
 *    is set (a situation that closes a road or all its lanes, or an incident) —
 *    a low-latency alert path. Under `priorityOnly: false` it is full-fidelity
 *    (every subscriber-matching entry).
 *  - `subscription.cursor` is the PUSH-CHANNEL cursor: it advances ONLY over
 *    entries that are eligible for THIS channel. Under `priorityOnly` the SQL scan
 *    is restricted to priority entries ({@link readOutbox}'s `priorityOnly`),
 *    so the frontier is over the priority subsequence and the cursor can NEVER be
 *    advanced past a non-priority (but subscriber-filter-matching) event — such an
 *    event is simply not part of the push channel. This closes the skip where a
 *    matching-but-non-priority event would be stranded behind an advanced cursor.
 *  - COMPLETENESS (every matching event, priority AND non-priority) is guaranteed
 *    by the peer's OWN read of each source under its grants, which
 *    `priorityOnly` does not restrict. A push failure loses
 *    nothing: the publisher does not advance the push cursor (so the same priority
 *    events re-push, idempotently — the peer dedups on the composite cursor), and
 *    the peer's next pull covers everything regardless.
 *
 * A pushed page is the outbox page, so it stays within the byte budget a
 * receiver accepts: a large run goes out over several cycles, the cursor
 * moving page by page. A gap requires an acknowledged POST even with no entries.
 *
 * Consecutive failures accrue on the row; once they reach the threshold the row
 * flips to `push_disabled` and the publisher stops pushing (the peer stays whole
 * on pull). A recovered peer re-enables push with a PATCH (resets the counter).
 */
import { sha256Hex } from "@openconditions/model";
import type postgres from "postgres";
import { FEDERATION_JSON } from "./actor.js";
import { DEFAULT_MIN_EVIDENCE_TIER } from "./contract/selection.js";
import { reserveDelivery } from "./delivery.js";
import { signMessage } from "./http-signature.js";
import type { InstanceKey } from "./keys.js";
import { type OutboxPage, readOutbox, type WithheldEntry } from "./outbox.js";
import { isPeerBlocked } from "./peer-blocklist.js";
import type { PeerRecord } from "./peers.js";
import { publicationPermit } from "./publish/permit.js";
import { sortedKeys } from "./sorted-keys.js";
import { type FederationSubscription, getSubscription } from "./subscriptions.js";

/** Consecutive push failures that flip a subscription to `push_disabled`. */
export const PUSH_FAILURE_THRESHOLD = 5;

/** How long a push waits when its inbox asks to retry later without saying how long. */
const DEFAULT_RETRY_AFTER_SEC = 60;

export interface DeliverWebhookOptions {
  /** The instance signing key (the pushed page is RFC-9421 signed with it). */
  signingKey: InstanceKey;
  findPeer?: (peerId: string) => PeerRecord | undefined;
  /** Egress fetch — defaults to the caller's guarded fetch; injectable for tests. */
  fetchImpl: typeof fetch;
  /** The `partOf` collection URL stamped on the pushed page. */
  partOf: string;
  /** Filter evaluation instant (ISO 8601); defaults to the real clock. */
  now?: string;
  /** Consecutive-failure ceiling; defaults to {@link PUSH_FAILURE_THRESHOLD}. */
  failureThreshold?: number;
  /** Outbox page size per delivery. */
  limit?: number;
  /**
   * The oldest entry the subscriber may be pushed (ISO 8601): its trust
   * tier's window, the ceiling every other channel of the journal applies.
   */
  minCreatedAt?: string;
}

export interface WebhookCycleOptions extends Omit<DeliverWebhookOptions, "minCreatedAt"> {
  /**
   * The window floor of a subscriber, or null for one no longer pinned here,
   * which is pushed nothing. Absent: every subscriber is pushed unfloored.
   */
  floorFor?: (peerId: string) => string | null;
  /**
   * When each subscription may be pushed again (epoch ms) after its inbox
   * asked to retry later; kept by the caller across cycles. Absent: none is
   * waited out.
   */
  backoff?: Map<string, number>;
  /**
   * The peers being pushed to now; kept by the caller across cycles, which
   * may then overlap: a later one leaves these to the earlier. Absent: the
   * caller runs one cycle at a time.
   */
  busy?: Set<string>;
}

/** Peers pushed to at once. One that does not answer holds its own place and delays no other. */
const PEERS_AT_ONCE = 16;

// Keep the caller's subscription-id to deadline map intact. A lease renewal
// changes the revision, but only a different inbox invalidates its wait.
const retryInboxes = new WeakMap<Map<string, number>, Map<string, string | null>>();

/** Classes and priority travel explicitly. Identify the rest of the
 * subscription without disclosing its filter or tying it to a lease id. */
function webhookScope({ peerId, inboxUrl, filter }: FederationSubscription): string {
  const codes = (values?: string[]) => values && [...new Set(values)].sort();
  return sha256Hex(
    JSON.stringify(
      sortedKeys({
        peerId,
        inboxUrl,
        filter: {
          ...filter,
          classes: undefined,
          kinds: codes(filter.kinds),
          domains: codes(filter.domains),
          privacyClasses: codes(filter.privacyClasses),
          minEvidenceTier: filter.minEvidenceTier ?? DEFAULT_MIN_EVIDENCE_TIER,
        },
      }),
    ),
  );
}

export type DeliverWebhookOutcome =
  | { status: "obsolete" }
  | {
      status: "delivered";
      delivered: number;
      advancedTo: string;
      httpStatus: number;
      withheld: WithheldEntry[];
    }
  | { status: "empty"; delivered: 0; advancedTo: string; withheld: WithheldEntry[] }
  | { status: "reset" }
  | { status: "deferred"; retryAfterSec: number; httpStatus: number }
  | { status: "failed"; pushFailures: number; httpStatus?: number }
  | { status: "disabled"; pushFailures: number; httpStatus?: number };

/**
 * Delivers one outbox page to a webhook subscription's inbox. Under
 * `priorityOnly` the outbox scan itself is restricted to priority entries
 * (via {@link readOutbox}'s SQL `priorityOnly`), so the page frontier — and
 * thus the advanced cursor — is over the PRIORITY subsequence only and can never
 * skip a non-priority matching entry (that entry is not in this channel;
 * completeness for it is the peer's pull). Then:
 *  - on 2xx: advances the cursor to the priority-channel frontier, resets the
 *    failure counter;
 *  - on 429, or 503 with a Retry-After (the inbox paces this instance, or has
 *    not yet verified it): `deferred`, nothing counted, the cursor untouched;
 *  - on failure: increments the counter (disabling push at the threshold) and
 *    LEAVES the cursor untouched, so the same priority events re-push and the
 *    peer's pull catch-up is gap-free;
 *  - when the (priority-restricted) scan is empty: advances the cursor over any
 *    scanned priority rows that the subscriber filter then dropped, without a
 *    POST — no priority row that matches is ever skipped;
 *  - when the cursor is ahead of the journal (the database went back without
 *    a new epoch): `reset`, the cursor goes back to the start without a POST,
 *    and the next cycle pushes from there.
 */
export async function deliverWebhook(
  sql: postgres.Sql,
  subscription: FederationSubscription,
  opts: DeliverWebhookOptions,
): Promise<DeliverWebhookOutcome> {
  if (subscription.deliveryMode !== "webhook" || subscription.status !== "active") {
    return { status: "obsolete" };
  }
  const now = opts.now ?? new Date().toISOString();
  const threshold = opts.failureThreshold ?? PUSH_FAILURE_THRESHOLD;

  const { findPeer } = opts;
  const { valid, ...offer } = await publicationPermit(
    sql,
    findPeer === undefined ? undefined : () => findPeer(subscription.peerId),
  );
  const page = await readOutbox(sql, {
    ...offer,
    after: subscription.cursor,
    filter: subscription.filter,
    ...(subscription.priorityOnly ? { priorityOnly: true } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.minCreatedAt !== undefined ? { minCreatedAt: opts.minCreatedAt } : {}),
    partOf: opts.partOf,
    now,
  });

  if (page.cursorAhead === true) {
    const reset = await sql`
      UPDATE conditions.federation_subscription
      SET cursor = '0.0', revision = revision + 1, updated_at = ${new Date(now)}
      WHERE id = ${subscription.id} AND revision = ${subscription.revision}`;
    return reset.count === 0 ? { status: "obsolete" } : { status: "reset" };
  }

  // The scan is already priority-restricted at SQL when priorityOnly, so
  // orderedItems are exactly the push-channel items the subscriber filter kept.
  const items = page.orderedItems;

  if (items.length === 0 && !page.gap) {
    // Nothing to push. The frontier is over the (priority-restricted) scan, so
    // advancing here only skips priority rows the subscriber filter dropped —
    // never a non-priority matching event (those are not scanned at all).
    if (page.highWaterMark !== subscription.cursor) {
      if (!(await valid())) return { status: "obsolete" };
      const updated = await sql`
        UPDATE conditions.federation_subscription
        SET cursor = ${page.highWaterMark}, push_failures = 0, revision = revision + 1, updated_at = ${new Date(now)}
        WHERE id = ${subscription.id} AND revision = ${subscription.revision}`;
      if (updated.count === 0) return { status: "obsolete" };
    }
    return {
      status: "empty",
      delivered: 0,
      advancedTo: page.highWaterMark,
      withheld: page.withheld,
    };
  }

  const payload: OutboxPage = {
    type: "OrderedCollectionPage",
    partOf: opts.partOf,
    highWaterMark: page.highWaterMark,
    epoch: page.epoch,
    ...(page.gap
      ? {
          gap: {
            ...page.gap,
            scope: webhookScope(subscription),
            ...(subscription.filter.classes
              ? { classes: [...new Set(subscription.filter.classes)] }
              : {}),
          },
        }
      : {}),
    // A self-describing hint that this push carries the priority subsequence, so
    // a defensive peer knows to run an independent pull for completeness. The
    // pull response never sets it.
    ...(subscription.priorityOnly ? { priorityRestricted: true } : {}),
    orderedItems: items,
  };
  const body = Buffer.from(JSON.stringify(payload));

  let httpStatus: number | undefined;
  let retryAfter: string | null = null;
  const inboxUrl = subscription.inboxUrl;
  if (inboxUrl !== null) {
    try {
      const signed = await signMessage({
        method: "POST",
        url: inboxUrl,
        headers: { "content-type": FEDERATION_JSON },
        body,
        keyId: opts.signingKey.keyId,
        privateKey: opts.signingKey.privateKey,
      });
      if (!(await reserveDelivery(sql, body.byteLength))) {
        return { status: "deferred", retryAfterSec: 300, httpStatus: 429 };
      }
      const current = await getSubscription(
        sql,
        subscription.id,
        opts.now ?? new Date().toISOString(),
      );
      if (
        current?.revision !== subscription.revision ||
        current.status !== "active" ||
        current.inboxUrl !== inboxUrl ||
        (await isPeerBlocked(sql, subscription.peerId)) ||
        !(await valid())
      )
        return { status: "obsolete" };
      const res = await opts.fetchImpl(inboxUrl, {
        method: "POST",
        headers: signed.headers,
        body,
      });
      httpStatus = res.status;
      retryAfter = res.headers.get("retry-after");
    } catch {
      httpStatus = undefined;
    }
  }

  // An inbox over its rate, or not yet sure of this instance, asks to come
  // back later: that is pacing, not a failure, and the cursor stays.
  if (httpStatus === 429 || (httpStatus === 503 && retryAfter !== null)) {
    const sec = Number(retryAfter);
    return {
      status: "deferred",
      retryAfterSec: Number.isFinite(sec) && sec > 0 ? sec : DEFAULT_RETRY_AFTER_SEC,
      httpStatus,
    };
  }

  if (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300) {
    const updated = await sql`
      UPDATE conditions.federation_subscription
      SET cursor = ${page.highWaterMark}, push_failures = 0, status = 'active', revision = revision + 1,
          updated_at = ${new Date(now)}
      WHERE id = ${subscription.id} AND revision = ${subscription.revision}`;
    if (updated.count === 0) return { status: "obsolete" };
    return {
      status: "delivered",
      delivered: items.length,
      advancedTo: page.highWaterMark,
      httpStatus,
      withheld: page.withheld,
    };
  }

  const pushFailures = subscription.pushFailures + 1;
  const disabled = pushFailures >= threshold;
  const updated = await sql`
    UPDATE conditions.federation_subscription
    SET revision = revision + 1, push_failures = ${pushFailures}, status = ${disabled ? "push_disabled" : subscription.status},
        updated_at = ${new Date(now)}
    WHERE id = ${subscription.id} AND revision = ${subscription.revision}`;
  if (updated.count === 0) return { status: "obsolete" };
  return {
    status: disabled ? "disabled" : "failed",
    pushFailures,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

/** A subscription a cycle turned `push_disabled` after repeated failures. */
export interface DisabledPush {
  subscriptionId: string;
  peerId: string;
  /** The status of the last failed push; absent when the inbox gave no answer. */
  httpStatus?: number;
}

export interface WebhookCycleResult {
  attempted: number;
  delivered: number;
  failed: number;
  /** The subscriptions this cycle disabled, so the caller can say so. */
  disabled: DisabledPush[];
  /** Subscriptions whose inbox asked to retry later. */
  deferred: number;
  /** Entries stepped over because they are too large for any page. */
  withheld: WithheldEntry[];
}

/**
 * Runs one delivery pass over every active webhook subscription (the cron
 * body): several peers at once, and each peer's subscriptions in turn.
 * A `push_disabled` row is skipped — that peer is on pull now — and so is one
 * whose lease ran out (it no longer acts; the expiry deletes it), and the
 * row of a peer blocked or no longer pinned here: transport to a peer this
 * instance stopped trusting stops with it, its cursor kept. Each subscriber is
 * pushed only its tier's window ({@link WebhookCycleOptions.floorFor}), and a
 * subscription whose inbox asked to retry later waits as long as it asked
 * ({@link WebhookCycleOptions.backoff}). Each subscription is loaded fresh so
 * its current cursor/failure counter is honoured.
 */
export async function runWebhookDeliveryCycle(
  sql: postgres.Sql,
  opts: WebhookCycleOptions,
): Promise<WebhookCycleResult> {
  const { floorFor, backoff, busy = new Set(), ...deliver } = opts;
  const now = opts.now ?? new Date().toISOString();
  const nowMs = Date.parse(now);
  const at = new Date(nowMs);
  const rows = await sql<{ id: string; peer_id: string }[]>`
    SELECT id, peer_id FROM conditions.federation_subscription
    WHERE delivery_mode = 'webhook' AND status = 'active' AND expires_at > ${at}
    ORDER BY created_at ASC`;

  let inboxes: Map<string, string | null> | undefined;
  if (backoff) {
    inboxes = retryInboxes.get(backoff) ?? new Map();
    retryInboxes.set(backoff, inboxes);
    if (backoff.size > 0) {
      const active = new Set(rows.map(({ id }) => id));
      for (const [id, until] of backoff) {
        if (until <= nowMs || !active.has(id)) backoff.delete(id);
      }
    }
    for (const id of inboxes.keys()) {
      if (!backoff.has(id)) inboxes.delete(id);
    }
  }

  const result: WebhookCycleResult = {
    attempted: 0,
    delivered: 0,
    failed: 0,
    disabled: [],
    deferred: 0,
    withheld: [],
  };
  const push = async (id: string): Promise<void> => {
    const subscription = await getSubscription(sql, id, now);
    if (subscription?.deliveryMode !== "webhook" || subscription.status !== "active") return;
    if (backoff?.has(id)) {
      const target = inboxes?.get(id);
      if (target === undefined || target === subscription.inboxUrl) return;
      backoff.delete(id);
      inboxes?.delete(id);
    }
    const floor = floorFor?.(subscription.peerId);
    if (floor === null || (await isPeerBlocked(sql, subscription.peerId))) return;
    result.attempted += 1;
    const outcome = await deliverWebhook(sql, subscription, {
      ...deliver,
      ...(floor === undefined ? {} : { minCreatedAt: floor }),
    });
    if (outcome.status === "deferred") {
      backoff?.set(id, nowMs + outcome.retryAfterSec * 1000);
      inboxes?.set(id, subscription.inboxUrl);
      result.deferred += 1;
      return;
    }
    backoff?.delete(id);
    inboxes?.delete(id);
    if (outcome.status === "delivered" || outcome.status === "empty") {
      result.withheld.push(...outcome.withheld);
    }
    if (outcome.status === "delivered") result.delivered += 1;
    else if (outcome.status === "failed") result.failed += 1;
    else if (outcome.status === "disabled") {
      result.disabled.push({
        subscriptionId: id,
        peerId: subscription.peerId,
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
      });
    }
  };
  const peers = [...new Set(rows.map((row) => row.peer_id))];
  const inTurn = async (): Promise<void> => {
    for (let peerId = peers.shift(); peerId !== undefined; peerId = peers.shift()) {
      if (busy.has(peerId)) continue;
      busy.add(peerId);
      try {
        for (const row of rows) if (row.peer_id === peerId) await push(row.id);
      } finally {
        busy.delete(peerId);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(0, PEERS_AT_ONCE - busy.size) }, inTurn));
  return result;
}
