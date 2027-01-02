import {
  accountFor,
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
import { flowOutput } from "./sites/assemble.js";

/** The poll as the flow readings are dated by it. */
export function flowContext(feed: RoadReaderFeed, ctx: ParseContext): FlowContext {
  if (ctx.cadenceSec === undefined) throw new Error(`${feed.id}: its readings need the cadence`);
  return { now: ctx.fetchedAt, cadenceSec: ctx.cadenceSec };
}

export const sitesOf = (ctx: ParseContext) => ctx.reference["sites"] as FlowSites | undefined;

/** A document's flow drafts as a parse output: flow carries no offers. */
export function flowParseOutput(flow: FlowOutput): ParseOutput {
  return { ...emptyParseOutput(), ...flow };
}

/**
 * The full decode of a flow format: every payload's measurement sites (with
 * their lane and vehicle-class channels), their `traffic.*` readings, and the
 * congestion situations derived from the levels of service. The sites are the
 * feed's site table or station registry, when it has one.
 */
export function flows(parse: FlowParser): NonNullable<SlotReader<RoadReaderFeed>["full"]> {
  return (feed, payloads, parseCtx) => {
    const ctx = flowContext(feed, parseCtx);
    const source = feedToSourceDescriptor(feed, new Date(ctx.now));
    const out = emptyParseOutput();
    for (const payload of payloads["main"] ?? []) {
      const { readings } = parse(payload, source, sitesOf(parseCtx), ctx);
      accountFor(payload);
      const flow = flowOutput(readings, { source, format: feed.format, ctx });
      out.features.push(...flow.features);
      out.observations.push(...flow.observations);
      out.situations.push(...flow.situations);
    }
    return out;
  };
}
