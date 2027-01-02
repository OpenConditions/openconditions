import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * Every source file that reads what sources stated, and what it does about
 * sources withheld from it: it tests their exits, or it gives nothing out and
 * says why. A file that starts to read such a table has to be added here, and
 * an exit also to the table of `exits.integration.test.ts`.
 */
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** Tables and functions that hold a source's data or what was made of it, or one named elsewhere. */
const HOLDS =
  /\b(?:FROM|JOIN)\s+"?conditions"?\."?(?:\$\{[^}]+\}|(?:situation|feature|offer|observation|observation_latest|segment_speed|segment_observation|segment_profile|sensor_baseline|travel_time_speed|feature_canonical|(?:situation|feature|offer)_revision|observation_rollup_(?:hourly|daily)|federation_outbox|archive_file|peer_\w+|raw_payload|jma_download|bulletin_message|importer_checkpoint)\b)/;

const TESTS_EXITS =
  /noneWithheld|noneOfWithheld|recordMayTake|recordWithheld|withheldFrom|[sS]copeClauses?\b|recordFilterClauses|currentReadingClauses|feedWithheld|\.withheld\b/;

const EXIT = "exit";
/** Held to showing no record by `operator-exits.integration.test.ts`. */
const OPERATOR = "counts, for an operator's decision";
const OPERATOR_SETUP = "the instance's setup, by named columns of the tables that hold it";

const FILES: Readonly<Record<string, string>> = {
  "packages/core/src/coverage.ts": EXIT,
  "packages/core/src/crypto/stored-secrets.ts": "sealed secrets, no record",
  "packages/core/src/db/records.ts":
    "single records, revisions and the archive's scans: `servable`, `withheldFeatures` and `publishedRecords` check what they return",
  "packages/core/src/db/registry-coverage.ts":
    "the stored kinds and properties, to hold the registry against",
  "packages/core/src/feature-expand.ts": EXIT,
  "packages/core/src/features.ts": EXIT,
  "packages/core/src/observations.ts": EXIT,
  "packages/core/src/own-record.ts": "single records, which `servable` checks",
  "packages/core/src/received.ts":
    "which received records lie in a box; the relation it joins says which of them anyone is shown",
  "packages/core/src/segment-conditions.ts":
    "bound effects for the routing outputs, which `hydrateSegmentRows` checks",
  "packages/core/src/situations.ts": EXIT,
  "packages/federation/src/journal.ts": "positions in the journal, no record",
  "packages/federation/src/outbox.ts": EXIT,
  "packages/federation/src/publish/checks.ts": "whether an id a peer holds still stands, no record",
  "packages/federation/src/publish/events.ts":
    "what happened to records, each given only as `given` of `rows.ts` allows",
  "packages/federation/src/publish/grants.ts": EXIT,
  "packages/federation/src/publish/rows.ts": EXIT,
  "packages/federation/src/receive/authority.ts": "this instance's own rows at a change of origin",
  "packages/federation/src/receive/controls.ts": "what a peer sent, as it is stored here",
  "packages/federation/src/receive/disposal.ts":
    "deletes suppressed peer records and their history, returning only counts",
  "packages/federation/src/receive/erasures.ts":
    "erased records and dependent copies received from a peer",
  "packages/federation/src/receive/grants.ts": "what a peer sent, as it is stored here",
  "packages/federation/src/receive/items.ts": "what a peer sent, as it is stored here",
  "packages/federation/src/receive/landing.ts": "what a peer sent, as it is stored here",
  "packages/storage/src/canonical-holding.ts": "which features are one, no record",
  "packages/storage/src/canonical-view.ts":
    "which features are one; a reader builds the canonical record of the members it may serve",
  "packages/storage/src/derivations.ts": "the end of what removed readings went into",
  "packages/storage/src/erase.ts": "the end of erased records and of what is about them",
  "packages/storage/src/erasure-places.ts": "where erased records are named, for that end alone",
  "packages/storage/src/federation-reconcile.ts": EXIT,
  "packages/storage/src/fused-rows.ts": EXIT,
  "packages/storage/src/left-out.ts": "the end of a source's records its operator keeps no more",
  "packages/storage/src/observation-cleanup.ts":
    "retention of local reading descriptors and receipts",
  "packages/storage/src/observation-latest-lookup.ts": "the stored reading a poll replaces",
  "packages/storage/src/observation-partitions.ts": "retention of this instance's history",
  "packages/storage/src/observation-revisions.ts": "the stored reading a poll replaces",
  "packages/storage/src/observation-rollup.ts": "the hours and days of a series' own history",
  "packages/storage/src/observation-series-end.ts": "the end of a source's own series",
  "packages/storage/src/observation-turnover.ts":
    "counts of active series for a source's turnover limits",
  "packages/storage/src/outbox-retention.ts": "retention of the journal",
  "packages/storage/src/publication.ts": EXIT,
  "packages/storage/src/published-rows.ts": "the removal of a source's own rows",
  "packages/storage/src/revision-retention.ts": "retention of past states",
  "packages/storage/src/source-policy.ts": EXIT,
  "packages/storage/src/sweep.ts": "the end of records that ran out",
  "packages/storage/src/write-record.ts": "the stored record a single write replaces",
  "packages/storage/src/write-records.ts": "the stored record a poll replaces",
  "services/contributions-api/src/crowd.ts": EXIT,
  "services/contributions-api/src/evidence/corroborate.ts": "crowd reports",
  "services/contributions-api/src/evidence/crossValidateObservation.ts": EXIT,
  "services/contributions-api/src/evidence/crossValidateSweep.ts": "crowd reports to compare",
  "services/contributions-api/src/evidence/recompute.ts": "crowd reports",
  "services/contributions-api/src/landing/land.ts": "the report a claim repeats",
  "services/contributions-api/src/landing/observation.ts": EXIT,
  "services/contributions-api/src/reputation/resolve.ts": "crowd reports",
  "services/contributions-api/src/reviewer/decide.ts": "crowd reports",
  "services/contributions-api/src/reviewer/queue.ts": "crowd reports",
  "services/contributions-api/src/subclaim/observationVote.ts":
    "the reading a vote names, of which the answer says nothing",
  "services/contributions-api/src/subclaim/vote.ts":
    "the situation a vote names, of which the answer says nothing",
  "services/federation/src/archive.ts":
    "the archive's files, built without what is withheld and withdrawn with a use",
  "services/federation/src/db.ts": "which peers anything is held of, no record",
  "services/federation/src/ops/admin.ts":
    "the operator's choice of origins and blocked peers, no record",
  "services/federation/src/outbox-window.ts": "positions in the journal, no record",
  "services/ingest/src/api/route-context.ts": EXIT,
  "services/ingest/src/api/traff-directions.ts":
    "the bindings of records already read for an export",
  "services/ingest/src/capacity/measured.ts": OPERATOR,
  "services/ingest/src/capacity/selection-cleanup.ts": "whether a source has records to remove",
  "services/ingest/src/capacity/telemetry.ts": OPERATOR,
  "services/ingest/src/instance/basis.ts": "the version of the state a source's polls resume from",
  "services/ingest/src/instance/consumers.ts":
    "whether a source measures at points, and what peers were granted of it, for a decision",
  "services/ingest/src/instance/material.ts": OPERATOR,
  "services/ingest/src/on-demand/fetch-cell.ts": "what a source's own cell held",
  "services/ingest/src/ops/raw-replay.ts":
    "an operator's comparison of a stored source with its raw files",
  "services/ingest/src/ops/smoke-road-restrictions-database.integration.ts":
    "a smoke check over a database of its own",
  "services/ingest/src/pipeline/archive-build.ts": EXIT,
  "services/ingest/src/pipeline/baseline-derive.ts": EXIT,
  "services/ingest/src/pipeline/baseline-store.ts": EXIT,
  "services/ingest/src/pipeline/bind-records.ts":
    "where a record lies on the graph; its readers check",
  "services/ingest/src/pipeline/binding-metrics.ts":
    "counts of bindings, for the operator's metrics",
  "services/ingest/src/pipeline/checkpoint.ts": "the state a source's own polls resume from",
  "services/ingest/src/pipeline/completeness.ts":
    "how many of the source's own stored records a snapshot states again",
  "services/ingest/src/pipeline/fintraffic-native.ts":
    "when a station's free-flow speed was last asked for",
  "services/ingest/src/pipeline/graph-state.ts": "which records the graph's readiness waits for",
  "services/ingest/src/pipeline/jma-download-store.ts":
    "the documents a source's own polls resume from",
  "services/ingest/src/pipeline/jma-checks.ts": "the source's own stored records",
  "services/ingest/src/pipeline/kept-offers.ts": "the source's own stored records",
  "services/ingest/src/pipeline/osm-maxspeed.ts":
    "which sites lack a free-flow speed; the one it writes is OpenStreetMap's",
  "services/ingest/src/pipeline/publish.ts": "the source's own stored records",
  "services/ingest/src/pipeline/rebind.ts": "which records to bind again",
  "services/ingest/src/pipeline/retained-readings.ts": "the source's own stored readings",
  "services/ingest/src/pipeline/run-finish.ts":
    "whether a source has records of a class, no record",
  "services/ingest/src/pipeline/segment-profile.ts": EXIT,
  "services/ingest/src/pipeline/segment-speed.ts": EXIT,
  "services/ingest/src/pipeline/session.ts": "which of the source's own records are in force",
  "services/ingest/src/pipeline/sensor-match.ts":
    "where a station lies on the graph; the speeds check",
  "services/ingest/src/pipeline/message-window.ts":
    "the documents a source's own polls resume from",
  "services/ingest/src/pipeline/speed-coverage.ts": EXIT,
  "services/ingest/src/pipeline/speed-ways.ts": EXIT,
  "services/ingest/src/pipeline/travel-time-match.ts":
    "where a route lies on the graph; the speeds check",
  "services/ingest/src/pipeline/travel-time-speed.ts": EXIT,
  "services/ingest/src/pipeline/unread-parts.ts": "the source's own stored records",
  "services/ingest/src/pipeline/unread-records.ts": "the source's own stored records",
  "services/ingest/src/pipeline/unstated-records.ts": "the source's own stored records",
  "services/ingest/src/publish-routes.ts": EXIT,
  "services/ingest/src/raw/evict.ts": "which raw files to remove",
  "services/ingest/src/raw/purge.ts": "which raw files to remove",
  "services/ingest/src/setup/contents.ts": OPERATOR_SETUP,
};

const files = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return ["node_modules", "dist", "__tests__", "drizzle"].includes(entry.name)
        ? []
        : files(path);
    }
    return entry.name.endsWith(".ts") && !/\.test\.ts$/.test(entry.name) ? [path] : [];
  });

const text = (file: string) => readFileSync(join(ROOT, file), "utf8");
const readers = ["packages", "services"]
  .flatMap((top) => readdirSync(join(ROOT, top)).map((name) => join(top, name, "src")))
  .filter((dir) => dir !== join("packages", "test-database", "src"))
  .flatMap((dir) => {
    try {
      return files(dir);
    } catch {
      return [];
    }
  })
  .filter((file) => HOLDS.test(text(file)))
  .map((file) => relative(".", file).split(sep).join("/"))
  .sort();

it("names every file that reads a source's data", () => {
  expect(readers).toEqual(Object.keys(FILES).sort());
});

it("tests the exits in every file that gives data out", () => {
  const exits = Object.keys(FILES).filter((file) => FILES[file] === EXIT);
  expect(exits.filter((file) => !TESTS_EXITS.test(text(file)))).toEqual([]);
});
