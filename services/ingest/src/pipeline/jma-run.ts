import { JMA_FAMILIES } from "@openconditions/hazards";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { writeSnapshotIn } from "@openconditions/storage";
import { guardEffects } from "../authority/permit.js";
import { JmaAcquisition } from "./jma-acquisition.js";
import { jmaDownloadStore } from "./jma-download-store.js";
import { type JmaNativeSession, jmaNative } from "./jma-native-process.js";
import { type JmaPersistentState, reconcileJmaIn, unpackJmaState } from "./jma-state-store.js";
import { stampAttribution, writeContext, writeModel } from "./publish.js";
import type { PollAttempt, RunDeps, RunResult } from "./run-types.js";
import { upsertSourceStatus } from "./source-status.js";

/** Dedicated rolling-report path: the generic snapshot parser cannot own JMA state. */
export async function runJma(
  src: CatalogFeed,
  deps: RunDeps,
  attempt: PollAttempt,
): Promise<RunResult> {
  const start = Date.now();
  if (deps.raw)
    throw new Error(
      "JMA: raw archive capture is unsupported pending upstream-rights qualification",
    );
  const egress = (deps.env ?? process.env)["OPENCONDITIONS_JMA_EGRESS_ID"];
  if (!egress?.trim())
    throw new Error(
      "JMA: OPENCONDITIONS_JMA_EGRESS_ID must identify the shared provider-visible IP and database",
    );
  const warnings = src.product === "alerts";
  if (src.product !== "quakes" && !warnings) throw new Error("JMA: unsupported product");
  if (warnings && (deps.env ?? process.env)["OPENCONDITIONS_JMA_WARNING_COVERAGE"] !== "incomplete")
    throw new Error(
      "JMA: warning activation requires authoritative bootstrap qualification; coverage incomplete",
    );
  const [held] = await deps.sql<
    { value: JmaPersistentState }[]
  >`SELECT value FROM conditions.jma_state WHERE source = ${src.id}`;
  const at = Date.parse(attempt.at);
  const native: JmaNativeSession = { entry: deps.jmaNativeEntry };
  const acquisition = new JmaAcquisition(
    jmaDownloadStore(deps.sql, attempt.permit),
    egress,
    () => Date.parse(deps.now()),
    deps.fetch,
    deps.lookup,
    undefined,
    native,
    deps.egress?.gate,
  );
  const signal = AbortSignal.any([
    AbortSignal.timeout(120_000),
    ...(deps.egress ? [deps.egress.signal] : []),
  ]);
  const budget = { used: 0 };
  try {
    const result = await acquisition.poll(
      warnings ? "extra" : "eqvol",
      JMA_FAMILIES.filter((f) => (warnings ? f.startsWith("VPWW") : f.startsWith("VXSE"))),
      held ? unpackJmaState(held.value).lastSuccess : undefined,
      signal,
      budget,
    );
    if (warnings) {
      const volcanic = await acquisition.poll(
        "eqvol",
        ["VFVO50"],
        held ? unpackJmaState(held.value).lastSuccess : undefined,
        signal,
        budget,
      );
      result.reports.push(...volcanic.reports);
      result.gap ||= volcanic.gap;
      result.networkValidated &&= volcanic.networkValidated;
      result.payloadHashes.push(...volcanic.payloadHashes);
    }
    signal.throwIfAborted();
    if (result.reports.some(({ report }) => Date.parse(report.controlAt) > at + 60_000))
      throw new Error("JMA: future report revision clock");
    const { summary } = await reconcileJmaIn(
      deps.sql,
      src.id,
      result.reports.map((r) => r.report),
      at,
      result.gap,
      async (publication, _state, packed) => {
        const drafts = (
          await jmaNative(
            { kind: "situations", source: src, state: packed, at: attempt.at },
            signal,
            native,
          )
        ).map((d) => stampAttribution(d, src, new Date(at)));
        await acquisition.close();
        signal.throwIfAborted();
        const summary = await writeSnapshotIn(
          publication,
          src.id,
          { situations: drafts },
          {
            ...writeContext({
              poll: { id: attempt.id, at: attempt.at, permit: attempt.permit },
              now: attempt.at,
              model: writeModel(deps.model),
            }),
            // The rolling index names what changed, never all that is in force.
            rebuilt: true,
          },
        );
        if (summary.rejected.length)
          throw new Error("JMA: canonical draft validation failed; poll rolled back");
        const counts = summary.counts.situation;
        const terminal = await upsertSourceStatus(publication.tx, src.id, {
          freshnessWindowSec: src.freshnessWindowSec,
          attemptId: attempt.id,
          attemptAt: attempt.at,
          outcome: "partial",
          networkValidated: result.networkValidated,
          payloadHashes: result.payloadHashes,
          error: "JMA rolling-index coverage incomplete",
          publication: {
            activeEvents: drafts.length,
            rowCount: drafts.length,
            inserted: counts.created + counts.restored,
            updated: counts.updated,
            deleted: counts.withdrawn,
            rejected: 0,
          },
        });
        signal.throwIfAborted();
        return { summary, terminal };
      },
      warnings
        ? {
            source: src.id,
            at: new Date(at).toISOString(),
            coverage: "incomplete",
            method: "rolling-index-observed-reports",
            payloadHashes: result.payloadHashes,
          }
        : undefined,
      warnings,
      signal,
      native,
      (tx, { terminal }) => guardEffects(tx, attempt.permit, terminal),
    );
    attempt.closed = true;
    const c = summary.counts.situation;
    return {
      count: c.created + c.restored + c.updated,
      durationMs: Date.now() - start,
      outcome: "partial",
    };
  } finally {
    await acquisition.close();
  }
}
