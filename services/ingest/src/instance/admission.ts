import { createHash } from "node:crypto";
import { leftOut } from "@openconditions/importer-contract";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { rollupRetentionDaysFromEnv } from "@openconditions/storage";
import type postgres from "postgres";
import type { AcquisitionPlan } from "../acquisition/plan.js";
import {
  estimateCapacity,
  expandsSelection,
  overCapacity,
  uncertainCosts,
} from "../capacity/estimate.js";
import { type InstanceMeasured, readMeasured } from "../capacity/measured.js";
import { factsOf } from "../domains.js";
import { importerMemoryMb, laneLayout } from "../importers/lanes.js";
import type { InstanceContext } from "./basis.js";
import type { FeedPreview, Prepared, Preview } from "./preview.js";

/** Every feed a plan of the primary has someone ask. */
const askedOf = (plan: AcquisitionPlan | undefined): CatalogFeed[] =>
  plan === undefined ? [] : [...plan.bulk, ...plan.onDemand, ...plan.delegated];

/** What is stored now of what a feed's preview removes. */
function withStored(
  feed: FeedPreview,
  feeds: ReadonlyMap<string, CatalogFeed>,
  measured: InstanceMeasured,
): FeedPreview {
  const definition = feeds.get(feed.id);
  const held = measured.feeds.get(feed.id);
  if (!feed.outputs?.removes.length || definition === undefined || held === undefined) return feed;
  const left = leftOut(factsOf(definition).outputs, feed.outputs.kept);
  const readings = held.series
    .filter((s) => left?.properties.has(s.property) || (left?.components && s.component))
    .reduce((sum, { series }) => sum + series, 0);
  const stored = { readings, situations: left?.situations ? held.derived : 0 };
  return { ...feed, outputs: { ...feed.outputs, stored } };
}

/**
 * A prepared change with what it takes to run, refused where that cannot fit
 * what the operator declared, and with what of it somebody has to accept because nobody
 * can tell. It reads what this instance measured of its own work, and contacts nobody.
 */
export async function withCapacity(
  { sql, env }: Pick<InstanceContext, "env"> & { sql: postgres.Sql | postgres.TransactionSql },
  { preview, plan, before, configuration, concerned }: Prepared,
): Promise<Preview> {
  const after = askedOf(plan);
  const now = new Map(askedOf(before).map((feed) => [feed.id, feed]));
  const { capacity } = configuration;
  const ids = [...after.map(({ id }) => id), ...now.keys(), ...preview.feeds.map(({ id }) => id)];
  const measured = await readMeasured(sql, ids, capacity.area);
  const ctx = {
    registry: productionRegistry(),
    lanes: laneLayout(importerMemoryMb(env)),
    capacity,
    hourlyDays: rollupRetentionDaysFromEnv(env).hourly,
  };
  // Pausing leaves the accepted selection in force. A wider resume is still an addition.
  const accepted = new Map(
    before?.catalog.feeds
      .filter((feed) => before.approvals.get(feed.id)?.review != null)
      .map((feed) => [feed.id, feed]),
  );
  // Editing while paused must not silently turn unpriced additions into the accepted baseline.
  // Show their prospective cost for that decision only. Ordinary pauses still reduce the load.
  for (const feed of plan.catalog.feeds) {
    if (plan.blocked.has(feed.id) && expandsSelection(feed, accepted.get(feed.id)))
      after.push(feed);
  }
  const cost = estimateCapacity(after, accepted, measured, { ...ctx, approvals: plan.approvals });
  const standing = estimateCapacity([...now.values()], now, measured, ctx);
  const feeds = new Map(after.map((feed) => [feed.id, feed]));
  const approved = new Set(
    [...(before?.approvals ?? [])].flatMap(([id, { review }]) => (review === null ? [] : [id])),
  );
  // Polls change the totals constantly. Bind only the specific risks the operator
  // is asked to accept, so an earlier answer cannot approve a different warning.
  const uncertain = uncertainCosts(cost, standing, approved);
  const digest =
    uncertain.length === 0
      ? preview.digest
      : createHash("sha256")
          .update(JSON.stringify([preview.digest, uncertain]))
          .digest("hex");
  return {
    ...preview,
    digest,
    feeds: preview.feeds.map((feed) => withStored(feed, feeds, measured)),
    blockers: [
      ...preview.blockers,
      ...overCapacity(cost, standing, concerned).map((over) => ({
        code: "over_capacity" as const,
        ...over,
      })),
    ],
    capacity: { ...cost, uncertain },
  };
}
