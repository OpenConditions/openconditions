import { type CatalogFeed, forgetAnswers } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { requestKeys } from "../acquisition/execution.js";
import { noteRequested, startAgain } from "../authority/endpoint-account.js";
import { publisherLimits } from "../authority/permit.js";
import { spentForMs } from "../authority/provider-account.js";
import { slotOf } from "../domains.js";
import type { RoleState, RunDeps } from "./run-types.js";

/** What the database knows of a feed's requests: the last of each role, what was accepted, its daily limits. */
export async function requestsKnown(tx: postgres.TransactionSql, feed: CatalogFeed, now: number) {
  const rows = await tx<
    {
      role: string;
      request: string;
      requested_at: Date | null;
      answer_attempt: string | null;
      failures: number;
    }[]
  >`
    SELECT role, request, requested_at, answer_attempt, failures
      FROM conditions.source_endpoint WHERE source_id = ${feed.id}`;
  const keys = requestKeys(feed);
  const requested: Record<string, number> = {};
  const accepted: Record<string, number> = {};
  const unanswered: Record<string, number> = {};
  let ahead = false;
  for (const { role, request, requested_at: at, answer_attempt: attempt, failures } of rows) {
    // A preview asks for a feed as it will be: what was asked otherwise says nothing of that.
    if (request !== keys[role] || at === null) continue;
    ahead ||= at.getTime() > now;
    requested[role] = Math.min(at.getTime(), now);
    if (attempt !== null) accepted[role] = Number(attempt);
    if (failures > 0) unanswered[role] = failures;
  }
  const spentMs = await spentForMs(tx, { sourceId: feed.id, publisher: publisherLimits(feed) });
  const spentUntil = spentMs > 0 ? { spentUntil: now + spentMs } : {};
  return { requested, accepted, unanswered, ahead, ...spentUntil };
}

/** The same read together under the admission lock, where a clock set back is made good. */
export async function lastRequests(tx: postgres.TransactionSql, feed: CatalogFeed, at: string) {
  const { ahead, ...known } = await requestsKnown(tx, feed, Date.parse(at));
  // As for local answers, count a start before a clock setback from now on.
  if (ahead) await startAgain(tx, feed.id, at);
  return known;
}

/**
 * Counts an endpoint's request with its first reservation ({@link noteRequested}). A role
 * we never reached counts nothing.
 */
export function scheduledRequests(
  deps: RunDeps,
  feed: CatalogFeed,
  roles: readonly string[],
): RunDeps {
  const work = deps.egress;
  if (!deps.scheduled || !work) return deps;
  let started = false;
  let first: string | undefined;
  const reservedFor = async (tx: postgres.TransactionSql) => {
    // Admission may have waited, or an earlier endpoint taken a long time.
    // Count from this request, not from the timer that started the poll.
    first ??= deps.now();
    await noteRequested(tx, feed.id, roles, first);
  };
  return {
    ...deps,
    egress: {
      ...work,
      async gate(request) {
        if (started) return work.gate(request);
        const settle = await work.gate(request, { reservedFor });
        started = true;
        return settle;
      },
    },
  };
}

/**
 * A worker can return with a parked or disk-backed answer while another
 * worker has since replaced that role. Only a committed replacement
 * invalidates a held base. A later reservation alone cannot do so.
 */
export function discardReplaced(
  feed: CatalogFeed,
  roles: RoleState,
  accepted: Record<string, number>,
  state: RunDeps["fetchState"],
): void {
  const discard = (role: string) => {
    discardRole(roles, role);
    forgetAnswers(feed.id, state, role);
  };
  // A database that was put back knows less than an answer of after its backup.
  const unknown = Object.keys(roles.acceptedRevision).filter((role) => !(role in accepted));
  for (const role of unknown) discard(role);
  for (const [role, attempt] of Object.entries(accepted)) {
    if (roles.acceptedRevision[role] === attempt) continue;
    discard(role);
    // Accumulated changes cannot stand on another worker's snapshot.
    for (const [name, spec] of Object.entries(slotOf(feed).roles)) {
      if (spec.accumulatesSince === role) discard(name);
    }
  }
  // A new local answer may still be awaiting decode at the next tick.
  // Do not discard it again for a replacement we have already seen.
  Object.assign(roles.acceptedRevision, accepted);
}

/** Discard an incompatible input and anything the reader derived from it. */
export function discardRole(roles: RoleState, role: string): void {
  delete roles.payloads[role];
  delete roles.urls[role];
  delete roles.answers[role];
  delete roles.items[role];
  delete roles.incomplete[role];
  delete roles.unaccepted[role];
  delete roles.failing[role];
  delete roles.lastFetchedAt[role];
  delete roles.acceptedRevision[role];
  delete roles.statusIndex;
  delete roles.statusIndexWhole;
}
