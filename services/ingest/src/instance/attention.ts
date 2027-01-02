import type { FeedBlock } from "@openconditions/core/server";
import type postgres from "postgres";
import type { StoredState } from "../acquisition/stored.js";
import type { FeedProblem } from "../authority/lease.js";
import { feedLogin } from "../credentials/requirements.js";
import { type CredentialGap, loginGap, readHeld } from "../credentials/source.js";
import type { RoleView } from "./view.js";

/** What a selected feed needs its operator for, one thing at a time. */
export const ATTENTION = [
  /** Its approval is missing or ended: its terms or requests are others now. */
  "review",
  /** The publisher took back the importer that reads it. */
  "withdrawn",
  /** The process that should work for it cannot. */
  "problem",
  /** It has no credentials or login to go by. */
  "credentials",
  /** Its last poll was held. */
  "held",
] as const;
export type Attention = (typeof ATTENTION)[number];

/** How a selected feed stands by its approval alone. */
export interface ApprovalStanding {
  approved: boolean;
  /** An operator denied a use of it, which ended its approval. */
  denied?: true;
}

export function approvalStanding(
  { approvals, policies }: Pick<StoredState, "approvals" | "policies">,
  id: string,
): ApprovalStanding {
  if (approvals.get(id)?.review != null) return { approved: true };
  const denied = policies.get(id)?.policy.reason === "operator";
  return { approved: false, ...(denied ? { denied } : {}) };
}

export interface AttentionFacts extends ApprovalStanding {
  paused?: boolean;
  blocked?: FeedBlock | undefined;
  problem?: FeedProblem | undefined;
  waiting?: CredentialGap | undefined;
}

/** Undefined as well for a feed its operator stopped, and while the whole instance is held. */
export function attentionOf(feed: AttentionFacts): Attention | undefined {
  const { approved, denied, paused, blocked, problem, waiting } = feed;
  if (denied || paused || (blocked !== undefined && blocked !== "withdrawn")) return undefined;
  if (!approved) return "review";
  if (blocked) return blocked;
  if (problem) return "problem";
  return waiting && "credentials";
}

/**
 * What the feeds of a process need their operator for now. The view has all of it but
 * a login that lapsed or was refused since, which no decision tells of.
 */
export async function readAttention(
  sql: postgres.Sql,
  { attention, plan }: Pick<RoleView, "attention" | "plan">,
): Promise<ReadonlyMap<string, Attention>> {
  const loggedIn = [...plan.bulk, ...plan.onDemand].flatMap((feed) => {
    const login = feedLogin(feed);
    return login === undefined || attention.has(feed.id) ? [] : [{ feed, login }];
  });
  if (loggedIn.length === 0) return attention;
  const held = await readHeld(
    sql,
    loggedIn.map(({ login }) => login),
  );
  const lapsed = loggedIn.filter(({ feed }) => loginGap(feed, held) !== undefined);
  return new Map([...attention, ...lapsed.map(({ feed }) => [feed.id, "credentials"] as const)]);
}
