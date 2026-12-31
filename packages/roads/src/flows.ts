import {
  type DocumentReader,
  emptyParseOutput,
  type ParseContext,
  type ParseOutput,
  type SlotReader,
} from "@openconditions/ingest-framework/importer";
import type { FlowOutput } from "@openconditions/road-network";
import type { RoadReaderFeed } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import type { FlowContext, FlowSites } from "./flow-output.js";
import type { FlowParser } from "./flow-reading.js";
import { createMeasuredDataParser } from "./measuredData.js";
import { flowOutput } from "./sites/assemble.js";

/** The poll as the flow readings are dated by it. */
function flowContext(feed: RoadReaderFeed, ctx: ParseContext): FlowContext {
  if (ctx.cadenceSec === undefined) throw new Error(`${feed.id}: its readings need the cadence`);
  return { now: ctx.fetchedAt, cadenceSec: ctx.cadenceSec };
}

const sitesOf = (ctx: ParseContext) => ctx.reference["sites"] as FlowSites | undefined;

/** A document's flow drafts as a parse output: flow carries no offers. */
export function flowParseOutput(flow: FlowOutput): ParseOutput {
  return { ...emptyParseOutput(), ...flow };
}

/**
 * The full decode of a flow format: every payload's measurement sites (with
 * their lane and vehicle-class channels), their `traffic.*` readings, and the
 * congestion situations derived from the levels of service. The sites are the
 * feed's site table or station registry, when it has one. Throws on a hard
 * parse failure (an unreadable document or no recognisable publication),
 * which must never read as "no readings".
 */
export function flows(parse: FlowParser): NonNullable<SlotReader<RoadReaderFeed>["full"]> {
  return (feed, payloads, parseCtx) => {
    const ctx = flowContext(feed, parseCtx);
    const source = feedToSourceDescriptor(feed, new Date(ctx.now));
    const out = emptyParseOutput();
    for (const payload of payloads["main"] ?? []) {
      const { readings, failed } = parse(payload, source, sitesOf(parseCtx), ctx);
      if (failed) {
        throw new Error(`flow parser reported a hard parse failure for source ${feed.id}`);
      }
      const flow = flowOutput(readings, { source, format: feed.format, ctx });
      out.features.push(...flow.features);
      out.observations.push(...flow.observations);
      out.situations.push(...flow.situations);
    }
    return out;
  };
}

/**
 * A streaming reader of one DATEX II MeasuredData document (NDW's 70 MB
 * trafficspeed feed recurs every minute), so the document is never held as a
 * whole nor as a DOM: peak memory is the drafts plus a small per-site
 * accumulator. `close` throws on a document that broke off or could not be
 * read, so the last good publication stands.
 */
export function measuredDataDocument(feed: RoadReaderFeed, parseCtx: ParseContext): DocumentReader {
  const ctx = flowContext(feed, parseCtx);
  const source = feedToSourceDescriptor(feed, new Date(ctx.now));
  const parser = createMeasuredDataParser(source, sitesOf(parseCtx));
  const decoder = new TextDecoder("utf-8");
  return {
    write: (chunk) => parser.write(decoder.decode(chunk, { stream: true })),
    close() {
      const tail = decoder.decode();
      if (tail !== "") parser.write(tail);
      const { readings, failed } = parser.close();
      if (failed) {
        throw new Error(
          `streaming parse failed for source ${feed.id} (partial/truncated document)`,
        );
      }
      return flowParseOutput(flowOutput(readings, { source, format: feed.format, ctx }));
    },
  };
}
