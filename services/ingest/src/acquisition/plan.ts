import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import { formatOf } from "../domains.js";
import type { IngestRole, SourceScope } from "../ingest-role.js";
import { type PermittedFeed, permitAcquisition } from "./permit.js";
import {
  type ReviewChange,
  type ReviewDescription,
  reviewChanges,
  reviewOf,
  shownDescription,
} from "./review.js";
import type { Selection } from "./selection.js";

/** What the database holds of one source's approval; see the `source_approval` table. */
export interface Approval {
  epoch: number;
  /** The accepted fingerprint; null once the approval ended. */
  review: string | null;
  /** The description last accepted, as shown. */
  reviewed: ReviewDescription;
  delegated: boolean;
}

/** What the operator's configuration offers for a source the catalogue holds. */
export interface OfferedReview {
  fingerprint: string;
  review?: string;
}

/**
 * The approval that follows `prior` under what is configured now: the one rule
 * the start applies and a preview foretells. An approval that stood and is not
 * offered again unchanged (the feed was removed, disabled, deselected, revoked
 * or changed) ends and advances the epoch, once. The offered review then has
 * to name the current content under the current epoch.
 */
export function nextApproval(
  prior: Pick<Approval, "epoch" | "review"> | undefined,
  offered: OfferedReview | undefined,
): { epoch: number; review: string | null } {
  let epoch = prior?.epoch ?? 0;
  const accepted = () =>
    offered !== undefined && offered.review === reviewOf(epoch, offered.fingerprint);
  const held = prior?.review ?? null;
  if (held !== null && !(held === offered?.fingerprint && accepted())) epoch += 1;
  return { epoch, review: accepted() ? (offered as OfferedReview).fingerprint : null };
}

/**
 * The review that will approve a source at the next start: the one configured
 * now where it stands, else under the epoch that start advances to.
 */
export function requiredReview(
  prior: Pick<Approval, "epoch" | "review"> | undefined,
  fingerprint: string,
): string {
  const epoch = prior?.epoch ?? 0;
  const standing = reviewOf(epoch, fingerprint);
  return nextApproval(prior, { fingerprint, review: standing }).review === null
    ? reviewOf(epoch + 1, fingerprint)
    : standing;
}

/**
 * How a feed stands with this instance:
 * - `approved`: its publisher may be contacted;
 * - `review_required`: selected, and its review is missing, outdated or spent;
 * - `not_selected`: the catalogue holds it and the operator did not ask for it;
 * - `disabled`: the catalogue keeps it switched off;
 * - `unavailable`: a catalogue's registry entry itself, or a child it does not offer;
 * - `unknown`: selected, and in no layer of the catalogue.
 */
export type FeedState =
  "approved" | "review_required" | "not_selected" | "disabled" | "unavailable" | "unknown";

interface FeedDecision {
  id: string;
  state: FeedState;
  /** Whether the operator's selection names it. */
  requested: boolean;
  /** Whether the worker list names it. */
  delegated: boolean;
  /** The entry that approves it at the next start; absent where nothing can. */
  required?: string;
  description?: ReviewDescription;
  /** What changed since the last accepted review; absent where none was. */
  changes?: ReviewChange[];
}

/** What one process may ask of publishers, and who answers for the rest. */
export interface AcquisitionPlan {
  role: IngestRole;
  /** The whole catalogue, for metadata, expiry, recovery and retention: never a permission. */
  catalog: Catalog;
  /** The bulk feeds this process polls. */
  bulk: PermittedFeed[];
  /** The on-demand feeds the primary's API may read through. */
  onDemand: PermittedFeed[];
  /** The approved bulk feeds another process polls. */
  delegated: PermittedFeed[];
  /** The approved feeds whose publisher's own free-flow speeds the primary refreshes nightly, whoever polls them. */
  baseline: PermittedFeed[];
  /** The sources whose sensors the optional speed limit lookup may name; empty while it is off. */
  maxspeedSources: string[];
  /** The sources whose unfinished work this process settles. */
  scope: SourceScope;
  decisions: ReadonlyMap<string, FeedDecision>;
  /** Every stored approval as it stands under this configuration. */
  approvals: ReadonlyMap<string, Approval>;
  /** Equal for two processes with the same authority, whatever else differs. */
  authority: string;
}

/** The approvals under `selection`, from the stored ones; a source never approved gets no entry. */
export function nextApprovals(
  selection: Selection,
  stored: ReadonlyMap<string, Approval>,
): Map<string, Approval> {
  const next = new Map<string, Approval>();
  const ids = new Set([...stored.keys(), ...selection.requested.keys()]);
  for (const id of ids) {
    const prior = stored.get(id);
    const candidate = selection.reviewable.get(id);
    const requested = selection.requested.get(id);
    const { epoch, review } = nextApproval(
      prior,
      candidate && requested
        ? {
            fingerprint: candidate.fingerprint,
            ...(requested.review !== undefined ? { review: requested.review } : {}),
          }
        : undefined,
    );
    if (review !== null && candidate) {
      next.set(id, {
        epoch,
        review,
        reviewed: shownDescription(candidate.description),
        delegated: selection.workerFeeds.has(id),
      });
    } else if (prior) next.set(id, { ...prior, epoch, review: null, delegated: false });
  }
  return next;
}

function decisionsOf(
  selection: Selection,
  approvals: ReadonlyMap<string, Approval>,
): Map<string, FeedDecision> {
  const { catalog, requested, workerFeeds, reviewable } = selection;
  const decisions = new Map<string, FeedDecision>();
  for (const [id, { description, fingerprint }] of reviewable) {
    const approval = approvals.get(id);
    const approved = approval !== undefined && approval.review !== null;
    const shown = shownDescription(description);
    decisions.set(id, {
      id,
      state: approved ? "approved" : requested.has(id) ? "review_required" : "not_selected",
      requested: requested.has(id),
      delegated: workerFeeds.has(id),
      required: `${id}@${requiredReview(approval, fingerprint)}`,
      description: shown,
      ...(approval && !approved ? { changes: reviewChanges(approval.reviewed, shown) } : {}),
    });
  }
  const other = (id: string, state: FeedState) => {
    if (decisions.has(id)) return;
    decisions.set(id, {
      id,
      state,
      requested: requested.has(id),
      delegated: workerFeeds.has(id),
    });
  };
  for (const feed of catalog.disabled) other(feed.id, "disabled");
  for (const feed of [...catalog.sources, ...catalog.discovered]) other(feed.id, "unavailable");
  for (const id of requested.keys()) other(id, "unknown");
  return decisions;
}

/**
 * The plan of one process from its configuration and the approvals as they
 * stand. Pure: nothing is contacted, stored or logged.
 */
export function planAcquisition(
  selection: Selection,
  approvals: ReadonlyMap<string, Approval>,
): AcquisitionPlan {
  const { role, catalog, workerFeeds } = selection;
  const decisions = decisionsOf(selection, approvals);
  const permitted = [...selection.reviewable.values()].flatMap(({ feed }) =>
    decisions.get(feed.id)?.state === "approved" ? [permitAcquisition(feed)] : [],
  );
  const bulk = permitted.filter((feed) => feed.accessMode !== "on_demand");
  const delegated = bulk.filter((feed) => workerFeeds.has(feed.id));
  const primary = role === "primary";
  const ids = (feeds: readonly CatalogFeed[]) => feeds.map((feed) => feed.id).sort();
  const delegatedIds = ids(delegated);
  return {
    role,
    catalog,
    bulk: primary ? bulk.filter((feed) => !workerFeeds.has(feed.id)) : delegated,
    onDemand: primary ? permitted.filter((feed) => feed.accessMode === "on_demand") : [],
    delegated,
    baseline: primary ? bulk.filter((feed) => (formatOf(feed).alsoRequests ?? []).length > 0) : [],
    maxspeedSources: primary && selection.networkJobs.osmMaxspeed ? ids(bulk) : [],
    // A delegated feed's leftovers are the worker's. Everything else, a feed
    // no process polls any longer included, is the primary's to settle.
    scope: primary ? { except: delegatedIds } : { only: delegatedIds },
    decisions,
    approvals,
    authority: JSON.stringify({
      role,
      permitted: ids(permitted),
      delegated: delegatedIds,
      workerFeeds: [...workerFeeds].sort(),
      requested: [...selection.requested.keys()].sort(),
      approvals: [...approvals]
        .filter(([id]) => primary || workerFeeds.has(id))
        .map(([id, { epoch, review }]) => [id, epoch, review])
        .sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1)),
      networkJobs: primary ? selection.networkJobs : null,
    }),
  };
}
