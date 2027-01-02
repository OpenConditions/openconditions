import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  keptUntil,
  type ParseContext,
  type ParseOutput,
} from "@openconditions/ingest-framework/importer";
import type { RoadReaderFeed } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import type { RoadEvent } from "./model.js";
import { parseSevasSnapshot } from "./sevas.js";
import { sevasEffects } from "./sevas-effects.js";
import { situationDrafts } from "./situation/assemble.js";
import { endSaidOver, readableOf, reconcileRoadSnapshots } from "./snapshot.js";
import { roadSnapshotAccounting } from "./snapshot-accounting.js";

/** A counted source snapshot assembled normally, with SEVAS-specific canonical predicates. */
export function parseSevasFeed(
  feed: RoadReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const input = payloads["main"];
  const doc = input?.[0];
  if (input?.length !== 1 || !doc) throw new Error("sevas: expected one complete source document");
  const source = feedToSourceDescriptor(feed, new Date(ctx.fetchedAt));
  const report = readableOf(parseSevasSnapshot(doc, source), source.id);
  const snapshot = reconcileRoadSnapshots([report]);
  endSaidOver(source.id, [report], snapshot.records);
  accountFor(doc);
  const members = new Map<string, string[]>();
  const output = emptyParseOutput();
  output.situations = situationDrafts(snapshot.observations, {
    source,
    records: snapshot.records,
    members,
    fetchedAt: ctx.fetchedAt,
  });
  const byId = new Map(snapshot.observations.map((e) => [e.id, e as RoadEvent]));
  const expiresAt = new Date(
    Date.parse(ctx.fetchedAt) + feed.freshnessWindowSec * 1000,
  ).toISOString();
  for (const draft of output.situations) {
    const provenance = draft["provenance"] as { recordId: string };
    const event = byId.get(`${source.id}:${provenance.recordId}`);
    if (!event) throw new Error("sevas: assembled draft lacks source segment");
    draft["effects"] = sevasEffects(event.sourceRaw as Record<string, string>, provenance.recordId);
    draft["severity"] = { label: "unknown" };
    draft["freshness"] = {
      fetchedAt: new Date(ctx.fetchedAt).toISOString(),
      expiresAt,
    };
  }
  keptUntil(feed.id, expiresAt);
  output.records = roadSnapshotAccounting(snapshot, members);
  output.situationsComplete = true;
  return output;
}
