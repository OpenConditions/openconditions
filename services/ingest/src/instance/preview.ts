import { createHash } from "node:crypto";
import { withheldExits } from "@openconditions/core";
import { type FeedBlock, INGEST_ROLES, type IngestRole } from "@openconditions/core/server";
import { type ImporterArtifact, releaseContents, slotKey } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { jcs } from "@openconditions/model";
import { executionDigest, scheduleKey, scheduleOf } from "../acquisition/execution.js";
import {
  type AcquisitionPlan,
  demandOf,
  type FeedDecision,
  type FeedState,
  type HeldUse,
  movedApprovals,
  movedPolicies,
  type NextState,
  nextState,
  planAcquisition,
  policySteps,
  requiredReview,
  standingPolicies,
} from "../acquisition/plan.js";
import { type ReviewChange, type ReviewDescription, reviewChanges } from "../acquisition/review.js";
import { type RequestedFeed, reviewableFeeds, type Selection } from "../acquisition/selection.js";
import { type Approval, policiesOf, type StoredState } from "../acquisition/stored.js";
import type { CapacityPreview } from "../capacity/estimate.js";
import type { CredentialGap } from "../credentials/source.js";
import { domainOf, factsOf } from "../domains.js";
import { artifactFor } from "../importers/artifacts.js";
import { AUXILIARY, slotMismatch } from "../importers/registry.js";
import { wrongSlot } from "../pipeline/checkpoint.js";
import type { Part } from "../pipeline/roles.js";
import { partsOf } from "../releases/dependencies.js";
import type { ReleaseVoucher } from "../releases/release.js";
import { decisionExpiry, type TrustDecision } from "../releases/trust.js";
import {
  type Basis,
  type InstanceContext,
  type KeptState,
  type ReleaseView,
  selectUnder,
} from "./basis.js";
import { type Change, type Configuration, changed, settingIssue } from "./configuration.js";
import { type FeedStanding, outputsGranted, servesNothing } from "./consumers.js";
import { credentialHosts, type SentCredentials } from "./credential-hosts.js";
import { configurationDifferences, type Difference } from "./difference.js";
import { type RetainedImpact, retainedImpact } from "./material.js";

/** What a change does to one feed. */
type FeedAction =
  /** Its publisher may be contacted from now on, under the review shown. */
  | "approve"
  /** Its approval or selection ends. What is kept of it stays. */
  | "end"
  /** It is selected and waits for a review. */
  | "wait"
  | "pause"
  | "resume"
  /** Another process polls it. */
  | "assign"
  /** Its interval changes; a poll under way finishes at the one it began with. */
  | "reschedule"
  /** It is read another way from now on: a poll under way ends without effect. */
  | "replace"
  /** It is read as before, and another part of it is kept. */
  | "select";

/** What a change does to what is kept of a feed. */
export interface OutputsPreview {
  kept: string[];
  /** There from its next poll on; nothing of it can be filled in for the time before. */
  adds: string[];
  /** Taken out of the API, the history, later exports and what peers hold, once it is applied. */
  removes: string[];
  /** What of its work here ends with that. */
  ends: string[];
  /** What the grants peers hold now come to: a wider one hands more on without being asked again. */
  peers: { audience: string; gains: string[]; loses: string[] }[];
  /** What is stored of what it removes, as far as it was counted. */
  stored?: { readings: number; situations: number };
}

/** What a process that takes a feed over asks for again, unless it still has it from before. */
interface InputWait {
  endpoint: string;
  requestFrom: string;
}

/** Observed at preview time only. Neither request timing nor a new answer is guaranteed. */
export interface PartCoverage {
  part: Part;
  /** The endpoint that is asked last for it, which the part waits for. */
  endpoint: string;
  until?: string;
  expired?: boolean;
  requestFrom?: string;
  gapSec?: number;
}

export interface FeedPreview {
  id: string;
  actions: FeedAction[];
  state: FeedState;
  role: IngestRole;
  /** The review the change approves, or the one the feed waits for. */
  review?: string;
  /** What that review covers. */
  description?: ReviewDescription;
  /** What changed since the last approval. */
  changes?: ReviewChange[];
  /** What is held back of the material kept, which only `retained` restores. */
  held?: HeldUse;
  /** Counts for the single approval of retained material, bound to this preview. */
  retained?: RetainedImpact;
  /** Whose credentials go along with its requests, and to which hosts. */
  sends?: SentCredentials[];
  /** What the feed has no credentials to go by for, by name; it waits for them without a request. */
  credentials?: CredentialGap;
  /** Configured poll interval and excess over the health window, in seconds. */
  interval?: { was?: number; now: number; gapSec?: number };
  /** Until when each part stored of it stands, and when it can be renewed; absent while nothing is. */
  coverage?: PartCoverage[];
  /** The inputs another process has to wait for when the feed moves to it; absent while none. */
  waits?: InputWait[];
  /** What is kept of it, where the change selects that. */
  outputs?: OutputsPreview;
  /** Why it is not asked although it is approved: what is selected of it serves nothing. */
  unused?: string;
  /** The state its reader keeps, where the change touches who reads it. */
  state_version?: { kept: number; reads: number[]; writes: number };
}

/** Why a change cannot be applied, and what would let it. */
export interface Blocker {
  code:
    | "no_release"
    | "withdrawn"
    | "not_offered"
    | "older_release"
    | "trust_expired"
    | "no_importer"
    | "slot_mismatch"
    | "state_unreadable"
    | "no_way_back"
    | "unknown_feed"
    | "catalogue"
    | "setting"
    | "requalify"
    | "code_approval"
    /** A definition of the instance's own sends an account where nothing else does. */
    | "credential_host"
    | "over_capacity"
    /** It may take more than there is, or nobody can tell, and its operator did not accept that. */
    | "uncertain_cost"
    | "preflight"
    /** The rest of a change that took something away is still being tried, or never was. */
    | "undecided";
  feed?: string;
  message: string;
  remedy: string;
}

interface ReleaseSummary {
  digest: string;
  sequence: number;
  origin: ReleaseVoucher["origin"];
  publisher?: string;
}

export interface ReleasePreview {
  from?: ReleaseSummary;
  to: ReleaseSummary;
  kind: "data" | "code" | "both" | "same";
  /** The readers it brings that neither the image nor the installed release has: each needs approval. */
  code: { family: string; digest: string; platform?: string }[];
  /** The families whose reader changes. */
  families: string[];
  retired: { id: string; reason: string; replacement?: string }[];
  /** Whether the publisher, as far as known here, still offers it, and until when that is current. */
  trust?: { offered: boolean; currentUntil?: string };
}

/** One thing a change takes away from a feed. */
interface Restriction {
  id: string;
  why: "terms" | "deselected" | FeedBlock;
  what: string;
}

/** A change as an operator decides on it. Nothing in it is secret, and making it contacts nobody. */
export interface Preview {
  /** The revision the change is made against. */
  revision: number;
  /** Identifies everything decided on here; an apply names it. */
  digest: string;
  change: Change;
  /**
   * Whether an apply would leave everything as it is: nothing is stored otherwise, and no
   * approval, right of a source or reader moves.
   */
  unchanged: boolean;
  /** Everything the configuration holds otherwise afterwards, and nothing else of it does. */
  differences: Difference[];
  release?: ReleasePreview;
  /** What follows for the feeds: those the change does something to, and those that wait. */
  feeds: FeedPreview[];
  /** What is taken away first, and stays so even where the rest fails. */
  restricts: Restriction[];
  blockers: Blocker[];
  /** The families each role runs anew. */
  preflight: Record<IngestRole, string[]>;
  /** Whether images leave the release alone from now on; absent where that stays as it is. */
  pin?: boolean;
  /**
   * What the selection takes to run, as far as that is known here. It moves with
   * every poll. Only warnings requiring consent enter the digest. An apply
   * measures again and refuses any risk the operator has not accepted.
   */
  capacity?: CapacityPreview;
}

/** A preview with what committing it takes. */
export interface Prepared {
  preview: Preview;
  configuration: Configuration;
  target: ReleaseView;
  /** What the catalogue and the approvals come to under the target. */
  selection: Selection;
  next: NextState;
  plan: AcquisitionPlan;
  /** What is in force now; undefined where nothing can be read of it. */
  before: AcquisitionPlan | undefined;
  /** The feeds whose review the change accepts. */
  accepted: ReadonlySet<string>;
  /** The feeds asked under the target that the change concerns. */
  concerned: readonly CatalogFeed[];
}

const summaryOf = ({ release }: ReleaseView): ReleaseSummary => ({
  digest: release.digest,
  sequence: release.manifest.sequence,
  ...release.voucher,
});

/** Whoever reads a slot in a release, on this kind of host or on another. */
const readersOf = (view: ReleaseView, slot: string): readonly ImporterArtifact[] =>
  view.release.manifest.artifacts.filter(({ slots }) => slots.some((s) => s.slot === slot));

const stateOf = (view: ReleaseView | undefined, slot: string) =>
  view && readersOf(view, slot)[0]?.slots.find((s) => s.slot === slot)?.state;

/**
 * Foretells what a change comes to over its basis: the one computation a
 * preview shows and a commit makes. Pure but for the clock of the trust
 * metadata; it contacts nobody and writes nothing.
 */
export function prepare(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "image" | "secretsKey">,
  basis: Basis,
  change: Change,
  target: ReleaseView,
  options: {
    now?: Date;
    offers?: TrustDecision["releases"];
    /** The feeds accepted before, where a part of the change is in force by now. */
    accepted?: ReadonlySet<string>;
  } = {},
): Prepared {
  const configuration = changed(basis.configuration, change);
  const { stored, installed } = basis;
  const accepted = options.accepted ?? acceptedFeeds(ctx, basis, change, target);
  const offers = offersOf(ctx, basis, change, target, accepted);
  const unused = unusedFeeds(ctx, basis, configuration, target);
  const selection = selectUnder(ctx, "primary", target, configuration, basis, {
    accepted: offers,
    ...(unused ? { unused: ({ id }) => unused.has(id) } : {}),
  });
  const next = nextState(selection, stored);
  const plan = planAcquisition(selection, next.approvals, standingPolicies(stored, next));
  const before = decisionsBefore(ctx, basis);

  const sent = credentialHosts(ctx, basis, target.catalog, configuration.local, before);
  const feeds = [...new Set([...configuration.feeds.keys(), ...stored.approvals.keys()])]
    .sort()
    .flatMap(
      (id) => feedPreview(basis, id, { before, plan, next, target, selection, unused, sent }) ?? [],
    );
  const release =
    installed?.release.digest === target.release.digest
      ? undefined
      : releasePreview(ctx, basis, target, options);
  const concerned = [...plan.bulk, ...plan.onDemand, ...plan.delegated].filter(({ id }) =>
    concerns(basis, change, target)(id),
  );
  const blockers = [
    ...releaseBlockers(ctx, basis, change, target, release, options.now ?? new Date()),
    ...feedBlockers(basis, change, target, configuration, plan, concerned),
  ];
  const differences = configurationDifferences(basis.configuration, configuration);
  const draft: Omit<Preview, "digest"> = {
    revision: basis.revision.revision,
    change,
    unchanged:
      release === undefined &&
      differences.length +
        movedApprovals(stored, next).length +
        movedPolicies(stored, next).length ===
        0,
    differences,
    ...(release ? { release } : {}),
    feeds,
    restricts: restrictionsOf(basis, target, next, configuration).filter(
      ({ why }) => why !== "terms" || isTrusted({ blockers }),
    ),
    blockers,
    preflight: familiesToTry(installed, target, plan, before),
    ...(configuration.pinned === basis.configuration.pinned ? {} : { pin: configuration.pinned }),
  };
  return {
    preview: { ...draft, digest: digestOf(ctx.instanceId, draft, stored) },
    configuration,
    target,
    selection,
    next,
    plan,
    before,
    accepted,
    concerned,
  };
}

/**
 * The feeds that serve nothing they are collected for, with why; undefined where
 * the basis holds nothing to tell it by, and what was decided before stands.
 */
function unusedFeeds(
  ctx: Pick<InstanceContext, "env">,
  { standings, stored, configuration: before }: Basis,
  { feeds }: Configuration,
  { catalog }: ReleaseView,
): ReadonlyMap<string, string> | undefined {
  if (standings === undefined) return undefined;
  return new Map(
    catalog.feeds.flatMap((feed): [string, string][] => {
      const settings = feeds.get(feed.id);
      if (settings === undefined) return [];
      const standing = standings.get(feed.id);
      const why = servesNothing(feed, settings, standing, ctx.env);
      if (why !== undefined) return [[feed.id, why]];
      // Not asked, it loses the sites that told: what they said stands until another selection.
      const was = before.feeds.get(feed.id);
      const forgotten =
        stored.approvals.get(feed.id)?.blocked === "unused" &&
        standing?.places === undefined &&
        was !== undefined &&
        servesNothing(feed, was, undefined, ctx.env) === undefined &&
        servesNothing(feed, settings, { places: "points", grants: [] }, ctx.env) !== undefined;
      return forgotten ? [[feed.id, "it measured at points when it was last read"]] : [];
    }),
  );
}

/** What is decided on, without what is merely said along with it and may differ between two looks. */
function digestOf(
  instanceId: string,
  preview: Omit<Preview, "digest">,
  stored: StoredState,
): string {
  const feeds = preview.feeds.map(({ credentials: _, ...feed }) => feed);
  const { trust: _, ...release } = preview.release ?? {};
  const epochs = [...stored.approvals].map(([id, { epoch, generation }]) => [
    id,
    epoch,
    generation,
  ]);
  const decided = { instanceId, ...preview, feeds, release, epochs };
  return createHash("sha256")
    .update(jcs(JSON.parse(JSON.stringify(decided))))
    .digest("hex");
}

/** The feeds whose review a change accepts: those it names, unless it says otherwise. */
function acceptedFeeds(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "secretsKey">,
  basis: Basis,
  change: Change,
  target: ReleaseView,
): Set<string> {
  const required = requiredReviews(ctx, basis, change, target);
  return new Set(
    Object.entries(change.feeds ?? {}).flatMap(([id, feed]) => {
      if (feed === null || feed.approve === false) return [];
      // A review written down for another state, or another instance, accepts nothing here.
      const meant = feed.review?.replace(/\+retained$/, "");
      const asked = required.get(id)?.replace(/\+retained$/, "");
      return asked !== undefined && (meant === undefined || meant === asked) ? [id] : [];
    }),
  );
}

/** The review each feed of a change needs now, by what the target says of it. */
function requiredReviews(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "secretsKey">,
  { stored, credentials }: Basis,
  change: Change,
  target: ReleaseView,
): Map<string, string> {
  const named = new Set(Object.keys(change.feeds ?? {}));
  if (named.size === 0) return new Map();
  const reviewable = reviewableFeeds(target.catalog, {
    instanceId: ctx.instanceId,
    env: ctx.env,
    held: credentials,
    configuration: { feeds: new Map() },
  });
  const steps = policySteps(target.catalog, stored);
  return new Map(
    [...named].flatMap((id): [string, string][] => {
      const candidate = reviewable.get(id);
      const step = steps.get(id);
      return candidate === undefined
        ? []
        : [
            [
              id,
              requiredReview(
                stored.approvals.get(id),
                candidate.fingerprint,
                step && demandOf(step),
              ),
            ],
          ];
    }),
  );
}

function offersOf(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "secretsKey">,
  basis: Basis,
  change: Change,
  target: ReleaseView,
  accepted: ReadonlySet<string>,
): Map<string, RequestedFeed> {
  const required = requiredReviews(ctx, basis, change, target);
  return new Map(
    [...accepted].flatMap((id): [string, RequestedFeed][] => {
      const review = required.get(id)?.replace(/\+retained$/, "");
      const retained = change.feeds?.[id]?.retained === true;
      return review === undefined ? [] : [[id, { id, review, ...(retained ? { retained } : {}) }]];
    }),
  );
}

/** How every feed stands under what is installed now. */
function decisionsBefore(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "secretsKey">,
  basis: Basis,
): AcquisitionPlan | undefined {
  const { installed, configuration, stored } = basis;
  if (installed === undefined) return undefined;
  const selection = selectUnder(ctx, "primary", installed, configuration, basis);
  return planAcquisition(selection, stored.approvals, policiesOf(stored));
}

const isApproved = (decision: FeedDecision | undefined, approval: Approval | undefined) =>
  approval?.review != null && decision !== undefined;

interface Comparison {
  before: AcquisitionPlan | undefined;
  plan: AcquisitionPlan;
  next: NextState;
  target: ReleaseView;
  selection: Selection;
  unused: ReadonlyMap<string, string> | undefined;
  sent: (feed: CatalogFeed) => Pick<FeedPreview, "sends">;
}

const feedOf = (plan: AcquisitionPlan | undefined, id: string): CatalogFeed | undefined =>
  plan?.catalog.feeds.find((feed) => feed.id === id);

function feedPreview(
  { stored, kept, installed, standings, inventory, configuration }: Basis,
  id: string,
  { before, plan, next, target, selection, unused, sent }: Comparison,
): FeedPreview | undefined {
  const was = stored.approvals.get(id);
  const now = next.approvals.get(id) ?? was;
  const decision = plan.decisions.get(id);
  const approved = isApproved(decision, now);
  const feed = feedOf(plan, id);
  const prior = feedOf(before, id);
  const actions: FeedAction[] = [];
  if (approved && was?.review == null) actions.push("approve");
  else if (approved && was !== undefined && was.epoch !== now?.epoch) actions.push("approve");
  // A replacement file can drop a selected feed whose approval has already
  // ended. Keep the restriction visible even though there is no review to end.
  const dropped = decision?.held && !decision.requested && configuration.feeds.has(id);
  if (!approved && (was?.review != null || dropped)) actions.push("end");
  if (!approved && decision?.requested) actions.push("wait");
  if (approved && was?.review != null) {
    if (now?.blocked && !was.blocked) actions.push("pause");
    if (!now?.blocked && was.blocked) actions.push("resume");
    if (now?.delegated !== was.delegated) actions.push("assign");
    if (now?.execution !== was.execution) {
      actions.push(feed && prior && sameReading(feed, prior) ? "select" : "replace");
    } else if (now?.schedule !== was.schedule) actions.push("reschedule");
  }
  if (actions.length === 0) return undefined;

  const unprovided = feed && approved ? plan.unprovided.get(id) : undefined;
  const shown = actions.some((action) => ["approve", "wait"].includes(action));
  const slot = feed && slotKey(feed.domain, feed.format);
  const state = slot === undefined ? undefined : stateOf(target, slot);
  const held = kept.find(({ sourceId }) => sourceId === id);
  const reads = held && state && (actions.includes("replace") || installed === undefined);
  const restoring = next.restoring?.id === id ? next.restoring : undefined;
  const standing = stored.policies.get(id);
  const hold = restoring?.restricted.policy.hold ?? decision?.held;
  const review = restoring?.review ?? decision?.required;
  const after = next.policies.get(id);
  return {
    id,
    actions,
    state: decision?.state ?? "unknown",
    role: selection.workerFeeds.has(id) ? "heavy" : "primary",
    ...(shown && review ? { review } : {}),
    ...(shown && decision?.description ? { description: decision.description } : {}),
    ...(shown && was !== undefined && Object.keys(was.reviewed).length > 0
      ? { changes: reviewChanges(was.reviewed, decision?.description ?? {}) }
      : {}),
    ...(hold && standing
      ? {
          held: { ...hold, reason: standing.policy.reason, since: standing.since.toISOString() },
        }
      : {}),
    ...(restoring && standing && after && inventory?.id === id
      ? { retained: retainedImpact(inventory, standing.withheld, withheldExits(after.policy)) }
      : {}),
    ...(feed && shown ? sent(feed) : {}),
    ...(unprovided ? { credentials: unprovided } : {}),
    ...(feed && approved ? intervalOf(feed, prior, was !== undefined) : {}),
    ...(feed ? outputsOf(feed, was?.review == null ? undefined : prior, standings?.get(id)) : {}),
    ...(now?.blocked === "unused" ? { unused: unused?.get(id) ?? "it serves nothing" } : {}),
    ...(reads
      ? { state_version: { kept: held.version, reads: [...state.reads], writes: state.version } }
      : {}),
  };
}

/** Whether two states of a feed differ in what is kept of it alone. */
function sameReading(a: CatalogFeed, b: CatalogFeed): boolean {
  const whole = ({ outputs: _, keepsRawFiles: __, ...feed }: CatalogFeed): CatalogFeed => feed;
  return executionDigest(whole(a)) === executionDigest(whole(b));
}

/** What is selected of a feed, where that changes or is less than everything from the start. */
function outputsOf(
  feed: CatalogFeed,
  prior: CatalogFeed | undefined,
  standing: FeedStanding | undefined,
): Pick<FeedPreview, "outputs"> {
  const offered = Object.keys(factsOf(feed).outputs);
  const kept = [...(feed.outputs ?? offered)];
  if (prior === undefined) {
    const removes: string[] = [];
    return kept.length === offered.length
      ? {}
      : { outputs: { kept, adds: [], removes, ends: [], peers: [] } };
  }
  const had = prior.outputs ?? offered;
  const adds = kept.filter((name) => !had.includes(name));
  const removes = had.filter((name) => !kept.includes(name));
  if (adds.length + removes.length === 0) return {};
  const ends = [
    ...(removes.includes("speeds") ? ["it supplies no more speeds to routing"] : []),
    ...(removes.includes("history")
      ? ["its derived free-flow speeds and affected weekly profiles are removed"]
      : []),
    ...(removes.length > 0
      ? [
          "The number of raw samples, summaries and derived products removed is unknown. Polls and current reads of this feed wait for removal to finish.",
        ]
      : []),
  ];
  const peers = (standing?.grants ?? []).flatMap((grant) => {
    const gains = outputsGranted(feed, adds, grant);
    const loses = outputsGranted(feed, removes, grant);
    return gains.length + loses.length > 0 ? [{ audience: grant.audience, gains, loses }] : [];
  });
  return { outputs: { kept, adds, removes, ends, peers } };
}

/** Report changes to individual roles even when the fastest interval stays the same. */
function intervalOf(
  feed: CatalogFeed,
  prior: CatalogFeed | undefined,
  known: boolean,
): Pick<FeedPreview, "interval"> {
  const now = scheduleOf(feed);
  const was = known && prior ? scheduleOf(prior) : undefined;
  const same = known && prior && scheduleKey(prior) === scheduleKey(feed);
  const gapSec = now.cadenceSec - now.freshnessWindowSec;
  if (same || (was === undefined && gapSec <= 0)) return {};
  return {
    interval: {
      ...(was ? { was: was.cadenceSec } : {}),
      now: now.cadenceSec,
      ...(gapSec > 0 ? { gapSec } : {}),
    },
  };
}

function releasePreview(
  ctx: Pick<InstanceContext, "image">,
  basis: Basis,
  target: ReleaseView,
  { offers }: { offers?: TrustDecision["releases"] },
): ReleasePreview {
  const { installed, trust } = basis;
  const { manifest, voucher, digest } = target.release;
  const from = installed?.release.manifest;
  const known = new Set(
    [...(ctx.image?.manifest.artifacts ?? []), ...(from?.artifacts ?? [])].map((a) => a.digest),
  );
  const code = manifest.artifacts
    .filter((artifact) => voucher.origin === "publisher" && !known.has(artifact.digest))
    .map((a) => ({
      family: a.family,
      digest: a.digest,
      ...(a.target === "native" ? { platform: a.platform } : {}),
    }));
  const filesOf = (files: readonly { path: string; digest: string }[] = []) =>
    jcs(files.map(({ path, digest }) => [path, digest]));
  const families = changedFamilies(installed, target);
  const data = filesOf(from?.files) !== filesOf(manifest.files);
  return {
    ...(installed ? { from: summaryOf(installed) } : {}),
    to: summaryOf(target),
    kind: families.length > 0 ? (data ? "both" : "code") : data ? "data" : "same",
    code,
    families,
    retired: manifest.retirements
      .filter(({ kind }) => kind === "feed")
      .map(({ kind: _, ...retirement }) => retirement),
    ...(voucher.origin === "publisher"
      ? {
          trust: {
            offered: offers?.get(manifest.sequence)?.digest === digest,
            ...(trust.length > 0 ? { currentUntil: decisionExpiry(trust).toISOString() } : {}),
          },
        }
      : {}),
  };
}

/** The families whose reader is another one in the target. */
function changedFamilies(installed: ReleaseView | undefined, target: ReleaseView): string[] {
  const digests = (view: ReleaseView | undefined) =>
    new Set(view?.release.manifest.artifacts.map((a) => `${a.family} ${a.digest}`));
  const known = digests(installed);
  return [
    ...new Set(
      target.release.manifest.artifacts
        .filter((a) => !known.has(`${a.family} ${a.digest}`))
        .map(({ family }) => family),
    ),
  ].sort();
}

/** The feeds whose readers have to work on each host. */
export const roleFeeds = (plan: AcquisitionPlan, role: IngestRole) =>
  role === "heavy" ? plan.delegated : [...plan.bulk, ...plan.onDemand, ...plan.baseline];

/** Include catalogue resolvers and independently scheduled readers in the primary's trials. */
function familiesToTry(
  installed: ReleaseView | undefined,
  target: ReleaseView,
  plan: AcquisitionPlan,
  before: AcquisitionPlan | undefined,
): Preview["preflight"] {
  const changed = new Set(changedFamilies(installed, target));
  const familiesOf = (
    view: ReleaseView | undefined,
    from: AcquisitionPlan | undefined,
    role: IngestRole,
  ) => {
    const families = new Set(
      view && from
        ? roleFeeds(from, role).flatMap((feed) => partsOf(view.catalog, feed).families)
        : [],
    );
    if (role === "primary") {
      for (const artifact of view?.release.manifest.artifacts ?? []) {
        if (artifact.auxiliary?.length) families.add(artifact.family);
      }
    }
    return families;
  };
  return Object.fromEntries(
    INGEST_ROLES.map((role) => {
      const ran = familiesOf(installed, before, role);
      const runs = [...familiesOf(target, plan, role)];
      return [role, runs.filter((family) => changed.has(family) || !ran.has(family)).sort()];
    }),
  ) as Preview["preflight"];
}

/**
 * Whether a feed's work stands still before the rest of a change is tried. What
 * only follows from another release, such as that its reader was withdrawn, is
 * no reason to stop the one at work before that release is installed.
 */
export const blocksAtOnce = (
  { installed }: Basis,
  { release }: ReleaseView,
  block: FeedBlock,
): boolean => block === "paused" || installed?.release.digest === release.digest;

/** What a change takes away: approvals and uses, the operator's own and the publisher's terms'. */
function restrictionsOf(
  basis: Basis,
  target: ReleaseView,
  next: NextState,
  configuration: Configuration,
): Preview["restricts"] {
  const { stored, configuration: before } = basis;
  const found: Preview["restricts"] = [];
  for (const [id, { tightened }] of next.policies) {
    if (tightened && stored.policies.has(id)) {
      found.push({ id, why: "terms", what: "its terms allow less" });
    }
  }
  for (const [id, { review, blocked }] of stored.approvals) {
    if (review === null) continue;
    if (before.feeds.has(id) && !configuration.feeds.has(id)) {
      found.push({ id, why: "deselected", what: "it is deselected" });
      continue;
    }
    const why = next.approvals.get(id)?.blocked;
    if (!blocked && why && blocksAtOnce(basis, target, why)) {
      found.push({
        id,
        why,
        what: why === "unused" ? "it serves nothing it is collected for" : `it is ${why}`,
      });
    }
  }
  return found.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Whether what a target's catalogue says may take anything away: only a release that is trusted. */
export const isTrusted = ({ blockers }: Pick<Preview, "blockers">): boolean =>
  !blockers.some(({ code }) => ["withdrawn", "not_offered", "trust_expired"].includes(code));

function releaseBlockers(
  ctx: Pick<InstanceContext, "image">,
  { installed, trust, withdrawals, held, configuration, recoverySequence }: Basis,
  change: Change,
  target: ReleaseView,
  preview: ReleasePreview | undefined,
  now: Date,
): Blocker[] {
  if (preview === undefined) return [];
  const { manifest, digest, voucher } = target.release;
  const name = `release ${manifest.sequence}`;
  const blockers: Blocker[] = [];
  const taken = [digest, ...releaseContents(manifest).map((part) => part.digest)].find((d) =>
    withdrawals.has(d),
  );
  if (taken !== undefined) {
    blockers.push({
      code: "withdrawn",
      message: `${name} holds ${taken.slice(0, 12)}, which its publisher withdrew: ${withdrawals.get(taken)}`,
      remedy: "install a release without it",
    });
  }
  // A removed auxiliary reader contributes no new family to the trial list.
  // Keep the operations this host still uses, including those with no selected feed.
  const prior = installed?.release.manifest ?? ctx.image?.manifest;
  const missing = [...AUXILIARY.values()].find(
    (key) =>
      (!prior || Object.hasOwn(prior.auxiliary, key)) &&
      !manifest.artifacts.some((reader) => reader.auxiliary?.includes(key)),
  );
  if (missing)
    blockers.push({
      code: "no_importer",
      message: `${name} has no importer for ${missing}`,
      remedy: "install a release that still supplies this operation",
    });
  const previous =
    installed?.release.manifest.sequence ??
    held.find((entry) => entry.digest === configuration.release)?.sequence ??
    recoverySequence;
  const older =
    previous === undefined
      ? configuration.release !== null || configuration.pinned
      : manifest.sequence < previous;
  if (older && change.release?.downgrade !== true) {
    blockers.push({
      code: "older_release",
      message:
        previous === undefined
          ? "the previous release number is unknown"
          : `${name} is older than release ${previous}`,
      remedy: "ask for a downgrade where going back is what you want",
    });
  }
  // What the image carries came with the image; anything else has to be on offer still.
  if (voucher.origin === "publisher" && digest !== ctx.image?.digest) {
    if (trust.length && decisionExpiry(trust) <= now) {
      blockers.push({
        code: "trust_expired",
        message: `what is known here of ${voucher.publisher} was current until ${decisionExpiry(trust).toISOString()}`,
        remedy: "check for, or import, a current bundle",
      });
    } else if (preview.trust?.offered !== true) {
      blockers.push({
        code: "not_offered",
        message: `the current trust root does not verify an offer of ${name} by ${voucher.publisher}`,
        remedy: "check for, or import, the current release",
      });
    }
  }
  return blockers;
}

/**
 * Which feeds a change concerns: all of them where it installs a release, else
 * those it names. What another feed is missing already is nothing it brings about.
 */
function concerns(
  { installed }: Basis,
  change: Change,
  target: ReleaseView,
): (id: string) => boolean {
  if (installed?.release.digest !== target.release.digest) return () => true;
  const named = new Set([...Object.keys(change.feeds ?? {}), ...Object.keys(change.local ?? {})]);
  return (id) => named.has(id);
}

function feedBlockers(
  basis: Basis,
  change: Change,
  target: ReleaseView,
  configuration: Configuration,
  plan: AcquisitionPlan,
  concerned: readonly CatalogFeed[],
): Blocker[] {
  const { installed, kept } = basis;
  const blockers: Blocker[] = [];
  const definitions = new Map(target.catalog.feeds.map((feed) => [feed.id, feed]));
  for (const [id, asked] of Object.entries(change.feeds ?? {})) {
    if (asked === null || definitions.has(id)) continue;
    blockers.push({
      code: "unknown_feed",
      feed: id,
      message: `${id} is no feed the catalogue offers (${plan.decisions.get(id)?.state ?? "unknown"})`,
      remedy: "check its spelling, or select an approved child of a registry by its own id",
    });
  }
  const newlyInstalled = installed?.release.digest !== target.release.digest;
  for (const [id, settings] of configuration.feeds) {
    const definition = definitions.get(id);
    if (definition === undefined || !concerns(basis, change, target)(id)) continue;
    const issue =
      settings.role === "heavy" && definition.accessMode === "on_demand"
        ? "it is read on demand, which only the primary does"
        : settingIssue(definition, settings);
    if (issue !== undefined) {
      blockers.push({
        code: "setting",
        feed: id,
        message: `${id}: ${issue}`,
        remedy: "set it within those bounds",
      });
    }
  }

  const previous = new Map(
    installed?.catalog.feeds.map((feed) => [feed.id, slotKey(feed.domain, feed.format)]),
  );
  const back = new Map<string, Blocker>();
  for (const feed of concerned) {
    const slot = slotKey(feed.domain, feed.format);
    const problem = slotProblem(target, slot);
    if (problem !== undefined) blockers.push({ ...problem, feed: feed.id });
    const refused = domainOf(feed).refuseFeed?.(feed);
    const base = definitions.get(feed.id);
    if (refused !== undefined && base && domainOf(feed).refuseFeed?.(base) === undefined) {
      blockers.push({
        code: "requalify",
        feed: feed.id,
        message: `${feed.id}: ${refused}`,
        remedy: "keep the settings it was qualified with, or qualify it with these",
      });
    }
    const state = stateOf(target, slot);
    const oldSlot = previous.get(feed.id);
    const current = oldSlot && stateOf(installed, oldSlot);
    if (!state || !current) continue;
    if (oldSlot !== slot) {
      // A retained state has its own forward check below. Even the first write must permit rollback.
      if (!kept.some((s) => s.sourceId === feed.id && s.slot !== slot))
        blockers.push({
          code: "no_way_back",
          feed: feed.id,
          message: `${feed.id} would write a state for ${slot}, which the previous reader for ${oldSlot} cannot use`,
          remedy: `keep ${oldSlot} or give ${slot} a new feed id`,
        });
    } else if (newlyInstalled && !current.reads.includes(state.version)) {
      back.set(slot, {
        code: "no_way_back",
        feed: feed.id,
        message:
          `release ${target.release.manifest.sequence} writes version ${state.version} of ${slot}'s state, ` +
          `which the installed release ${installed?.release.manifest.sequence} cannot read: there is no way back`,
        remedy: `install a release that reads version ${state.version} and still writes ${current.version} first`,
      });
    }
  }
  return [...blockers, ...unreadableStates(kept, { target, concerned }), ...back.values()];
}

/**
 * The states among `kept` that whoever reads their feed under a target could not
 * go on from, for the feeds a change concerns. A preview asks this, and a commit
 * again of what is kept by then.
 */
export function unreadableStates(
  kept: readonly KeptState[],
  { target, concerned }: Pick<Prepared, "target" | "concerned">,
): Blocker[] {
  return concerned.flatMap((feed): Blocker[] => {
    const slot = slotKey(feed.domain, feed.format);
    const state = stateOf(target, slot);
    const held = kept.find(({ sourceId }) => sourceId === feed.id);
    if (!held || !state) return [];
    if (held.slot !== slot)
      return [
        {
          code: "state_unreadable",
          feed: feed.id,
          message: wrongSlot(feed.id, held.slot, slot),
          remedy: `keep ${held.slot} or give ${slot} a new feed id`,
        },
      ];
    if (state.reads.includes(held.version)) return [];
    return [
      {
        code: "state_unreadable",
        feed: feed.id,
        message:
          `${feed.id} keeps a state of version ${held.version} (of ${held.asOf.toISOString()}), ` +
          `and release ${target.release.manifest.sequence} reads version ${state.reads.join(", ")}`,
        remedy: `install a release that reads version ${held.version}, or pause ${feed.id} first`,
      },
    ];
  });
}

/** Why a release's reader of a slot cannot serve this host. */
function slotProblem(view: ReleaseView, slot: string): Omit<Blocker, "feed"> | undefined {
  const sequence = view.release.manifest.sequence;
  const [reader] = readersOf(view, slot);
  if (reader === undefined) {
    return {
      code: "no_importer",
      message: `release ${sequence} has no importer for ${slot}`,
      remedy: "deselect or pause the feed, or install a release that reads it",
    };
  }
  try {
    artifactFor(view.release.manifest.artifacts, reader.family);
  } catch (err) {
    return {
      code: "no_importer",
      message: (err as Error).message,
      remedy: "deselect or pause the feed, or run the service on a platform the release supports",
    };
  }
  const mismatch = slotMismatch(view.release.manifest, slot);
  return mismatch === undefined
    ? undefined
    : {
        code: "slot_mismatch",
        message: mismatch,
        remedy: "install a release made for this service's version, or the matching service",
      };
}
