import type { FeedBlock, IngestRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ATTEMPT_AUTHORIZED,
  type OverdueHistoryWork,
  overdueHistoryWork,
} from "@openconditions/storage";
import { familyImporters } from "../acquisition/selection.js";
import type { Approval } from "../acquisition/stored.js";
import type { FeedProblem, ProcessHolder, RoleReport } from "../authority/lease.js";
import type { Hold } from "../capacity/reservations.js";
import { type CredentialGap, loginGap } from "../credentials/source.js";
import { readSourceOperationalStatus, type SourcePollOutcome } from "../pipeline/source-status.js";
import type { ReleaseVoucher } from "../releases/release.js";
import { decisionExpiry, listedReleases } from "../releases/trust.js";
import { type RecoveryStatus, recoveryStatus } from "../setup/recovery.js";
import { type ApprovalStanding, approvalStanding } from "./attention.js";
import { type Basis, type InstanceContext, readBasis } from "./basis.js";
import { readStandings, servesNothing } from "./consumers.js";
import { type Decision, readDecisions } from "./decisions.js";

interface KnownRelease {
  digest: string;
  sequence: number;
  origin?: ReleaseVoucher["origin"];
  publisher?: string;
}

/** One role's process, and how far it has followed what is committed. */
interface RoleStatus {
  role: IngestRole;
  /** Whether a process holds it now. */
  live: boolean;
  /** The revision that process acts on, and whether that is the committed one. */
  adoptedRevision: number;
  current: boolean;
  /** The release it runs. */
  release?: string;
  problems: NonNullable<RoleReport["problems"]>;
  halted?: string;
}

/**
 * Whether the process that should work for a feed does, whatever it does at this moment:
 * - `taken_up`: it lives and works by what is committed of the feed now;
 * - `behind`: it lives, and has not followed the last change yet;
 * - `refused`: it lives and cannot work for it; `problem` or the role's `halted` says why;
 * - `absent`: no process holds the role, so nobody asks for the feed;
 * - `none`: nothing is to be done for it: it is not approved, or stands still.
 */
export const FEED_ADOPTIONS = ["taken_up", "behind", "refused", "absent", "none"] as const;
type FeedAdoption = (typeof FEED_ADOPTIONS)[number];

/** One selected feed: what is committed of it, and what actually runs. */
interface FeedStatus extends ApprovalStanding {
  id: string;
  role: IngestRole;
  adoption: FeedAdoption;
  /** `on_demand`: its data is as old as the last read of it; absent where no release knows the feed. */
  accessMode?: NonNullable<CatalogFeed["accessMode"]>;
  blocked?: FeedBlock;
  /** Why it is not asked although it is approved: what is selected of it serves nothing. */
  unused?: string;
  /** Work of it under way, and whether it is the work that is committed now. */
  running?: { since: string; role: IngestRole; current: boolean };
  /** Why the process that should work for it does not. */
  problem?: FeedProblem;
  /** What credentials it waits for, as the process that should work for it sees them, or a login that lapsed since. */
  waiting?: CredentialGap;
  /** How its last poll ended and how current what it brought is; absent before the first. */
  data?: {
    lastOutcome?: SourcePollOutcome;
    /** What it waits for, where its last poll was `held`. */
    held?: Hold;
    /** When its publisher last confirmed what is stored. */
    confirmedAt?: string;
    freshUntil?: string;
  };
}

/** The instance as it is decided, as each process has taken it up, and as it runs. */
export interface InstanceStatus {
  instance: string;
  /** The revision committed last. */
  revision: number;
  /** The one that took a use of data away last. Whoever keeps answers drops them when it moves. */
  restricted: number;
  release?: KnownRelease & {
    pinned: boolean;
    /** Exact package versions by family, absent if this Core cannot read the manifest. */
    packages?: Record<string, string>;
  };
  /** Why the installed release cannot be read by this version of the service. */
  unreadable?: string;
  /** What a rollback goes back to. */
  previous?: KnownRelease;
  /** Taken in and not installed. */
  staged?: KnownRelease;
  /** What the image this runs from carries. */
  image?: KnownRelease;
  trust?: {
    current: boolean;
    currentUntil: string;
    offered: { sequence: number; digest: string }[];
  };
  withdrawn: { digest: string; reason: string }[];
  roles: RoleStatus[];
  feeds: FeedStatus[];
  /** Work on the readings' history that was missed more than once; absent while there is none. */
  overdue?: OverdueHistoryWork[];
  /** The verified file covers this instance revision when current. Other stores can change independently. */
  setup?: { exportedAt: string; revision: number; current: boolean };
  /** How far an installation that was restored is; absent for any other. */
  recovery?: RecoveryStatus;
  /** The last decisions, the newest first. */
  decisions: Decision[];
}

function adoptionOf(
  approval: Approval | undefined,
  holder: ProcessHolder | undefined,
  id: string,
  revision: number,
): FeedAdoption {
  if (approval?.review == null || approval.blocked !== null) return "none";
  if (holder?.live !== true) return "absent";
  const { halted, problems } = holder.report;
  if (halted !== undefined || problems?.[id] !== undefined) return "refused";
  return holder.adoptedRevision === revision ? "taken_up" : "behind";
}

async function lastExport(
  { sql }: InstanceContext,
  revision: number,
): Promise<Pick<InstanceStatus, "setup">> {
  const [last] = await sql<{ since: string; revision: string }[]>`
    SELECT review ->> 'exportedAt' AS since, base_revision AS revision FROM conditions.instance_decision
     WHERE action = 'setup-export' AND outcome = 'committed' ORDER BY id DESC LIMIT 1`;
  if (last === undefined) return {};
  const exported = Number(last.revision);
  return {
    setup: {
      exportedAt: last.since,
      revision: exported,
      current: exported === revision,
    },
  };
}

/** The feeds that stand still since they serve nothing, each with why, and what a peer's grant of it comes to. */
async function unusedFeeds(
  { sql, env }: InstanceContext,
  { configuration, stored, installed }: Basis,
): Promise<Map<string, string>> {
  const feeds = (installed?.catalog.feeds ?? []).filter(
    ({ id }) => stored.approvals.get(id)?.blocked === "unused",
  );
  const standings = await readStandings(
    sql,
    feeds.map(({ id }) => id),
  );
  return new Map(
    feeds.flatMap((feed): [string, string][] => {
      const settings = configuration.feeds.get(feed.id);
      const why = settings && servesNothing(feed, settings, standings.get(feed.id), env);
      return why === undefined ? [] : [[feed.id, why]];
    }),
  );
}

export async function readInstanceStatus(
  ctx: InstanceContext,
  now: Date = new Date(),
): Promise<InstanceStatus> {
  const basis = await readBasis(ctx);
  const { configuration, held, trust, stored, roles, withdrawals, revision } = basis;
  const running = await ctx.sql<
    { source: string; role: IngestRole; authorized: boolean; attempted_at: Date }[]
  >`
    SELECT DISTINCT ON (a.source) a.source, a.role, a.attempted_at,
           ${ctx.sql.unsafe(ATTEMPT_AUTHORIZED)} AS authorized
      FROM conditions.source_poll_attempt a
     WHERE a.outcome = 'running' AND a.purpose IN ('poll', 'cell')
     ORDER BY a.source, authorized DESC, a.id`;
  const releaseOf = (digest: string | null): KnownRelease | undefined => {
    const release = held.find((entry) => entry.digest === digest);
    return release && { digest: release.digest, sequence: release.sequence, ...release.voucher };
  };
  const recovery = await recoveryStatus(ctx, basis, now);
  const polled = await readSourceOperationalStatus(ctx.sql);
  const known = new Map(basis.installed?.catalog.feeds.map((feed) => [feed.id, feed]));
  const unused = await unusedFeeds(ctx, basis);
  const overdue = await overdueHistoryWork(ctx.sql, { registry: productionRegistry(), now });
  const installed = releaseOf(configuration.release);
  const previous = releaseOf(configuration.previousRelease);
  const staged = releaseOf(held.find((release) => release.staged)?.digest ?? null);
  return {
    instance: ctx.instanceId,
    revision: revision.revision,
    restricted: revision.restrictedRevision,
    ...(installed
      ? {
          release: {
            ...installed,
            pinned: configuration.pinned,
            ...(basis.installed
              ? { packages: Object.fromEntries(familyImporters(basis.installed.release.manifest)) }
              : {}),
          },
        }
      : {}),
    ...(basis.unreadable === undefined ? {} : { unreadable: basis.unreadable }),
    ...(previous ? { previous } : {}),
    ...(staged ? { staged } : {}),
    ...(ctx.image
      ? {
          image: {
            digest: ctx.image.digest,
            sequence: ctx.image.manifest.sequence,
            origin: "image" as const,
          },
        }
      : {}),
    ...(trust.length > 0
      ? {
          trust: {
            current: decisionExpiry(trust) > now,
            currentUntil: decisionExpiry(trust).toISOString(),
            offered: listedReleases(trust),
          },
        }
      : {}),
    withdrawn: [...withdrawals].map(([digest, reason]) => ({ digest, reason })),
    roles: [...roles.values()].map(({ role, live, adoptedRevision, release, report }) => ({
      role,
      live,
      adoptedRevision,
      current: live && adoptedRevision === revision.revision,
      ...(release === null ? {} : { release }),
      problems: report.problems ?? {},
      ...(report.halted === undefined ? {} : { halted: report.halted }),
    })),
    feeds: [...configuration.feeds].map(([id, { role }]): FeedStatus => {
      const approval = stored.approvals.get(id);
      const work = running.find(({ source }) => source === id);
      const problem = roles.get(role)?.report.problems?.[id];
      const standing = approvalStanding(stored, id);
      const feed = known.get(id);
      const lapsed =
        feed && standing.approved && !approval?.blocked
          ? loginGap(feed, basis.credentials, now)
          : undefined;
      const waiting = roles.get(role)?.report.waiting?.[id] ?? lapsed;
      const data = polled.get(id);
      return {
        id,
        role,
        ...standing,
        adoption: adoptionOf(approval, roles.get(role), id, revision.revision),
        ...(feed ? { accessMode: feed.accessMode ?? "bulk" } : {}),
        ...(approval?.blocked ? { blocked: approval.blocked } : {}),
        ...(unused.has(id) ? { unused: unused.get(id) as string } : {}),
        ...(work
          ? {
              running: {
                since: work.attempted_at.toISOString(),
                role: work.role,
                current: work.authorized,
              },
            }
          : {}),
        ...(problem === undefined ? {} : { problem }),
        ...(waiting === undefined ? {} : { waiting }),
        ...(data
          ? {
              data: {
                ...(data.lastOutcome ? { lastOutcome: data.lastOutcome } : {}),
                ...(data.heldReason
                  ? { held: { reason: data.heldReason, message: data.lastError ?? "held" } }
                  : {}),
                ...(data.lastNetworkSuccessAt ? { confirmedAt: data.lastNetworkSuccessAt } : {}),
                ...(data.freshnessDeadline ? { freshUntil: data.freshnessDeadline } : {}),
              },
            }
          : {}),
      };
    }),
    ...(overdue.length > 0 ? { overdue } : {}),
    ...(await lastExport(ctx, revision.revision)),
    ...(recovery ? { recovery } : {}),
    decisions: await readDecisions(ctx.sql, 10),
  };
}
