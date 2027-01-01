import { coreLog, type IngestRole } from "@openconditions/core/server";
import { slotKey } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type { InstanceRevision } from "@openconditions/storage";
import { executionDigest, scheduleKey } from "../acquisition/execution.js";
import { type AcquisitionPlan, currentPolicies, planAcquisition } from "../acquisition/plan.js";
import type { Approval } from "../acquisition/stored.js";
import type { FeedProblem, RoleReport } from "../authority/lease.js";
import type { Capacity } from "../capacity/limits.js";
import { slotOf } from "../domains.js";
import { artifactFor, releaseArtifacts } from "../importers/artifacts.js";
import { slotMismatch } from "../importers/registry.js";
import type { ImporterRunner } from "../importers/runner.js";
import { bindParts, dependenciesOf } from "../releases/dependencies.js";
import {
  type InstanceContext,
  readBasis,
  selectUnder,
  type VouchedRelease,
  viewOf,
} from "./basis.js";
import { tryRelease } from "./preflight.js";

/** What one process works by: the instance as it is committed, as far as this one can take it up. */
export interface RoleView {
  revision: InstanceRevision;
  release: VouchedRelease;
  plan: AcquisitionPlan;
  /** What the operator declared the instance may take up. */
  capacity: Capacity;
  /** Whether the installation was restored and is held: it serves nothing then. */
  held: boolean;
  /** The process's runner with the release's readers. */
  importers: ImporterRunner;
  report: RoleReport;
}

/** Readers that ran here before, by digest: each is tried until it does. */
const ran = new Set<string>();

const familyOf = (feed: CatalogFeed) => `${feed.domain}/${slotOf(feed).family}`;

/** What is wrong with a family's reader here; undefined when it runs. */
async function problemOf(
  ctx: InstanceContext,
  release: VouchedRelease,
  family: string,
): Promise<string | undefined> {
  let digest: string;
  try {
    digest = artifactFor(release.manifest.artifacts, family).digest;
  } catch (err) {
    return (err as Error).message;
  }
  if (ran.has(digest)) return undefined;
  // The image's own were started when it was built; a native one is still asked what contains it here.
  const own = ctx.image.manifest.artifacts.find((a) => a.digest === digest);
  const problem =
    own?.target === "node" ? undefined : await tryRelease(ctx.importers, release, [family]);
  // One that failed is tried again: what it lacked may have been put right.
  if (problem === undefined) ran.add(digest);
  return problem;
}

/**
 * Why this host can hold no reader; undefined where it can. Asked of one of the
 * image's own, which ran when that was built: what keeps it from running now is the
 * host, and no feed's reader would fare better.
 */
async function hostProblem(
  { image, importers }: InstanceContext,
  withdrawals: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  // One that was withdrawn says nothing of the host: it runs nowhere.
  const own = withdrawals.has(image.digest)
    ? undefined
    : image.manifest.artifacts.find((a) => a.target === "node" && !withdrawals.has(a.digest));
  if (own === undefined || ran.has(own.digest)) return undefined;
  const problem = await tryRelease(importers, image, [own.family]);
  if (problem === undefined) ran.add(own.digest);
  return problem && `no importer can run on this host: ${problem}`;
}

/**
 * Reads what is committed and takes up what of it this process can work by. A
 * feed is left out, and reported, when its reader does not run here, when that
 * was built against another description of its format than this version of the
 * service has, or when this version reads it otherwise than it was approved; the
 * rest goes on. Without a release that it can read, or on a host that holds no
 * reader, the process works for no feed.
 */
export async function readRoleView(ctx: InstanceContext, role: IngestRole): Promise<RoleView> {
  const basis = await readBasis(ctx);
  const { stored, configuration, installed, revision } = basis;
  const view =
    installed ??
    (await viewOf({ ...ctx.image, voucher: { origin: "image" } }, { local: new Map() }));
  const { release } = view;
  const halted =
    installed === undefined
      ? (basis.unreadable ?? "no importer release is installed yet")
      : await hostProblem(ctx, basis.withdrawals);
  const selection = selectUnder(ctx, role, view, configuration, basis);
  const none = (approval: Approval): Approval => ({ ...approval, review: null, delegated: false });
  const approvals = new Map(
    [...stored.approvals].map(([id, approval]) => [
      id,
      halted !== undefined || (role === "heavy" && !approval.delegated) ? none(approval) : approval,
    ]),
  );
  const plan = planAcquisition(
    { ...selection, workerFeeds: delegatedOf(stored.approvals) },
    approvals,
    currentPolicies(selection.catalog, stored),
  );

  const dependencies = dependenciesOf(view);
  const problems: Record<string, FeedProblem> = {};
  const families = new Map<string, string | undefined>();
  const runnable = async (feeds: AcquisitionPlan["bulk"]) => {
    const kept: AcquisitionPlan["bulk"] = [];
    for (const feed of feeds) {
      const approval = stored.approvals.get(feed.id);
      const family = familyOf(feed);
      if (!families.has(family)) families.set(family, await problemOf(ctx, release, family));
      const broken = families.get(family);
      const mismatch = slotMismatch(release.manifest, slotKey(feed.domain, feed.format));
      if (mismatch !== undefined) problems[feed.id] = { code: "slot", message: mismatch };
      else if (
        approval?.execution !== executionDigest(feed) ||
        approval.schedule !== scheduleKey(feed)
      ) {
        problems[feed.id] = {
          code: "version",
          message: "this version of the service reads it otherwise than it is committed",
        };
      } else if (broken !== undefined) problems[feed.id] = { code: "importer", message: broken };
      else kept.push(bindParts(feed, dependencies));
    }
    return kept;
  };
  const working: AcquisitionPlan = {
    ...plan,
    bulk: await runnable(plan.bulk),
    onDemand: await runnable(plan.onDemand),
  };
  const waiting = Object.fromEntries(
    [...working.bulk, ...working.onDemand].flatMap(({ id }) => {
      const gap = plan.unprovided.get(id);
      return gap === undefined ? [] : [[id, gap]];
    }),
  );
  return {
    revision,
    release,
    plan: working,
    capacity: configuration.capacity,
    held: basis.recovery?.resumedAt === null,
    importers: ctx.importers.with(releaseArtifacts(release)),
    report: {
      ...(Object.keys(problems).length > 0 ? { problems } : {}),
      ...(Object.keys(waiting).length > 0 ? { waiting } : {}),
      ...(halted === undefined ? {} : { halted }),
    },
  };
}

/** Logs what keeps a process from working for a feed, or for any. */
export function logReport({ problems = {}, halted }: RoleReport): void {
  if (halted !== undefined) coreLog.error(`[ingest] working for no feed: ${halted}`);
  for (const [id, { message }] of Object.entries(problems)) {
    coreLog.error(`[ingest] ${id}: not polled here: ${message}`);
  }
}

const delegatedOf = (approvals: ReadonlyMap<string, Approval>): Set<string> =>
  new Set([...approvals].flatMap(([id, { delegated }]) => (delegated ? [id] : [])));
