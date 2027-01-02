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
import { releaseArtifacts } from "../importers/artifacts.js";
import { slotMismatch } from "../importers/registry.js";
import type { ImporterRunner } from "../importers/runner.js";
import { bindParts, dependenciesOf } from "../releases/dependencies.js";
import { type Attention, approvalStanding, attentionOf } from "./attention.js";
import {
  type InstanceContext,
  readBasis,
  requireImage,
  selectUnder,
  type VouchedRelease,
  viewOf,
} from "./basis.js";
import { probeReader } from "./preflight.js";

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
  /** What the selected feeds of its role need their operator for. */
  attention: ReadonlyMap<string, Attention>;
}

/** Readiness belongs to this process's runner. A failed trial is retried on the next adoption. */
const readiness = new WeakMap<ImporterRunner, { node: boolean; ran: Set<string> }>();

const familyOf = (feed: CatalogFeed) => `${feed.domain}/${slotOf(feed).family}`;

/** Check the selected file even for an already tested reader. Reuse its location for the poll. */
async function problemOf(
  ctx: InstanceContext,
  runner: ImporterRunner,
  family: string,
): Promise<string | undefined> {
  try {
    const artifact = await runner.artifact(family);
    const { digest, target } = artifact;
    const ready = readiness.get(ctx.importers) ?? { node: false, ran: new Set<string>() };
    if (ready.ran.has(digest)) return undefined;
    // One selected Node reader proves that the host can confine those tested with its image.
    // Other readers still have to demonstrate their own agreement on this host.
    const tested =
      target === "node" &&
      ready.node &&
      ctx.image?.manifest.artifacts.some((a) => a.digest === digest);
    if (!tested) {
      await probeReader(runner, artifact);
      if (target === "node") ready.node = true;
    }
    ready.ran.add(digest);
    readiness.set(ctx.importers, ready);
    return undefined;
  } catch (err) {
    return `${family}: ${(err as Error).message}`;
  }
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
    installed ?? (await viewOf(requireImage(ctx, basis.unreadable), { local: new Map() }));
  const { release } = view;
  const halted = installed
    ? undefined
    : (basis.unreadable ?? "no importer release is installed yet");
  const runner = ctx.importers.with(releaseArtifacts(release));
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
      } else {
        const family = familyOf(feed);
        if (!families.has(family)) families.set(family, await problemOf(ctx, runner, family));
        const broken = families.get(family);
        if (broken !== undefined) problems[feed.id] = { code: "importer", message: broken };
        else kept.push(bindParts(feed, dependencies));
      }
    }
    return kept;
  };
  const working: AcquisitionPlan = {
    ...plan,
    bulk: await runnable(plan.bulk),
    onDemand: await runnable(plan.onDemand),
  };
  const failure =
    working.bulk.length + working.onDemand.length === 0
      ? Object.values(problems).find((problem) => problem.code === "importer")
      : undefined;
  // Nothing else tells before the first feed is approved whether this host holds a reader.
  const sample =
    families.size === 0 && basis.unreadable === undefined
      ? release.manifest.artifacts.find(({ target }) => target === "node")
      : undefined;
  const unable = sample && (await problemOf(ctx, runner, sample.family));
  const stopped =
    (unable && `no importer can run here: ${unable}`) ??
    halted ??
    (failure && `no selected importer can run here: ${failure.message}`);
  const waiting = Object.fromEntries(
    [...working.bulk, ...working.onDemand].flatMap(({ id }) => {
      const gap = plan.unprovided.get(id);
      return gap === undefined ? [] : [[id, gap]];
    }),
  );
  const attention = new Map(
    [...configuration.feeds].flatMap(([id, { paused }]) => {
      if (selection.workerFeeds.has(id) !== (role === "heavy")) return [];
      const reason = attentionOf({
        ...approvalStanding(stored, id),
        paused,
        blocked: selection.blocked.get(id),
        problem: problems[id],
        waiting: waiting[id],
      });
      return reason === undefined ? [] : [[id, reason] as const];
    }),
  );
  return {
    revision,
    release,
    plan: working,
    capacity: configuration.capacity,
    held: basis.recovery?.resumedAt === null,
    importers: runner,
    report: {
      ...(Object.keys(problems).length > 0 ? { problems } : {}),
      ...(Object.keys(waiting).length > 0 ? { waiting } : {}),
      ...(stopped === undefined ? {} : { halted: stopped }),
    },
    attention,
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
