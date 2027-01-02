/**
 * Official cross-validation: the default routing gate driven by
 * authoritative feeds. When a CROWD report agrees with a situation an
 * official feed publishes (`situationsAgree`: the same kind and type, in
 * effect when the report was made, within the kind's match distance) and that
 * stands now, that
 * feed is an EXTERNAL validator — the crowd report is routed via
 * {@link applyExternalResolution} (source "official"), which makes it
 * routing-eligible and trains the reporter's Beta posterior. Peer
 * corroboration ({@link autoCorroborateOnLanding}) stays the primary
 * validator for short-lived events that never reach a feed, and NEVER routes.
 *
 * Trust boundary: only this instance's own feeds cross-validate. What a peer
 * sent is in no table this reads: it is a weaker, peer-dependent signal and
 * can never grant local routing eligibility.
 */

import { crowdRulesFor, type Registry, situationsAgree } from "@openconditions/model";
import type postgres from "postgres";
import { actorOf, agreeing, loadSituation, nearbySituations } from "../crowd.js";
import { applyExternalResolution } from "../reputation/resolve.js";

type Sql = postgres.Sql;

/** Injection seam for the routing function (defaults to the real resolution). */
export interface CrossValidateDeps {
  applyExternalResolution?: typeof applyExternalResolution;
}

/**
 * Cross-validate the crowd situation `situationId` against every situation
 * this instance's feeds publish nearby. On the FIRST agreeing feed situation,
 * route the crowd report via
 * `applyExternalResolution(..., { source: "official", outcome: "confirmed" })`
 * and return that feed situation's id; null when nothing agrees.
 *
 * Idempotent: `applyExternalResolution`'s insert is NOT-EXISTS-guarded, so a
 * replay appends no second external row and trains no second time.
 */
export async function crossValidateAgainstFeeds(
  sql: Sql,
  registry: Registry,
  situationId: string,
  now: string,
  deps: CrossValidateDeps = {},
): Promise<string | null> {
  const resolve = deps.applyExternalResolution ?? applyExternalResolution;
  const target = await loadSituation(sql, situationId);
  if (target === undefined || target.tombstoneReason !== null || target.flaggedAt !== null) {
    return null;
  }
  const actor = actorOf(target.record);
  if (actor.origin !== "crowd") return null;
  if (actor.keyId === undefined) return null;
  const rules = crowdRulesFor(registry, {
    class: "situation",
    kind: target.kind,
    type: target.type,
  });
  if (rules?.matchMetres === undefined) return null;

  const feeds = await nearbySituations(sql, target, rules.matchMetres, { origins: ["feed"], now });
  const match = feeds.find((feed) => situationsAgree(registry, agreeing(target), agreeing(feed)));
  if (match === undefined) return null;

  const result = await resolve(
    sql,
    registry,
    situationId,
    {
      source: "official",
      outcome: "confirmed",
      matchedRecord: {
        class: "situation",
        id: match.id,
        sourceId: actorOf(match.record).sourceId,
      },
    },
    now,
  );
  // A dispute can reach the crowd lock before this match.
  return result?.routingEligible ? match.id : null;
}
