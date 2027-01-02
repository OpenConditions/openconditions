import { verifyInstanceId } from "@openconditions/core/server";
import {
  DATA_USES,
  type DataUse,
  type PolicyTransition,
  transitionPolicy,
} from "@openconditions/ingest-framework";
import {
  advanceInstanceRevision,
  applySourcePolicies,
  lockInstanceRevision,
  sourceDescendants,
} from "@openconditions/storage";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import { type Actor, recordDecision } from "../instance/decisions.js";
import { type Approval, NEVER_APPROVED, readState, writeApprovals } from "./stored.js";

/** What a denial takes that names no use: everything but keeping raw files, whose denial deletes them. */
export const DENIED_BY_DEFAULT: readonly DataUse[] = DATA_USES.filter((use) => use !== "retain");

/** Nothing was denied: the request names what this instance does not hold, or another instance. */
export class DenialRefused extends Error {}

export interface Denial {
  /** The instance's revision the denial is in force at. */
  revision: number;
  /** The sources that lost a use or their approval by it, children included. */
  denied: string[];
  /** The sources that were denied all of it before. */
  unchanged: string[];
}

/**
 * Takes `uses` from the named sources and every child of theirs, and ends
 * their approval, in one short transaction over what the database already
 * holds. It reads no catalogue, asks no other process and waits for no poll:
 * readers see it once this returns, and work under the ended approval can
 * neither send nor store anything more. Denying the same again changes nothing.
 * Only a review that covers the retained material lifts it.
 */
export async function denySources(
  sql: postgres.Sql,
  instanceId: string,
  request: { ids: readonly string[]; uses: readonly DataUse[] } & Actor,
): Promise<Denial> {
  return knownCommit(sql, async (tx) => {
    await tx`SET LOCAL lock_timeout = '10s'`;
    if ((await verifyInstanceId(tx, instanceId)) !== "match") {
      throw new DenialRefused("the database belongs to no instance yet: nothing to deny");
    }
    const { revision } = await lockInstanceRevision(tx);
    const stored = await readState(tx);
    const unknown = request.ids.filter((id) => !stored.policies.has(id));
    if (unknown.length > 0) {
      throw new DenialRefused(`no source ${unknown.join(", ")} is stored: nothing was denied`);
    }
    const ids = await sourceDescendants(tx, request.ids);
    await tx`SELECT 1 FROM conditions.source_approval WHERE source_id = ANY(${ids}::text[])
              ORDER BY source_id FOR UPDATE`;
    const policies = new Map<string, PolicyTransition>();
    const approvals: [string, Approval][] = [];
    for (const id of ids) {
      const prior = stored.approvals.get(id);
      const step = transitionPolicy({
        standing: stored.policies.get(id)?.policy,
        declared: [],
        history: prior !== undefined || stored.material.has(id),
        deny: request.uses,
      });
      const approved = prior?.review != null;
      const denies = request.uses.some(
        (use) => !stored.policies.get(id)?.policy.denied.includes(use),
      );
      if (step.changed || denies) policies.set(id, step);
      if (!approved && !step.advances) continue;
      approvals.push([
        id,
        {
          ...(prior ?? NEVER_APPROVED),
          epoch: (prior?.epoch ?? 0) + 1,
          review: null,
          delegated: false,
          blocked: null,
        },
      ]);
    }
    const touched = new Set([...policies.keys(), ...approvals.map(([id]) => id)]);
    const denied = ids.filter((id) => touched.has(id));
    const unchanged = ids.filter((id) => !touched.has(id));
    let advanced = revision;
    if (denied.length > 0) {
      await applySourcePolicies(tx, policies);
      await writeApprovals(tx, approvals);
      advanced = await advanceInstanceRevision(tx, { restricts: true });
    } else if (!request.request) return { revision, denied, unchanged };
    await recordDecision(tx, {
      actor: request.actor,
      reason: request.reason,
      request: request.request,
      action: "deny",
      baseRevision: revision,
      revision: advanced,
      outcome: denied.length > 0 ? "restricted" : "committed",
      review: { ids: request.ids, uses: request.uses },
      result: { denied, ...(request.request ? { alreadyDenied: unchanged } : {}) },
    });
    return { revision: advanced, denied, unchanged };
  });
}
