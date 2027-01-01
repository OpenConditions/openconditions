import type { FeedBlock, IngestRole } from "@openconditions/core/server";
import {
  type Catalog,
  type CatalogFeed,
  type PolicyHold,
  type PolicyReason,
  type PolicyTransition,
  policyRights,
  type StandingPolicy,
  sameHold,
  transitionPolicy,
  withholdsFromPublic,
} from "@openconditions/ingest-framework";
import { feedAccounts } from "../credentials/requirements.js";
import type { CredentialGap } from "../credentials/source.js";
import { slotOf } from "../domains.js";
import { catalogueSources } from "../sources.js";
import { executionDigest, scheduleKey } from "./execution.js";
import { type PermittedFeed, permitAcquisition } from "./permit.js";
import {
  type ReviewChange,
  type ReviewDescription,
  reviewChanges,
  reviewOf,
  shownDescription,
} from "./review.js";
import type { Selection } from "./selection.js";
import {
  type Approval,
  generationAfter,
  NEVER_APPROVED,
  policiesOf,
  type StoredState,
} from "./stored.js";

/** Ends the review of a held feed: its evidence covers the material already retained. */
const RETAINED = "+retained";

/** What a decision offers for a source the catalogue holds. */
export interface OfferedReview {
  fingerprint: string;
  review?: string;
  /** It says that its evidence covers retained material. */
  retained?: boolean;
}

/** What the source's policy asks of its review; see `transitionPolicy`. */
export interface ReviewDemand {
  /** Outstanding reviews are spent, whether or not the feed was being collected. */
  advances: boolean;
  /** The definition asks for a use that is withheld from retained material. */
  held: boolean;
}

const NO_DEMAND: ReviewDemand = { advances: false, held: false };

/**
 * The approval that follows `prior` under what is configured now: the one rule
 * a commit applies and a preview foretells. An approval that stood and is not
 * offered again unchanged (the feed was removed, disabled, deselected, revoked
 * or changed), or whose source lost a use, ends and advances the epoch, once.
 * The offered review then has
 * to name the current content under the current epoch. While a use is held only
 * a review that covers the retained material approves the feed, and it restores
 * the use in the same step.
 */
export function nextApproval(
  prior: Pick<Approval, "epoch" | "review"> | undefined,
  offered: OfferedReview | undefined,
  demand: ReviewDemand = NO_DEMAND,
): { epoch: number; review: string | null; restores?: true } {
  let epoch = prior?.epoch ?? 0;
  const accepted = () =>
    offered !== undefined &&
    offered.review === reviewOf(epoch, offered.fingerprint) &&
    (!demand.held || offered.retained === true);
  const held = prior?.review ?? null;
  if (demand.advances || (held !== null && !(held === offered?.fingerprint && accepted()))) {
    epoch += 1;
  }
  if (!accepted()) return { epoch, review: null };
  const { fingerprint } = offered as OfferedReview;
  return { epoch, review: fingerprint, ...(demand.held ? { restores: true } : {}) };
}

/**
 * The review that approves a source with the next decision: the one that stands
 * now where it does, else under the epoch that decision advances to. It ends in
 * `+retained` while a use is held.
 */
export function requiredReview(
  prior: Pick<Approval, "epoch" | "review"> | undefined,
  fingerprint: string,
  demand: ReviewDemand = NO_DEMAND,
): string {
  const standing = reviewOf(prior?.epoch ?? 0, fingerprint);
  const { epoch } = nextApproval(
    prior,
    { fingerprint, review: standing, retained: demand.held },
    demand,
  );
  return `${reviewOf(epoch, fingerprint)}${demand.held ? RETAINED : ""}`;
}

/** The policies `next` leaves in force, those of sources the catalogue no longer names included. */
export const standingPolicies = (
  stored: StoredState,
  next: NextState,
): Map<string, StandingPolicy> =>
  new Map([...stored.policies, ...next.policies].map(([id, { policy }]) => [id, policy] as const));

/** The state one decision leaves behind. */
export interface NextState {
  approvals: Map<string, Approval>;
  /** The policy of every source the catalogue describes; a source it no longer names keeps its own. */
  policies: Map<string, PolicyTransition>;
  /** The transition without the one restoration, for review and the restriction-only commit. */
  restoring?: { id: string; restricted: PolicyTransition; review: string };
}

/**
 * How a feed stands with this instance:
 * - `approved`: its publisher may be contacted;
 * - `paused`: approved, and its operator paused it;
 * - `withdrawn`: approved, and the publisher took the importer back that reads it;
 * - `recovering`: approved, and the instance was restored and is still held;
 * - `unused`: approved, and what is selected of it serves nothing it is collected for;
 * - `received`: approved, and read from a peer instead;
 * - `review_required`: selected, and its review is missing, outdated or spent;
 * - `not_selected`: the catalogue holds it and the operator did not ask for it;
 * - `disabled`: the catalogue keeps it switched off;
 * - `unavailable`: a catalogue's registry entry itself, or a child it does not offer;
 * - `unknown`: selected, and in no layer of the catalogue.
 */
export type FeedState =
  | "approved"
  | FeedBlock
  | "review_required"
  | "not_selected"
  | "disabled"
  | "unavailable"
  | "unknown";

export interface FeedDecision {
  id: string;
  state: FeedState;
  /** Whether the operator's selection names it. */
  requested: boolean;
  /** Whether the heavy process polls it. */
  delegated: boolean;
  /** The review that approves it; absent where none can, or while a use is held. */
  required?: string;
  /** Uses withheld from what is retained, though the definition grants them now. */
  held?: HeldUse;
  description?: ReviewDescription;
  /** What changed since the last accepted review; absent where none was. */
  changes?: ReviewChange[];
}

/**
 * Uses the policy withholds and the definition would grant. Only a change
 * that says so of this one feed (`retained`) restores them.
 */
export interface HeldUse extends PolicyHold {
  reason: PolicyReason;
  /** When the current restriction took effect, where it is already stored. */
  since?: string;
}

/** What one process may ask of publishers, and who answers for the rest. */
export interface AcquisitionPlan {
  role: IngestRole;
  /** The whole catalogue, for metadata, expiry, recovery and retention: never a permission. */
  catalog: Catalog;
  /** The bulk feeds this process polls. */
  bulk: PermittedFeed[];
  /** The approved feeds of this process that stand still. */
  blocked: ReadonlyMap<string, FeedBlock>;
  /** The on-demand feeds the primary's API may read through. */
  onDemand: PermittedFeed[];
  /** The approved bulk feeds another process polls. */
  delegated: PermittedFeed[];
  /** The approved feeds whose publisher's own free-flow speeds the primary refreshes nightly, whoever polls them. */
  baseline: PermittedFeed[];
  /** The sources whose sensors the optional speed limit lookup may name; empty while it is off. */
  maxspeedSources: string[];
  decisions: ReadonlyMap<string, FeedDecision>;
  /** Every stored approval as it stands under this configuration. */
  approvals: ReadonlyMap<string, Approval>;
  /** What each source's data may be used for, retired ones included. */
  policies: ReadonlyMap<string, StandingPolicy>;
  /** Why feeds, by id, have no credentials to go by here: nothing is asked for them. */
  unprovided: ReadonlyMap<string, CredentialGap>;
}

/**
 * The approvals and policies under `selection`, from the stored ones: one
 * decision, since a source that loses a use loses its approval with it, and a
 * use is restored only by the review that approves its source again. A source
 * never approved and never denied gets no approval entry.
 */
export function nextState(selection: Selection, stored: StoredState): NextState {
  const approvals = new Map<string, Approval>();
  const policies = new Map<string, PolicyTransition>();
  const next: NextState = { approvals, policies };
  const steps = policySteps(selection.catalog, stored);
  const ids = new Set([...stored.approvals.keys(), ...steps.keys(), ...selection.requested.keys()]);
  for (const id of ids) {
    const prior = stored.approvals.get(id);
    const candidate = selection.reviewable.get(id);
    const requested = selection.requested.get(id);
    const step = steps.get(id);
    const { epoch, review, restores } = nextApproval(
      prior,
      candidate && requested ? { fingerprint: candidate.fingerprint, ...requested } : undefined,
      step && demandOf(step),
    );
    if (step && restores && review !== null) {
      if (next.restoring) throw new Error("only one feed may be restored");
      next.restoring = { id, restricted: step, review: `${reviewOf(epoch, review)}${RETAINED}` };
      policies.set(id, step.restored());
    } else if (step) policies.set(id, step);
    const before = prior ?? NEVER_APPROVED;
    if (review !== null && candidate) {
      const work = {
        delegated: selection.workerFeeds.has(id),
        execution: executionDigest(candidate.feed),
        blocked: selection.blocked.get(id) ?? null,
        accounts: feedAccounts(candidate.feed),
      };
      approvals.set(id, {
        epoch,
        review,
        reviewed: shownDescription(candidate.description),
        ...work,
        generation: generationAfter(before, work),
        schedule: scheduleKey(candidate.feed),
      });
    } else if (prior || epoch > 0) {
      approvals.set(id, { ...before, epoch, review: null, delegated: false, blocked: null });
    }
  }
  return next;
}

/** The approvals of `next` that `stored` does not hold as they are. */
export const movedApprovals = (stored: StoredState, next: NextState): [string, Approval][] =>
  [...next.approvals].filter(([id, approval]) => {
    const prior = stored.approvals.get(id);
    return (
      prior?.epoch !== approval.epoch ||
      prior.review !== approval.review ||
      prior.delegated !== approval.delegated ||
      prior.generation !== approval.generation ||
      prior.schedule !== approval.schedule ||
      prior.blocked !== approval.blocked
    );
  });

/** The sources whose policy or hold `next` moves, new ones left out. */
export const movedPolicies = (stored: StoredState, next: NextState): [string, PolicyTransition][] =>
  [...next.policies].filter(
    ([id, { changed, policy }]) =>
      stored.policies.has(id) &&
      (changed || !sameHold(policy.hold, stored.policies.get(id)?.policy.hold)),
  );

/** What a source's definition makes of its policy, and what it would be with the held uses restored. */
export type PolicyStep = PolicyTransition & { restored: () => PolicyTransition };

/** The policy step of every source the catalogue names, over the stored state. */
export function policySteps(catalog: Catalog, stored: StoredState): Map<string, PolicyStep> {
  return new Map(
    catalogueSources(catalog).map(({ id, declarations }) => {
      const event = {
        standing: stored.policies.get(id)?.policy,
        declared: declarations ?? [],
        history: stored.approvals.has(id) || stored.material.has(id),
      };
      const restored = () => transitionPolicy({ ...event, restore: true });
      return [id, { ...transitionPolicy(event), restored }];
    }),
  );
}

/**
 * An emergency denial uses no catalogue. Compare it with the installed definitions
 * before offering any review, without changing the grants in force.
 */
export function currentPolicies(
  catalog: Catalog,
  stored: StoredState,
): Map<string, StandingPolicy> {
  const policies = policiesOf(stored);
  for (const [id, { policy }] of policySteps(catalog, stored)) {
    const standing = policies.get(id);
    if (standing && policy.hold) policies.set(id, { ...standing, hold: policy.hold });
  }
  return policies;
}

/** What a policy change asks of the review of its source. */
export const demandOf = ({ advances, policy }: PolicyTransition): ReviewDemand => ({
  advances,
  held: policy.hold !== null,
});

/** A feed's approval as an operator is shown it: what is asked, what changed, and how to grant it. */
function reviewStanding(
  { description, fingerprint }: { description: ReviewDescription; fingerprint: string },
  approval: Pick<Approval, "epoch" | "review" | "reviewed"> | undefined,
  policy: StandingPolicy | undefined,
  demand: ReviewDemand = { advances: false, held: policy?.hold != null },
): Pick<FeedDecision, "required" | "held" | "changes"> & { description: ReviewDescription } {
  const shown = shownDescription(description);
  const approved = approval?.review === fingerprint && !demand.advances && !demand.held;
  const accepted = approval && Object.keys(approval.reviewed).length > 0;
  return {
    ...(policy?.hold
      ? { held: { ...policy.hold, reason: policy.reason } }
      : { required: requiredReview(approval, fingerprint, demand) }),
    description: shown,
    ...(accepted && !approved ? { changes: reviewChanges(approval.reviewed, shown) } : {}),
  };
}

function decisionsOf(
  selection: Selection,
  approvals: ReadonlyMap<string, Approval>,
  policies: ReadonlyMap<string, StandingPolicy>,
): Map<string, FeedDecision> {
  const { catalog, requested, workerFeeds, reviewable, blocked } = selection;
  const decisions = new Map<string, FeedDecision>();
  for (const [id, candidate] of reviewable) {
    const approval = approvals.get(id);
    const approved = approval !== undefined && approval.review !== null;
    decisions.set(id, {
      id,
      state: approved
        ? (blocked.get(id) ?? "approved")
        : requested.has(id)
          ? "review_required"
          : "not_selected",
      requested: requested.has(id),
      delegated: workerFeeds.has(id),
      ...reviewStanding(candidate, approval, policies.get(id)),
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

/** A feed with the rights its data has here, so what a poll records states those. */
function underPolicy(feed: CatalogFeed, policy: StandingPolicy | undefined): CatalogFeed {
  if (policy === undefined) return feed;
  return {
    ...feed,
    rights: policyRights(policy),
    permissions: policy.permissions,
    restricted: withholdsFromPublic(policy),
  };
}

/**
 * The plan of one process from its configuration and the approvals and
 * policies as they stand. Pure: nothing is contacted, stored or logged.
 */
export function planAcquisition(
  selection: Selection,
  approvals: ReadonlyMap<string, Approval>,
  policies: ReadonlyMap<string, StandingPolicy>,
): AcquisitionPlan {
  const { role, catalog, workerFeeds } = selection;
  const decisions = decisionsOf(selection, approvals, policies);
  const permitted = [...selection.reviewable.values()].flatMap(({ feed }) =>
    decisions.get(feed.id)?.state === "approved"
      ? [permitAcquisition(underPolicy(feed, policies.get(feed.id)))]
      : [],
  );
  const bulk = permitted.filter((feed) => feed.accessMode !== "on_demand");
  const delegated = bulk.filter((feed) => workerFeeds.has(feed.id));
  const primary = role === "primary";
  const ids = (feeds: readonly CatalogFeed[]) => feeds.map((feed) => feed.id).sort();
  return {
    role,
    catalog,
    blocked: selection.blocked,
    bulk: primary ? bulk.filter((feed) => !workerFeeds.has(feed.id)) : delegated,
    onDemand: primary ? permitted.filter((feed) => feed.accessMode === "on_demand") : [],
    delegated,
    baseline: primary ? bulk.filter((feed) => (slotOf(feed).alsoRequests ?? []).length > 0) : [],
    maxspeedSources: primary && selection.osmMaxspeed ? ids(bulk) : [],
    decisions,
    approvals,
    policies,
    unprovided: selection.unprovided,
  };
}
